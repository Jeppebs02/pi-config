"""Validator tests. Run from the scripts/ folder: python3 -m unittest discover -s tests"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))

from engagement_manifest import ManifestError, parse_manifest  # noqa: E402

EXAMPLE = SCRIPTS.parent / "references" / "engagement.example.yaml"


def base_doc(**overrides) -> str:
    """Minimal valid manifest text. Keyword args replace whole top-level sections (as YAML text)."""
    sections = {
        "program": "program:\n  name: test-prog\n  platform: p\n  private: false\n  first_blood_taken: false\n",
        "scope": "scope:\n  web: [app.example.com]\n  android: []\n  ios: []\n"
                 "  backend: {rule: explicit_only, hosts: []}\n  deny: []\n  on_unknown_asset: block\n",
        "rules": "rules:\n  rate_limit_rps: 5\n  autonomous: prohibited\n  human_directed: true\n"
                 "  never_submit: true\n  one_vuln_per_report: true\n  social_eng: false\n  dos: false\n"
                 "  own_accounts_only: true\n  automated_scanning: false\n",
        "origin": "origin:\n  authorized_only: true\n  note: signed\n",
        "identity": "identity:\n  user_agent: BugBounty/1.0\n  token_env: TEST_TOKEN\n",
    }
    sections.update(overrides)
    return "".join(sections.values())


def replace_line(text: str, old: str, new: str) -> str:
    assert text.count(old) == 1, f"fixture mismatch for {old!r}"
    return text.replace(old, new)


class ManifestTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def parse(self, text):
        return parse_manifest(text, self.base)

    def assertRejects(self, text, fragment=None):
        with self.assertRaises(ManifestError) as cm:
            self.parse(text)
        if fragment:
            self.assertIn(fragment, str(cm.exception))

    def test_minimal_valid(self):
        m = self.parse(base_doc())
        self.assertEqual(m["program"]["name"], "test-prog")
        self.assertEqual(m["scope"]["web"], [("host", "app.example.com")])
        self.assertEqual(m["rules"]["rate_limit_rps"], 5.0)

    def test_example_validates_once_source_path_exists(self):
        folder = self.base / "eng"
        (folder / "source" / "app-decompiled").mkdir(parents=True)
        text = EXAMPLE.read_text(encoding="utf-8")
        m = parse_manifest(text, folder)
        self.assertEqual(m["code"]["source_paths"], ["source/app-decompiled"])

    def test_unknown_top_level_key_rejected(self):
        self.assertRejects(base_doc() + "extra: 1\n", "extra: unknown key")

    def test_duplicate_key_rejected(self):
        text = base_doc() + "origin:\n  authorized_only: true\n  note: again\n"
        self.assertRejects(text, "duplicate key")

    def test_inline_token_rejected(self):
        text = base_doc(identity="identity:\n  user_agent: BugBounty/1.0\n  token: abc123\n")
        self.assertRejects(text, "never inline secrets")

    def test_token_env_name_must_be_env_shaped(self):
        text = base_doc(identity="identity:\n  user_agent: BugBounty/1.0\n  token_env: lower_case\n")
        self.assertRejects(text, "identity.token_env")

    def test_never_submit_must_be_true(self):
        text = replace_line(base_doc(), "never_submit: true", "never_submit: false")
        self.assertRejects(text, "rules.never_submit: must be true")

    def test_backstop_must_be_boolean(self):
        text = base_doc() + "backstop:\n  nftables: 'yes'\n"
        self.assertRejects(text, "backstop.nftables")

    def test_authorized_only_must_be_true(self):
        text = replace_line(base_doc(), "authorized_only: true", "authorized_only: false")
        self.assertRejects(text, "origin.authorized_only")

    def test_rate_bounds_and_types(self):
        for bad in ("0", "-1", "'10'", "true", "1001"):
            with self.subTest(value=bad):
                text = replace_line(base_doc(), "rate_limit_rps: 5", f"rate_limit_rps: {bad}")
                self.assertRejects(text, "rules.rate_limit_rps")
        text = replace_line(base_doc(), "rate_limit_rps: 5", "rate_limit_rps: 1000")
        self.assertEqual(self.parse(text)["rules"]["rate_limit_rps"], 1000.0)

    def test_autonomous_enum(self):
        text = replace_line(base_doc(), "autonomous: prohibited", "autonomous: maybe")
        self.assertRejects(text, "rules.autonomous")

    def test_hosts_reject_scheme_port_path(self):
        for bad in ("https://app.example.com", "app.example.com:443", "app.example.com/admin"):
            with self.subTest(host=bad):
                text = replace_line(base_doc(), "web: [app.example.com]", f"web: [{bad}]")
                self.assertRejects(text, "scope.web[0]")

    def test_wildcard_and_label_validation(self):
        text = replace_line(base_doc(), "web: [app.example.com]", "web: ['*.example.com']")
        self.assertEqual(self.parse(text)["scope"]["web"], [("wildcard", "example.com")])
        text = replace_line(base_doc(), "web: [app.example.com]", "web: ['-bad.example.com']")
        self.assertRejects(text, "scope.web[0]")
        text = replace_line(base_doc(), "web: [app.example.com]", "web: [localhost]")
        self.assertRejects(text, "scope.web[0]")

    def test_cidr_and_ip_accepted(self):
        text = replace_line(base_doc(), "web: [app.example.com]", "web: [10.0.0.0/24, 192.0.2.7]")
        self.assertEqual(self.parse(text)["scope"]["web"],
                         [("cidr", "10.0.0.0/24"), ("cidr", "192.0.2.7/32")])

    def test_invalid_cidr_rejected(self):
        text = replace_line(base_doc(), "web: [app.example.com]", "web: [10.0.0.1/24]")
        self.assertRejects(text, "not a valid CIDR")

    def test_no_in_scope_asset_rejected(self):
        text = replace_line(base_doc(), "web: [app.example.com]", "web: []")
        self.assertRejects(text, "no in-scope asset")

    def test_on_unknown_asset_enum(self):
        text = replace_line(base_doc(), "on_unknown_asset: block", "on_unknown_asset: allow")
        self.assertRejects(text, "scope.on_unknown_asset")

    def test_user_agent_printable_ascii(self):
        text = base_doc(identity="identity:\n  user_agent: \"Bug\\u00e9/1.0\"\n")
        self.assertRejects(text, "identity.user_agent")

    def test_source_path_escape_rejected(self):
        bad_paths = ["../outside", "/etc", "missing-dir"]
        for p in bad_paths:
            with self.subTest(path=p):
                text = base_doc() + f"code:\n  source_paths: ['{p}']\n"
                self.assertRejects(text, "code.source_paths[0]")

    def test_symlink_escape_rejected(self):
        outside = self.base / "outside"
        outside.mkdir()
        eng = self.base / "eng"
        eng.mkdir()
        os.symlink(outside, eng / "link")
        text = base_doc() + "code:\n  source_paths: [link]\n"
        with self.assertRaises(ManifestError) as cm:
            parse_manifest(text, eng)
        self.assertIn("outside the engagement folder", str(cm.exception))

    def test_non_mapping_root_rejected(self):
        self.assertRejects("- just\n- a list\n", "must be a mapping")

    def test_invalid_yaml_rejected(self):
        self.assertRejects("program: [unclosed\n", "YAML parse error")

    def test_missing_required_section_rejected(self):
        text = base_doc()
        text = text[: text.index("origin:")] + text[text.index("identity:"):]
        self.assertRejects(text, "origin: required")


if __name__ == "__main__":
    unittest.main()
