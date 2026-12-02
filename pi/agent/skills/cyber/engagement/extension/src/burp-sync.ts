// Push the rendered engagement scope into Burp's target scope, then verify it.
//
// usage: node burp-sync.ts <engagement folder> [--apply --fresh-project] [--burp-url URL]
//
// DRY RUN is the default: it prints the planned calls and touches nothing.
// --apply pushes the scope. It also requires --fresh-project, the acknowledgement that this Burp
// project is new for this engagement. burp-mcp has no endpoint that clears or reads Burp's scope,
// so a stale include from a previous engagement cannot be detected by the API. Verification uses
// /scope/check, which only covers hosts we already know about.
//
// Open items until Burp is running (verify live before --apply):
//   - the URL pattern format /scope/include accepts (this file sends "https://<host>/*")
//   - whether /status reports anything about scope
//   - how /scope/check answers for wildcard entries

import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadArtifacts, type Artifacts } from "./manifest.ts";

export interface SyncPlan {
  includes: { pattern: string; host: string }[];
  excludes: { pattern: string; host: string }[];
  probes: { url: string; expect: boolean; why: string }[];
  unverified: string[];
}

/** Pure: what would be pushed, and what must be verified afterwards. */
export function planScopeSync(art: Artifacts): SyncPlan {
  const includes: SyncPlan["includes"] = [];
  const excludes: SyncPlan["excludes"] = [];
  const probes: SyncPlan["probes"] = [];
  const unverified: string[] = [];
  for (const e of art.scopeEntries) {
    // Verified live (throwaway project): /scope/include accepts "https://<host>" (no /*) and
    // /scope/check then reports in_scope true. Wildcard and regex forms are rejected with 400, and
    // CIDRs have no host pattern. Those entries stay enforced by the tool gate; Burp cannot hold them.
    if (e.kind === "cidr") {
      unverified.push(`${e.verb} cidr ${e.value}: no Burp pattern; enforced by the tool gate only`);
      continue;
    }
    if (e.kind === "wildcard") {
      unverified.push(`${e.verb} wildcard *.${e.value}: Burp rejects wildcard patterns; enforced by the tool gate only`);
      continue;
    }
    const pattern = `https://${e.value}`;
    if (e.verb === "allow") {
      includes.push({ pattern, host: e.value });
      probes.push({ url: `https://${e.value}/`, expect: true, why: `allow host ${e.value}` });
    } else {
      excludes.push({ pattern, host: e.value });
      probes.push({ url: `https://${e.value}/`, expect: false, why: `deny host ${e.value}` });
    }
  }
  probes.push({ url: "https://canary-not-in-scope.invalid/", expect: false, why: "default deny canary" });
  return { includes, excludes, probes, unverified };
}

async function findRepoRoot(): Promise<string> {
  let d = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (await fs.access(join(d, ".git")).then(() => true, () => false)) return d;
    const up = dirname(d);
    if (up === d) throw new Error("cannot locate the pi-config repo root");
    d = up;
  }
}

export async function readBurpKey(repoRoot: string): Promise<{ url: string; key: string }> {
  const raw = await fs.readFile(join(repoRoot, "pi", "agent", "mcp.linux.json"), "utf8");
  const cfg = JSON.parse(raw) as { mcpServers?: Record<string, { env?: Record<string, string> }> };
  const env = cfg.mcpServers?.burp?.env ?? {};
  const key = env.BURP_API_KEY;
  if (!key) throw new Error("no burp.env.BURP_API_KEY in mcp.linux.json");
  return { url: env.BURP_API_URL ?? "http://127.0.0.1:8089", key };
}

async function call(base: string, key: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-API-Key": key, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function verdict(resp: unknown): boolean | null {
  if (typeof resp === "object" && resp !== null) {
    const r = resp as Record<string, unknown>;
    if (typeof r.in_scope === "boolean") return r.in_scope;
    if (typeof r.inScope === "boolean") return r.inScope;
    if (typeof r.result === "boolean") return r.result;
  }
  if (typeof resp === "boolean") return resp;
  return null; // unknown shape: treated as a failed verification
}

export async function main(argv: string[]): Promise<number> {
  const eng = argv.find((a) => !a.startsWith("--"));
  if (!eng) {
    console.error("usage: burp-sync.ts <engagement folder> [--apply --fresh-project] [--burp-url URL]");
    return 2;
  }
  const apply = argv.includes("--apply");
  const fresh = argv.includes("--fresh-project");
  const urlFlag = argv.indexOf("--burp-url");
  const art = await loadArtifacts(eng);
  const plan = planScopeSync(art);

  const repoRoot = await findRepoRoot();
  const { url, key } = await readBurpKey(repoRoot);
  const base = urlFlag >= 0 ? argv[urlFlag + 1] : url;

  console.log(`burp-sync: ${art.policy.program}, manifest sha256 ${art.sourceSha256.slice(0, 12)}, Burp at ${base}`);
  console.log("planned includes:", plan.includes.map((i) => i.pattern));
  console.log("planned excludes:", plan.excludes.map((e) => e.pattern));
  if (plan.unverified.length) console.log("UNVERIFIED:\n  - " + plan.unverified.join("\n  - "));

  const status = await call(base, key, "/status");
  console.log("Burp /status:", JSON.stringify(status));
  console.log("NOTE: burp-mcp has no endpoint that reads Burp's current scope. Eyeball Target > Scope in Burp now.");

  if (!apply) {
    console.log("dry run: nothing pushed. Re-run with --apply --fresh-project to push.");
    return 0;
  }
  if (!fresh) {
    console.error("refusing: --apply needs --fresh-project (confirm this Burp project is new for this engagement).");
    return 3;
  }

  for (const i of plan.includes) await call(base, key, "/scope/include", { pattern: i.pattern, protocol: "https", host: i.host, port: "", file: "" });
  for (const e of plan.excludes) await call(base, key, "/scope/exclude", { pattern: e.pattern, protocol: "https", host: e.host, port: "", file: "" });

  let failed = 0;
  for (const p of plan.probes) {
    const got = verdict(await call(base, key, "/scope/check", { url: p.url }));
    const ok = got === p.expect;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${p.url} expected ${p.expect} got ${got} (${p.why})`);
  }
  if (failed) {
    console.error(`${failed} verification probe(s) failed: do not send traffic until Burp's scope matches scope.txt.`);
    return 1;
  }
  console.log("scope pushed and verified against the probes.");
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`burp-sync: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
