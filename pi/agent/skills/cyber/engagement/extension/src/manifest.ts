// Typed loader for the render.py outputs in <engagement>/.engagement/.
// The extension never parses engagement.yaml. It only hashes its bytes to confirm the render is current.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { parseScopeTxt, Scope, type ScopeEntry } from "./scope.ts";

export class ArtifactError extends Error {}

export interface Identity {
  user_agent: string;
  fallback_header: { name: string; value: string } | null;
  token_env: string | null;
}

export interface Policy {
  schema: number;
  source_sha256: string;
  program: string;
  rate_limit_rps: number;
  burp_throttle_rps: number;
  autonomous: "prohibited" | "allowed";
  unattended_allowed: boolean;
  human_directed: boolean;
  never_submit: boolean;
  one_vuln_per_report: boolean;
  social_eng: boolean;
  dos: boolean;
  own_accounts_only: boolean;
  automated_scanning: boolean;
  on_unknown_asset: "block" | "ask";
  out_of_scope_classes: string[];
  mobile: { android_packages: string[]; ios_app_ids: string[] };
  nftables_enabled: boolean;
  oob_host: string | null; // oob_collab.host, or null when none is configured
}

export interface BurpScope {
  schema: number;
  source_sha256: string;
  include: string[];
  exclude: string[];
  drop_out_of_scope: boolean;
  throttle_rps: number;
  unmapped_cidrs: string[];
}

export interface Artifacts {
  dir: string; // the .engagement folder
  policy: Policy;
  identity: Identity;
  burp: BurpScope;
  scopeEntries: ScopeEntry[];
  scope: Scope;
  sourceSha256: string;
}

function fail(msg: string): never {
  throw new ArtifactError(msg);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function readJson(path: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (e) {
    fail(`missing render output ${path}: ${(e as Error).message}. Run render.py first.`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    fail(`render output ${path} is not valid JSON`);
  }
}

function checkPolicy(p: unknown): Policy {
  if (!isObj(p)) fail("policy.json is not an object");
  const need = (k: string, t: string) => {
    if (typeof p[k] !== t) fail(`policy.json: ${k} must be ${t}`);
  };
  need("source_sha256", "string");
  need("rate_limit_rps", "number");
  need("program", "string");
  need("burp_throttle_rps", "number");
  need("autonomous", "string");
  need("unattended_allowed", "boolean");
  need("automated_scanning", "boolean");
  need("nftables_enabled", "boolean");
  if (!(p.rate_limit_rps as number > 0)) fail("policy.json: rate_limit_rps must be > 0");
  if (p.autonomous !== "prohibited" && p.autonomous !== "allowed") fail("policy.json: bad autonomous value");
  if (p.never_submit !== true) fail("policy.json: never_submit must be true");
  return p as unknown as Policy;
}

function checkIdentity(i: unknown): Identity {
  if (!isObj(i)) fail("identity.json is not an object");
  if (typeof i.user_agent !== "string" || !i.user_agent) fail("identity.json: user_agent missing");
  if (i.token_env !== null && typeof i.token_env !== "string") fail("identity.json: token_env must be a name or null");
  if (typeof i.token_env === "string" && !/^[A-Z_][A-Z0-9_]*$/.test(i.token_env)) fail("identity.json: token_env must be an env var name");
  if (i.fallback_header !== null) {
    const f = i.fallback_header as Record<string, unknown>;
    if (!isObj(f) || typeof f.name !== "string" || typeof f.value !== "string") fail("identity.json: bad fallback_header");
  }
  return i as unknown as Identity;
}

function checkBurp(b: unknown): BurpScope {
  if (!isObj(b)) fail("burp-scope.json is not an object");
  if (!Array.isArray(b.include) || !Array.isArray(b.exclude)) fail("burp-scope.json: include/exclude must be lists");
  if (b.drop_out_of_scope !== true) fail("burp-scope.json: drop_out_of_scope must be true");
  return b as unknown as BurpScope;
}

/**
 * Load and cross-check every artifact against the manifest hash.
 * Fails (throws ArtifactError) on any mismatch: a stale render is treated as no render.
 */
export async function loadArtifacts(engagementDir: string): Promise<Artifacts> {
  const dir = join(engagementDir, ".engagement");
  const manifestBytes = await fs.readFile(join(engagementDir, "engagement.yaml")).catch((e) => {
    fail(`cannot read engagement.yaml: ${(e as Error).message}`);
  });
  const digest = createHash("sha256").update(manifestBytes).digest("hex");

  const policy = checkPolicy(await readJson(join(dir, "policy.json")));
  const identityRaw = await readJson(join(dir, "identity.json"));
  const identity = checkIdentity(identityRaw);
  const burp = checkBurp(await readJson(join(dir, "burp-scope.json")));

  let scopeText: string;
  try {
    scopeText = await fs.readFile(join(dir, "scope.txt"), "utf8");
  } catch (e) {
    fail(`missing scope.txt: ${(e as Error).message}. Run render.py first.`);
  }
  const header = scopeText.split("\n", 1)[0] ?? "";
  if (!header.includes(digest)) fail("scope.txt does not match engagement.yaml (stale render). Run render.py again.");
  const idSha = isObj(identityRaw) ? identityRaw.source_sha256 : undefined;
  for (const [name, sha] of [["policy.json", policy.source_sha256], ["burp-scope.json", burp.source_sha256], ["identity.json", idSha]] as const) {
    if (sha !== digest) fail(`${name} does not match engagement.yaml (stale render). Run render.py again.`);
  }

  const scopeEntries = parseScopeTxt(scopeText);
  return { dir, policy, identity, burp, scopeEntries, scope: new Scope(scopeEntries), sourceSha256: digest };
}
