// Findings store. Records live only in <engagement>/findings/, never in the pi-config repo.
//   <id>.md    human report, with the machine record in the first ```json block
//   <id>.http  raw HTTP request for Repeater (placeholders, see poc.ts)
//
// Invariants, enforced here and not by the model:
//   - oracle_result comes from an oracle outcome, never from free text.
//   - status "confirmed" or "submitted" requires oracle_result "confirmed".
//   - fingerprint must equal the fingerprint recomputed from target and vuln_class.
//   - the engagement folder must not resolve to a path inside the repo.

import { promises as fs } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { baseScore, CvssError, parseCvss } from "./cvss.ts";
import { fingerprint } from "./fingerprint.ts";
import { normalizeHost } from "./scope.ts";

export class FindingError extends Error {}

export const ORACLE_RESULTS = ["confirmed", "unverified", "needs_manual"] as const;
export const STATUSES = ["draft", "confirmed", "submitted", "duplicate"] as const;
export type OracleResult = (typeof ORACLE_RESULTS)[number];
export type Status = (typeof STATUSES)[number];

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const ID = /^[a-z0-9][a-z0-9-]{2,63}$/;
const CLASS = /^[a-z0-9][a-z0-9-]{1,47}$/;
const CWE = /^CWE-\d{1,5}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const FIELDS = new Set([
  "id", "vuln_class", "mapping", "target", "severity", "oracle_result", "evidence", "repro_steps", "poc",
  "timestamp", "manifest_hash", "status", "fingerprint", "notes", "screenshots", "references",
]);

export interface Finding {
  id: string;
  vuln_class: string;
  mapping: { cwe: string; owasp: string };
  target: { host: string; method: string; endpoint: string; param: string };
  severity: { cvss_vector: string; cvss_score: number };
  oracle_result: OracleResult;
  evidence: { request_excerpt: string; response_excerpt: string; oob_interaction_id?: string; canary?: string };
  repro_steps: string[];
  poc: { curl: string; raw_http: string };
  timestamp: string;
  manifest_hash: string;
  status: Status;
  fingerprint: string;
  notes?: string;
  screenshots?: string[];
  references?: string[];
}

/** True when `dir` resolves to `root` or below it. Both paths must already be real paths. */
export function insideRoot(dir: string, root: string): boolean {
  const r = relative(resolve(root), resolve(dir));
  return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r));
}

/** Refuse any engagement folder whose real path sits inside the repo. */
export async function assertOutsideRepo(dir: string, repoRoot: string): Promise<string> {
  const real = await fs.realpath(dir);
  const root = await fs.realpath(repoRoot);
  if (insideRoot(real, root)) throw new FindingError(`refusing: engagement folder is inside the pi-config repo (${real})`);
  return real;
}

export function validateFinding(raw: unknown): Finding {
  const errs: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new FindingError("finding must be an object");
  const f = raw as Record<string, unknown>;
  for (const k of Object.keys(f)) if (!FIELDS.has(k)) errs.push(`unknown field ${k}`);

  const str = (v: unknown, name: string, re?: RegExp): string => {
    if (typeof v !== "string" || v.trim() === "") {
      errs.push(`${name} must be a non-empty string`);
      return "";
    }
    if (re && !re.test(v)) errs.push(`${name} has an invalid format`);
    return v;
  };
  const obj = (v: unknown, name: string): Record<string, unknown> => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      errs.push(`${name} must be an object`);
      return {};
    }
    return v as Record<string, unknown>;
  };
  const strs = (v: unknown, name: string, optional = false): string[] => {
    if (v === undefined && optional) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "")) {
      errs.push(`${name} must be a list of non-empty strings`);
      return [];
    }
    return v as string[];
  };

  const id = str(f.id, "id", ID);
  const vuln = str(f.vuln_class, "vuln_class", CLASS);
  const mapping = obj(f.mapping, "mapping");
  str(mapping.cwe, "mapping.cwe", CWE);
  str(mapping.owasp, "mapping.owasp");

  const t = obj(f.target, "target");
  const host = str(t.host, "target.host");
  if (host && normalizeHost(host) === null) errs.push("target.host is not a plain hostname");
  const method = str(t.method, "target.method");
  if (method && !METHODS.has(method.toUpperCase())) errs.push("target.method is not an allowed HTTP method");
  const endpoint = str(t.endpoint, "target.endpoint");
  if (endpoint && (!endpoint.startsWith("/") || endpoint.includes("?") || endpoint.includes("#"))) {
    errs.push("target.endpoint must be a path starting with / with no query or fragment");
  }
  const param = str(t.param, "target.param");

  const sev = obj(f.severity, "severity");
  const vector = str(sev.cvss_vector, "severity.cvss_vector");
  let score = NaN;
  try {
    parseCvss(vector);
    score = baseScore(vector);
  } catch (e) {
    if (e instanceof CvssError) errs.push(e.message);
  }
  if (typeof sev.cvss_score !== "number" || Math.abs(sev.cvss_score - score) > 0.05) {
    errs.push(`severity.cvss_score ${String(sev.cvss_score)} does not match the vector (${Number.isNaN(score) ? "n/a" : score})`);
  }

  const oracle = f.oracle_result;
  if (!(ORACLE_RESULTS as readonly unknown[]).includes(oracle)) errs.push("oracle_result must be confirmed, unverified or needs_manual");

  const ev = obj(f.evidence, "evidence");
  str(ev.request_excerpt, "evidence.request_excerpt");
  str(ev.response_excerpt, "evidence.response_excerpt");
  if (ev.oob_interaction_id !== undefined) str(ev.oob_interaction_id, "evidence.oob_interaction_id");
  if (ev.canary !== undefined) str(ev.canary, "evidence.canary");

  strs(f.repro_steps, "repro_steps");
  const poc = obj(f.poc, "poc");
  str(poc.curl, "poc.curl");
  str(poc.raw_http, "poc.raw_http");

  str(f.timestamp, "timestamp", ISO);
  str(f.manifest_hash, "manifest_hash", SHA256);
  const status = f.status;
  if (!(STATUSES as readonly unknown[]).includes(status)) errs.push("status must be draft, confirmed, submitted or duplicate");
  if ((status === "confirmed" || status === "submitted") && oracle !== "confirmed") {
    errs.push(`status ${String(status)} requires oracle_result confirmed`);
  }

  const fp = str(f.fingerprint, "fingerprint", SHA256);
  if (host && vuln && method && endpoint && param && normalizeHost(host) !== null) {
    const expected = fingerprint({ vuln_class: vuln, host, endpoint, method, param });
    if (fp && fp !== expected) errs.push("fingerprint does not match target and vuln_class");
  }

  if (f.notes !== undefined) str(f.notes, "notes");
  if (f.screenshots !== undefined) strs(f.screenshots, "screenshots", true);
  if (f.references !== undefined) strs(f.references, "references", true);

  if (errs.length) throw new FindingError(`invalid finding ${id || "(no id)"}: ${errs.join("; ")}`);
  return f as unknown as Finding;
}

export function renderMarkdown(f: Finding): string {
  const fence = (s: string) => "````\n" + s + "\n````";
  const steps = f.repro_steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
  return [
    `# ${f.id}: ${f.vuln_class} on ${f.target.host}`,
    "",
    "Machine record (read by the harness; do not edit by hand):",
    "",
    "```json",
    JSON.stringify(f, null, 2),
    "```",
    "",
    "## Summary",
    "",
    `- Class: ${f.vuln_class} (${f.mapping.cwe}, ${f.mapping.owasp})`,
    `- Target: ${f.target.method} ${f.target.host}${f.target.endpoint}, parameter \`${f.target.param}\``,
    `- Severity: ${f.severity.cvss_score} (${f.severity.cvss_vector})`,
    `- Oracle: ${f.oracle_result}; status: ${f.status}`,
    `- Recorded: ${f.timestamp}; manifest ${f.manifest_hash.slice(0, 12)}`,
    "",
    "## Reproduction",
    "",
    steps,
    "",
    "Before running, export the variables named in the PoC (for example `ENGAGEMENT_TOKEN`, `ENG_COOKIE`).",
    "Values are never stored in this file.",
    "",
    "## PoC (curl)",
    "",
    "```bash",
    f.poc.curl,
    "```",
    "",
    "## Raw request (Repeater)",
    "",
    "Variable references are literal text here. Replace each with its value before sending.",
    "",
    "```http",
    f.poc.raw_http,
    "```",
    "",
    "## Evidence",
    "",
    "Request:",
    fence(f.evidence.request_excerpt),
    "",
    "Response:",
    fence(f.evidence.response_excerpt),
    ...(f.evidence.canary ? ["", `Canary: \`${f.evidence.canary}\``] : []),
    ...(f.evidence.oob_interaction_id ? ["", `OOB interaction: \`${f.evidence.oob_interaction_id}\``] : []),
    ...(f.notes ? ["", "## Notes", "", f.notes] : []),
    "",
  ].join("\n");
}

export async function writeFinding(
  engDir: string,
  repoRoot: string,
  finding: Finding,
  opts: { overwrite?: boolean } = {},
): Promise<{ md: string; http: string }> {
  const real = await assertOutsideRepo(engDir, repoRoot);
  validateFinding(finding);
  const dir = join(real, "findings");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const md = join(dir, `${finding.id}.md`);
  const http = join(dir, `${finding.id}.http`);
  const flag = opts.overwrite ? "w" : "wx"; // a second write for the same id is a conflict unless asked for
  await fs.writeFile(md, renderMarkdown(finding), { mode: 0o600, flag });
  await fs.writeFile(http, finding.poc.raw_http + "\n", { mode: 0o600, flag });
  return { md, http };
}

/** Read every finding record in the engagement folder. A malformed record throws: fail closed. */
export async function loadFindings(engDir: string): Promise<Finding[]> {
  const dir = join(engDir, "findings");
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: Finding[] = [];
  for (const name of names.filter((n) => n.endsWith(".md")).sort()) {
    const text = await fs.readFile(join(dir, name), "utf8");
    const m = /```json\n([\s\S]*?)\n```/.exec(text);
    if (!m) throw new FindingError(`${name}: no machine record`);
    out.push(validateFinding(JSON.parse(m[1] as string)));
  }
  return out;
}

/** Ids of recorded findings with the same fingerprint. Empty means the candidate is new. */
export function findDuplicates(existing: Finding[], fp: string): string[] {
  return existing.filter((f) => f.fingerprint === fp).map((f) => f.id);
}
