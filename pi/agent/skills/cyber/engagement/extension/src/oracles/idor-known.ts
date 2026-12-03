// IDOR oracle with known records. Two accounts are required. The file <engagement>/known-records.json
// holds only the NAMES of the environment variables that carry each account's session, never values:
//
//   {
//     "accounts": { "A": { "auth_header": "Cookie", "auth_env": "ENG_AUTH_A" },
//                   "B": { "auth_header": "Cookie", "auth_env": "ENG_AUTH_B" } },
//     "records":  [ { "owner": "B", "method": "GET",
//                     "url": "https://app.example.com/api/orders/1234",
//                     "known_value": "order-B-7f3a" } ]
//   }
//
// Confirmed only when two checks pass: the owner's control request returns the known value (the record
// and fixture are still valid), and the attacker's request for the same URL returns it too.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { assertOutsideRepo, FindingError } from "../findings.ts";
import { excerpt, requestExcerpt, targetOf, type Outcome, type OutReq, type OutRes, type Send } from "./types.ts";

export interface KnownAccount {
  auth_header: string;
  auth_env: string;
}
export interface KnownRecord {
  owner: string;
  method: string;
  url: string;
  known_value: string;
}
export interface KnownRecords {
  accounts: Record<string, KnownAccount>;
  records: KnownRecord[];
}

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const HEADER = /^[A-Za-z0-9-]+$/;
// Same rule as the manifest: credential-looking keys are refused anywhere; only *_env names may appear.
const CRED_KEY = /^(token|secret|password|api_key|credential)$/i;
const ACCOUNT_KEYS = new Set(["auth_header", "auth_env"]);
const RECORD_KEYS = new Set(["owner", "method", "url", "known_value"]);

export function parseKnownRecords(text: string): KnownRecords {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new FindingError("known-records.json is not valid JSON");
  }
  const errs: string[] = [];
  const walk = (v: unknown, path: string) => {
    if (typeof v !== "object" || v === null) return;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (CRED_KEY.test(k)) errs.push(`${path}.${k}: credential-looking key is not allowed; use an *_env name`);
      walk(val, `${path}.${k}`);
    }
  };
  walk(raw, "$");
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new FindingError("known-records.json must be an object");
  const doc = raw as Record<string, unknown>;
  for (const k of Object.keys(doc)) if (k !== "accounts" && k !== "records") errs.push(`unknown top-level key ${k}`);

  const accounts: Record<string, KnownAccount> = {};
  const accRaw = (doc.accounts ?? {}) as Record<string, unknown>;
  for (const [name, a] of Object.entries(accRaw)) {
    const o = (a ?? {}) as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!ACCOUNT_KEYS.has(k)) errs.push(`accounts.${name}: unknown key ${k}`);
    if (typeof o.auth_header !== "string" || !HEADER.test(o.auth_header)) errs.push(`accounts.${name}.auth_header must be a header name`);
    if (typeof o.auth_env !== "string" || !ENV_NAME.test(o.auth_env)) errs.push(`accounts.${name}.auth_env must be an environment variable name`);
    accounts[name] = { auth_header: o.auth_header as string, auth_env: o.auth_env as string };
  }

  const records: KnownRecord[] = [];
  const recRaw = Array.isArray(doc.records) ? doc.records : [];
  if (doc.records !== undefined && !Array.isArray(doc.records)) errs.push("records must be a list");
  recRaw.forEach((r, i) => {
    const o = (r ?? {}) as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!RECORD_KEYS.has(k)) errs.push(`records[${i}]: unknown key ${k}`);
    if (typeof o.owner !== "string" || !(o.owner in accounts)) errs.push(`records[${i}].owner must name a defined account`);
    const method = typeof o.method === "string" ? o.method.toUpperCase() : "GET";
    if (!METHODS.has(method)) errs.push(`records[${i}].method is not allowed`);
    let urlOk = false;
    if (typeof o.url === "string") {
      try {
        urlOk = /^https?:$/.test(new URL(o.url).protocol);
      } catch {
        urlOk = false;
      }
    }
    if (!urlOk) errs.push(`records[${i}].url must be an absolute http(s) URL`);
    if (typeof o.known_value !== "string" || o.known_value === "") errs.push(`records[${i}].known_value must be a non-empty string`);
    records.push({ owner: o.owner as string, method, url: o.url as string, known_value: o.known_value as string });
  });

  if (errs.length) throw new FindingError(`known-records.json: ${errs.join("; ")}`);
  return { accounts, records };
}

export async function loadKnownRecords(engDir: string, repoRoot: string): Promise<KnownRecords> {
  await assertOutsideRepo(engDir, repoRoot);
  const text = await fs.readFile(join(engDir, "known-records.json"), "utf8");
  return parseKnownRecords(text);
}

export interface IdorSpec {
  recordIndex: number;
  attacker: string;
  env: NodeJS.ProcessEnv;
}

function headersFor(kr: KnownRecords, account: string, env: NodeJS.ProcessEnv): Record<string, string> | null {
  const a = kr.accounts[account];
  if (!a) return null;
  const value = env[a.auth_env];
  if (!value) return null;
  return { [a.auth_header]: value };
}

export async function idorKnown(send: Send, kr: KnownRecords, spec: IdorSpec): Promise<Outcome> {
  const rec = kr.records[spec.recordIndex];
  if (!rec) throw new Error(`no known record at index ${spec.recordIndex}`);
  const attackerHeaders = headersFor(kr, spec.attacker, spec.env);
  const ownerHeaders = headersFor(kr, rec.owner, spec.env);
  const empty = (reason: string): Outcome => ({
    kind: "idor",
    result: "needs_manual",
    reason,
    attack: null,
    control: null,
    target: null,
    evidence: { request_excerpt: "", response_excerpt: "" },
    sends: 0,
  });
  if (!attackerHeaders) return empty(`attacker account ${spec.attacker} has no session in the environment`);
  if (!ownerHeaders) return empty(`owner account ${rec.owner} has no session in the environment`);
  if (spec.attacker === rec.owner) return empty("attacker owns this record; this is not a cross-account test");

  const base = { method: rec.method, url: rec.url, body: undefined };
  const ctrlReq: OutReq = { ...base, headers: ownerHeaders };
  const atkReq: OutReq = { ...base, headers: attackerHeaders };

  const ctrl: OutRes = await send(ctrlReq);
  if (!ctrl.body.includes(rec.known_value)) {
    return {
      kind: "idor",
      result: "unverified",
      reason: "owner control did not return the known value; the record or fixture is stale",
      attack: null,
      control: ctrlReq,
      target: targetOf(ctrlReq, "path"),
      evidence: { request_excerpt: requestExcerpt(ctrlReq), response_excerpt: excerpt(ctrl.body) },
      sends: 1,
    };
  }

  const atk: OutRes = await send(atkReq);
  const leaked = atk.body.includes(rec.known_value);
  return {
    kind: "idor",
    result: leaked ? "confirmed" : "unverified",
    reason: leaked
      ? `account ${spec.attacker} received account ${rec.owner}'s known value; owner control passed`
      : `account ${spec.attacker} did not receive the owner's known value (status ${atk.status})`,
    attack: atkReq,
    control: ctrlReq,
    target: targetOf(atkReq, "path"),
    evidence: { request_excerpt: requestExcerpt(atkReq), response_excerpt: excerpt(atk.body) },
    sends: 2,
  };
}
