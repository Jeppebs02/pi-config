import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseScore, parseCvss, CvssError } from "../src/cvss.ts";
import { fingerprint } from "../src/fingerprint.ts";
import { findDuplicates, FindingError, insideRoot, loadFindings, validateFinding, writeFinding, type Finding } from "../src/findings.ts";

const fp = fingerprint({ vuln_class: "sqli", host: "app.example.com", endpoint: "/api/search", method: "GET", param: "q" });

function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "f-0001-sqli-search",
    vuln_class: "sqli",
    mapping: { cwe: "CWE-89", owasp: "A03:2021-Injection" },
    target: { host: "app.example.com", method: "GET", endpoint: "/api/search", param: "q" },
    severity: { cvss_vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", cvss_score: 9.8 },
    oracle_result: "confirmed",
    evidence: { request_excerpt: "GET /api/search?q=x", response_excerpt: "rows: 3" },
    repro_steps: ["Send the PoC", "Observe the extra rows"],
    poc: { curl: 'curl -sS "https://app.example.com/api/search?q=x"', raw_http: "GET /api/search?q=x HTTP/1.1\r\nHost: app.example.com\r\n\r\n" },
    timestamp: "2026-12-03T10:00:00.000Z",
    manifest_hash: "a".repeat(64),
    status: "confirmed",
    fingerprint: fp,
    ...over,
  };
}

test("CVSS 3.1 base scores match the specification examples", () => {
  assert.equal(baseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"), 9.8);
  assert.equal(baseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N"), 6.1);
  assert.equal(baseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N"), 0);
});

test("a malformed CVSS vector is refused", () => {
  assert.throws(() => parseCvss("CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"), CvssError);
  assert.throws(() => parseCvss("AV:N/AC:L"), CvssError);
});

test("a valid confirmed finding passes validation", () => {
  assert.equal(validateFinding(finding()).id, "f-0001-sqli-search");
});

test("status confirmed without an oracle confirmation is refused", () => {
  assert.throws(() => validateFinding(finding({ oracle_result: "unverified" })), /requires oracle_result confirmed/);
});

test("draft status with an unverified oracle is allowed", () => {
  assert.equal(validateFinding(finding({ oracle_result: "unverified", status: "draft" })).status, "draft");
});

test("a fingerprint that does not match target and class is refused", () => {
  assert.throws(() => validateFinding(finding({ fingerprint: "b".repeat(64) })), /fingerprint does not match/);
});

test("a CVSS score that does not match its vector is refused", () => {
  assert.throws(() => validateFinding(finding({ severity: { cvss_vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", cvss_score: 9.1 } })), /does not match the vector/);
});

test("unknown fields, bad CWE and bad hosts are refused", () => {
  assert.throws(() => validateFinding({ ...finding(), extra: 1 }), /unknown field extra/);
  assert.throws(() => validateFinding(finding({ mapping: { cwe: "89", owasp: "A03" } })), /mapping.cwe/);
  assert.throws(() => validateFinding(finding({ target: { host: "10.0.0.1 x", method: "GET", endpoint: "/a", param: "q" } })), /target.host/);
});

test("endpoint with a query string is refused: the record stores the path only", () => {
  assert.throws(() => validateFinding(finding({ target: { host: "app.example.com", method: "GET", endpoint: "/a?q=1", param: "q" } })), /endpoint/);
});

test("insideRoot is true for the root and below it, false for siblings", () => {
  assert.equal(insideRoot("/a/repo", "/a/repo"), true);
  assert.equal(insideRoot("/a/repo/eng", "/a/repo"), true);
  assert.equal(insideRoot("/a/repo-eng", "/a/repo"), false);
  assert.equal(insideRoot("/a/repo/../eng", "/a/repo"), false);
});

test("writeFinding refuses an engagement folder inside the repo", async () => {
  const repo = await fs.mkdtemp(join(tmpdir(), "repo-"));
  const eng = join(repo, "engagement");
  await fs.mkdir(eng);
  await assert.rejects(writeFinding(eng, repo, finding()), /inside the pi-config repo/);
  await assert.rejects(fs.access(join(eng, "findings")));
});

test("writeFinding writes md and http outside the repo, refuses overwrite, and loadFindings round-trips", async () => {
  const repo = await fs.mkdtemp(join(tmpdir(), "repo-"));
  const eng = await fs.mkdtemp(join(tmpdir(), "eng-"));
  const f = finding();
  const paths = await writeFinding(eng, repo, f);
  const md = await fs.readFile(paths.md, "utf8");
  assert.ok(md.includes("## PoC (curl)"));
  assert.equal(await fs.readFile(paths.http, "utf8"), f.poc.raw_http + "\n");
  await assert.rejects(writeFinding(eng, repo, f), /EEXIST/);

  const loaded = await loadFindings(eng);
  assert.equal(loaded.length, 1);
  assert.deepEqual(loaded[0], f);
});

test("a malformed machine record fails the load (fail closed)", async () => {
  const eng = await fs.mkdtemp(join(tmpdir(), "eng-"));
  await fs.mkdir(join(eng, "findings"));
  await fs.writeFile(join(eng, "findings", "bad.md"), "# no record here\n");
  await assert.rejects(loadFindings(eng), FindingError);
});

test("findDuplicates returns the ids that share a fingerprint", () => {
  const existing = [finding({ id: "f-0001-sqli-search" })];
  assert.deepEqual(findDuplicates(existing, fp), ["f-0001-sqli-search"]);
  assert.deepEqual(findDuplicates(existing, "c".repeat(64)), []);
});
