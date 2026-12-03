"""Render tests. Run from the scripts/ folder: python3 -m unittest discover -s tests"""
import contextlib
import io
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))

import render  # noqa: E402
from engagement_manifest import parse_manifest, repo_root  # noqa: E402
from test_manifest import EXAMPLE, base_doc, replace_line  # noqa: E402


class RenderTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.eng = Path(self._tmp.name) / "eng"
        (self.eng / "source" / "app-decompiled").mkdir(parents=True)
        self.eng_yaml = self.eng / "engagement.yaml"

    def tearDown(self):
        self._tmp.cleanup()

    def render_text(self, text, nftables=False):
        m = parse_manifest(text, self.eng)
        return render.render(m, "deadbeef", nftables, self.eng)

    def example_text(self):
        return EXAMPLE.read_text(encoding="utf-8")

    def test_oob_host_is_rendered_into_policy_only(self):
        files, _ = self.render_text(self.example_text())
        policy = json.loads(files["policy.json"])
        self.assertEqual(policy["oob_host"], "oob.example.org")
        # The OOB host is a poll exemption, never a target scope line.
        self.assertNotIn("oob.example.org", files["scope.txt"])

    def test_oob_host_is_null_without_oob_collab(self):
        text = self.example_text()
        start = text.index("oob_collab:")
        end = text.find("\n\n", start)
        without = text[:start] + (text[end:] if end != -1 else "")
        files, _ = self.render_text(without)
        self.assertIsNone(json.loads(files["policy.json"])["oob_host"])

    def test_example_scope_txt(self):
        files, _ = self.render_text(self.example_text())
        lines = files["scope.txt"].splitlines()
        self.assertIn("allow host app.example.com", lines)
        self.assertIn("allow wildcard api.example.com", lines)
        self.assertIn("allow host backend.example.net", lines)
        self.assertIn("deny host admin.example.com", lines)
        self.assertIn("deny wildcard staging.example.com", lines)
        self.assertIn("# on_unknown_asset=block", lines)
        allows = [l for l in lines if l.startswith("allow")]
        denies = [l for l in lines if l.startswith("deny")]
        self.assertLess(lines.index(allows[-1]), lines.index(denies[0]), "allows come before denies")

    def test_burp_throttle_equals_manifest_rate(self):
        files, _ = self.render_text(replace_line(base_doc(), "rate_limit_rps: 5", "rate_limit_rps: 50"))
        policy = json.loads(files["policy.json"])
        self.assertEqual(policy["rate_limit_rps"], 50)
        self.assertEqual(policy["burp_throttle_rps"], 50)
        burp = json.loads(files["burp-scope.json"])
        self.assertEqual(burp["throttle_rps"], 50)

    def test_burp_throttle_follows_low_cap(self):
        files, _ = self.render_text(base_doc())  # rate 5
        self.assertEqual(json.loads(files["policy.json"])["burp_throttle_rps"], 5)

    def test_burp_regexes_match_scope_only(self):
        files, _ = self.render_text(self.example_text())
        burp = json.loads(files["burp-scope.json"])
        include = [re.compile(p) for p in burp["include"]]
        exclude = [re.compile(p) for p in burp["exclude"]]

        def in_scope(host):
            return any(r.search(host) for r in include) and not any(r.search(host) for r in exclude)

        self.assertTrue(in_scope("app.example.com"))
        self.assertFalse(in_scope("evilapp.example.com"))
        self.assertFalse(in_scope("app.example.com.evil.net"))
        self.assertTrue(in_scope("v2.api.example.com"))
        self.assertFalse(in_scope("api.example.com"), "wildcard does not cover the apex")
        self.assertFalse(in_scope("admin.example.com"), "deny wins")
        self.assertFalse(in_scope("x.staging.example.com"))
        self.assertTrue(burp["drop_out_of_scope"])

    def test_cidr_listed_as_unmapped_for_burp(self):
        text = replace_line(base_doc(), "web: [app.example.com]", "web: [10.0.0.0/24]")
        files, _ = self.render_text(text)
        burp = json.loads(files["burp-scope.json"])
        self.assertEqual(burp["include"], [])
        self.assertEqual(burp["unmapped_cidrs"], ["allow 10.0.0.0/24"])

    def test_identity_holds_env_name_never_a_value(self):
        files, _ = self.render_text(self.example_text())
        identity = json.loads(files["identity.json"])
        self.assertEqual(identity["token_env"], "EXAMPLE_BUGBOUNTY_TOKEN")
        self.assertEqual(identity["fallback_header"], {"name": "X-BugBounty", "value": "example-program-researcher"})
        self.assertNotIn("sk-", files["identity.json"])

    def test_semgrep_targets_are_absolute_paths(self):
        files, _ = self.render_text(self.example_text())
        self.assertEqual(files["semgrep-targets.txt"].strip(), str((self.eng / "source" / "app-decompiled").resolve()))

    def test_nftables_off_by_default(self):
        files, _ = self.render_text(base_doc())
        self.assertNotIn("nftables.nft", files)
        self.assertFalse(json.loads(files["policy.json"])["nftables_enabled"])

    def test_nftables_not_tied_to_autonomy(self):
        # autonomous: prohibited does NOT disable an explicitly requested backstop
        files, _ = self.render_text(base_doc(), nftables=True)
        self.assertIn("nftables.nft", files)
        self.assertTrue(json.loads(files["policy.json"])["nftables_enabled"])

    def test_nftables_from_manifest_field(self):
        text = base_doc() + "backstop:\n  nftables: true\n"
        files, _ = self.render_text(text)
        self.assertIn("nftables.nft", files)

    def test_nftables_rendered_when_allowed(self):
        text = replace_line(base_doc(), "web: [app.example.com]", "web: [app.example.com, 10.0.0.0/24, 2001:db8::/32]")
        files, warnings = self.render_text(text, nftables=True)
        nft = files["nftables.nft"]
        self.assertIn("policy drop;", nft)
        self.assertIn("elements = { 10.0.0.0/24 }", nft)
        self.assertIn("elements = { 2001:db8::/32 }", nft)
        self.assertIn("app.example.com", nft.split("Unresolved hostnames:")[1].splitlines()[0])
        self.assertTrue(any("NOT enforced" in w for w in warnings))

    def test_write_and_stale_artifact_removal(self):
        out = self.eng / ".engagement"
        self.eng_yaml.write_text(base_doc(), encoding="utf-8")
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(render.main([str(self.eng_yaml), "--nftables"]), 0)
        self.assertTrue((out / "nftables.nft").exists())
        self.eng_yaml.write_text(base_doc(), encoding="utf-8")  # rerun without the backstop
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(render.main([str(self.eng_yaml)]), 0)
        self.assertFalse((out / "nftables.nft").exists(), "stale nftables file must be removed")
        self.assertTrue((out / "scope.txt").exists())

    def test_invalid_manifest_writes_nothing(self):
        self.eng_yaml.write_text(base_doc() + "bogus: 1\n", encoding="utf-8")
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(render.main([str(self.eng_yaml)]), 1)
        self.assertIn("bogus", err.getvalue())
        self.assertFalse((self.eng / ".engagement").exists())

    def test_refuses_engagement_inside_repo(self):
        inside = repo_root() / "scratch-engagement-that-does-not-exist" / "engagement.yaml"
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(render.main([str(inside)]), 3)
        self.assertIn("inside the pi-config repo", err.getvalue())
        self.assertFalse(inside.parent.exists())


if __name__ == "__main__":
    unittest.main()
