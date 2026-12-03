import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idorKnown, loadKnownRecords, parseKnownRecords } from "../src/oracles/idor-known.ts";
import type { OutReq, OutRes, Send } from "../src/oracles/types.ts";
import { FindingError } from "../src/findings.ts";

const KNOWN = {
  accounts: {
    A: { auth_header: "Cookie", auth_env: "ENG_AUTH_A" },
    B: { auth_header: "Cookie", auth_env: "ENG_AUTH_B" },
  },
  records: [{ owner: "B", method: "GET", url: "https://app.example.com/api/orders/1234", known_value: "order-B-7f3a" }],
};
const kr = parseKnownRecords(JSON.stringify(KNOWN));
const env = { ENG_AUTH_A: "sid=AAAA", ENG_AUTH_B: "sid=BBBB" };

/** Server with an object owned by B. `authz` decides whether A is refused. */
function server(opts: { authz: boolean; ownerHas?: boolean }): Send {
  return async (req: OutReq): Promise<OutRes> => {
    const cookie = req.headers.Cookie ?? "";
    if (cookie === "sid=BBBB" && opts.ownerHas !== false) {
      return { status: 200, headers: {}, body: '{"order":"order-B-7f3a"}', url: req.url };
    }
    if (cookie === "sid=AAAA" && !opts.authz) {
      return { status: 200, headers: {}, body: '{"order":"order-B-7f3a"}', url: req.url };
    }
    return { status: 403, headers: {}, body: "forbidden", url: req.url };
  };
}

test("A reads B's record: confirmed, with owner control and attacker requests", async () => {
  const out = await idorKnown(server({ authz: false }), kr, { recordIndex: 0, attacker: "A", env });
  assert.equal(out.kind, "idor");
  assert.equal(out.result, "confirmed");
  assert.equal(out.attack?.headers.Cookie, "sid=AAAA");
  assert.equal(out.control?.headers.Cookie, "sid=BBBB");
  assert.equal(out.sends, 2);
  assert.equal(out.target?.host, "app.example.com");
  assert.equal(out.target?.endpoint, "/api/orders/1234");
});

test("authorization enforced: attacker gets 403, unverified", async () => {
  const out = await idorKnown(server({ authz: true }), kr, { recordIndex: 0, attacker: "A", env });
  assert.equal(out.result, "unverified");
  assert.match(out.reason, /did not receive/);
});

test("owner control fails: unverified, because the fixture is stale and nothing can be concluded", async () => {
  const out = await idorKnown(server({ authz: false, ownerHas: false }), kr, { recordIndex: 0, attacker: "A", env });
  assert.equal(out.result, "unverified");
  assert.match(out.reason, /owner control/);
  assert.equal(out.sends, 1);
});

test("attacker owns the record: needs_manual, nothing sent", async () => {
  let sent = 0;
  const send: Send = async (req) => {
    sent += 1;
    return { status: 200, headers: {}, body: "", url: req.url };
  };
  const out = await idorKnown(send, kr, { recordIndex: 0, attacker: "B", env });
  assert.equal(out.result, "needs_manual");
  assert.equal(sent, 0);
});

test("missing session variable for an account: needs_manual, nothing sent", async () => {
  let sent = 0;
  const send: Send = async (req) => {
    sent += 1;
    return { status: 200, headers: {}, body: "", url: req.url };
  };
  const out = await idorKnown(send, kr, { recordIndex: 0, attacker: "A", env: { ENG_AUTH_B: "sid=BBBB" } });
  assert.equal(out.result, "needs_manual");
  assert.match(out.reason, /attacker account A has no session/);
  assert.equal(sent, 0);
});

test("known-records refuses credential-looking keys anywhere", () => {
  const bad = {
    accounts: { A: { auth_header: "Cookie", auth_env: "ENG_AUTH_A", token: "literal-value" } },
    records: [],
  };
  assert.throws(() => parseKnownRecords(JSON.stringify(bad)), /credential-looking key/);
});

test("known-records refuses an inline value where an env var name belongs", () => {
  const bad = { accounts: { A: { auth_header: "Cookie", auth_env: "sid=AAAA" } }, records: [] };
  assert.throws(() => parseKnownRecords(JSON.stringify(bad)), /auth_env must be an environment variable name/);
});

test("known-records: owner must name a defined account, and the URL must be absolute http(s)", () => {
  const badOwner = { accounts: { A: { auth_header: "Cookie", auth_env: "ENG_AUTH_A" } }, records: [{ owner: "Z", url: "https://a.example/x", known_value: "v" }] };
  assert.throws(() => parseKnownRecords(JSON.stringify(badOwner)), /owner must name a defined account/);
  const badUrl = { accounts: { A: { auth_header: "Cookie", auth_env: "ENG_AUTH_A" } }, records: [{ owner: "A", url: "/relative", known_value: "v" }] };
  assert.throws(() => parseKnownRecords(JSON.stringify(badUrl)), /absolute http/);
});

test("known-records is refused when the engagement folder is inside the repo", async () => {
  const repo = await fs.mkdtemp(join(tmpdir(), "repo-"));
  const eng = join(repo, "eng");
  await fs.mkdir(eng);
  await fs.writeFile(join(eng, "known-records.json"), JSON.stringify(KNOWN));
  await assert.rejects(loadKnownRecords(eng, repo), FindingError);
});

test("known-records loads from an engagement folder outside the repo", async () => {
  const repo = await fs.mkdtemp(join(tmpdir(), "repo-"));
  const eng = await fs.mkdtemp(join(tmpdir(), "eng-"));
  await fs.writeFile(join(eng, "known-records.json"), JSON.stringify(KNOWN));
  const loaded = await loadKnownRecords(eng, repo);
  assert.equal(loaded.records.length, 1);
});
