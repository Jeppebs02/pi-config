// Engagement enforcement extension for Pi.
//
// NOT WIRED YET. The file lives in the skill folder, outside pi/agent/extensions/, so Pi does not load
// it. Wiring is a one-line re-export that is added once the active-mode run passes.
//
// Hard checks (fail closed, every egress path):
//   1. scope: every connection target and Host header, for scoped_http, Burp class B and exec tools
//   2. rate:  one shared limiter for every request, with native rate flags for scanner subprocesses
//             and an exclusive claim while a scanner runs
// Soft signals (logged, never gating): rules.autonomous and whether a human is present (hasUI).
//
// Modes:
//   no engagement.yaml up to $HOME   -> inert: nothing changes
//   engagement found and current     -> active: allowlisted tools only
//   manifest stale/invalid/in repo   -> blocked: every tool refused (integrity, not autonomy)

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { activate, findManifest } from "./src/activation.ts";
import { Audit } from "./src/audit.ts";
import { gateBurp, BURP_CLASS_A, BURP_CLASS_B, type BurpGateCtx } from "./src/burp-gate.ts";
import { identityHeaders, type IdentityHeader } from "./src/identity.ts";
import type { Identity } from "./src/manifest.ts";
import { planExec, PolicyError } from "./src/exec-policy.ts";
import { runArgv } from "./src/exec-run.ts";
import { scopedHttp, HttpRefusal } from "./src/http.ts";
import { guardHost } from "./src/dns-guard.ts";
import { SharedLimiter } from "./src/limiter.ts";
import { ScannerClaim } from "./src/scanner.ts";
import type { Scope } from "./src/scope.ts";
import { randomUUID } from "node:crypto";
import { sqliCanary, type SqliSpec } from "./src/oracles/sqli-canary.ts";
import { oobOracle } from "./src/oracles/oob.ts";
import { idorKnown, loadKnownRecords } from "./src/oracles/idor-known.ts";
import { type Outcome, type Send } from "./src/oracles/types.ts";
import { BurpCollaborator } from "./src/oob-burp.ts";
import { readBurpKey } from "./src/burp-sync.ts";
import { buildPoc } from "./src/poc.ts";
import { fingerprint } from "./src/fingerprint.ts";
import { baseScore } from "./src/cvss.ts";
import { findDuplicates, loadFindings, writeFinding, type Finding } from "./src/findings.ts";

const BASE_TOOLS = ["read", "grep", "find", "ls", "scoped_http", "scoped_exec", "oracle_check", "finding_draft"];
const BURP_TOOLS = [...BURP_CLASS_A, ...BURP_CLASS_B].map((n) => `mcp__burp__${n}`);
const ALLOWED = new Set([...BASE_TOOLS, ...BURP_TOOLS]);
const SCANNER_TIMEOUT_MS = 30 * 60_000;
const CALL_TIMEOUT_MS = 120_000;

interface Active {
  name: string;
  dir: string;
  manifestPath: string;
  rps: number;
  autonomy: "prohibited" | "allowed"; // advisory only
  audit: Audit;
  limiter: SharedLimiter;
  gate: BurpGateCtx;
  env: NodeJS.ProcessEnv;
  identity: Identity;
  identityHeaders: IdentityHeader[];
  scope: Scope;
  manifestSha: string;
  oobHost: string | null;
}

type State = { mode: "inert" } | { mode: "blocked"; reason: string; manifestPath: string | null } | ({ mode: "active" } & Active);

let state: State = { mode: "inert" };
let originalTools: string[] | null = null;
/** Burp calls that were granted limiter ids, keyed by toolCallId, released on tool_result. */
const burpLedger = new Map<string, { limiter: SharedLimiter; ids: string[] }>();
/** Oracle verdicts by check_id. A finding can only be drafted from one of these, never from model text. */
const oracleChecks = new Map<string, { outcome: Outcome; sensitive: string[] }>();

async function findRepoRoot(): Promise<string> {
  let d = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    try {
      await fs.access(join(d, ".git"));
      return d;
    } catch {
      const up = dirname(d);
      if (up === d) throw new Error("cannot locate the pi-config repo root");
      d = up;
    }
  }
}

/** Hosts behind a list of targets: "scheme://host:port" strings, or plain host / IP / cidr items (nmap). */
function hostsOf(targets: string[]): string[] {
  const out: string[] = [];
  for (const t of targets) {
    if (/^https?:\/\//i.test(t)) {
      try {
        out.push(new URL(t).hostname.replace(/^\[|\]$/g, ""));
      } catch {
        out.push(t);
      }
    } else if (!t.includes("/")) {
      out.push(t);
    } // cidr ranges are checked against the scope as ranges; DNS does not apply
  }
  return out;
}

/** DNS guard for every host behind a call. Returns the resolved addresses, or throws DnsGuardError. */
async function dnsGuardAll(targets: string[], scope: Scope): Promise<Record<string, string[]>> {
  const resolved: Record<string, string[]> = {};
  for (const h of hostsOf(targets)) resolved[h] = (await guardHost(h, scope)).addresses;
  return resolved;
}

function text(t: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text: t }], details };
}

function notify(ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info") {
  if (ctx.hasUI) ctx.ui.notify(msg, level);
}

async function refresh(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const repo = await findRepoRoot();
  const act = await activate(ctx.cwd, homedir(), repo);

  if (act.state === "inert") {
    state = { mode: "inert" };
    if (originalTools) {
      pi.setActiveTools(originalTools);
      originalTools = null;
    }
    return;
  }
  if (originalTools === null) originalTools = pi.getActiveTools();

  if (act.state === "blocked") {
    state = { mode: "blocked", reason: act.reason, manifestPath: act.manifestPath };
    pi.setActiveTools([]);
    notify(ctx, `ENGAGEMENT BLOCKED: ${act.reason}. All tools refused until fixed.`, "error");
    return;
  }

  const art = act.artifacts;
  const env = process.env;
  let headers: IdentityHeader[];
  try {
    headers = identityHeaders(art.identity, env); // missing token env var: integrity failure, fail closed
  } catch (e) {
    state = { mode: "blocked", reason: (e as Error).message, manifestPath: act.manifestPath };
    pi.setActiveTools([]);
    notify(ctx, `ENGAGEMENT BLOCKED: ${(e as Error).message}`, "error");
    return;
  }

  const tokenEnv = art.identity.token_env;
  const secrets = tokenEnv && env[tokenEnv] ? [env[tokenEnv] as string] : [];
  const rps = art.policy.rate_limit_rps;
  state = {
    mode: "active",
    name: act.name,
    dir: art.dir,
    manifestPath: act.manifestPath,
    rps,
    autonomy: art.policy.autonomous,
    audit: new Audit(join(art.dir, "audit.jsonl"), secrets, art.sourceSha256),
    limiter: new SharedLimiter({ dir: art.dir, rps }),
    gate: { scope: art.scope, identity: art.identity, env, rps },
    env,
    identity: art.identity,
    identityHeaders: headers,
    scope: art.scope,
    manifestSha: art.sourceSha256,
    oobHost: art.policy.oob_host ?? null,
  };
  pi.setActiveTools([...ALLOWED]);
  notify(
    ctx,
    `ENGAGEMENT: ${act.name} (${act.manifestPath}) rate=${rps}/s autonomy=${art.policy.autonomous} (advisory)`,
    "info",
  );
}

export default function engagement(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    try {
      await refresh(pi, ctx);
    } catch (e) {
      // A bug here must not break normal dev work. Block only if an engagement is actually present.
      const present = await findManifest(ctx.cwd, homedir()).catch(() => null);
      if (present === null) {
        state = { mode: "inert" };
        return;
      }
      state = { mode: "blocked", reason: `startup error: ${(e as Error).message}`, manifestPath: present };
      pi.setActiveTools([]);
      notify(ctx, `ENGAGEMENT BLOCKED: ${(e as Error).message}`, "error");
    }
  });

  pi.on("before_agent_start", async () => {
    if (state.mode === "active") pi.setActiveTools([...ALLOWED]);
    if (state.mode === "blocked") pi.setActiveTools([]);
  });

  // Authoritative gate for every tool call. Anything not allowed is refused, whatever the active set says.
  pi.on("tool_call", async (event, ctx) => {
    if (state.mode === "inert") return;
    if (state.mode === "blocked") return { block: true, reason: `engagement blocked: ${state.reason}` };

    const name = event.toolName;
    if (!ALLOWED.has(name)) return { block: true, reason: `${name} is not available in engagement ${state.name}` };

    if (name.startsWith("mcp__burp__")) {
      const input = (event.input ?? {}) as Record<string, unknown>;
      const g = gateBurp(name, input, state.gate);
      if (!g.allow) {
        await state.audit.write({ event: "refuse", tool: name, decision: "deny", reason: g.reason, request: input });
        return { block: true, reason: g.reason };
      }
      let resolved: Record<string, string[]>;
      try {
        resolved = await dnsGuardAll(g.targets, state.scope);
      } catch (e) {
        await state.audit.write({ event: "refuse", tool: name, decision: "deny", reason: (e as Error).message, request: input });
        return { block: true, reason: (e as Error).message };
      }
      let ids: string[];
      try {
        ids = await state.limiter.take(g.tokens);
      } catch (e) {
        return { block: true, reason: `refused: ${(e as Error).message}` };
      }
      if (ids.length) burpLedger.set(event.toolCallId, { limiter: state.limiter, ids });
      await state.audit.write({
        event: "intent",
        tool: name,
        decision: "allow",
        targets: g.targets,
        request: g.args,
        detail: { hasUI: ctx.hasUI, resolved },
      });
      for (const k of Object.keys(input)) delete input[k];
      Object.assign(input, g.args);
    }
    return undefined;
  });

  // Release the rate ledger when a gated Burp call finishes, whatever its outcome.
  pi.on("tool_result", async (event) => {
    const held = burpLedger.get(event.toolCallId);
    if (!held) return;
    burpLedger.delete(event.toolCallId);
    await held.limiter.leave(held.ids).catch(() => undefined);
  });

  pi.registerTool({
    name: "scoped_http",
    label: "Scoped HTTP",
    defaultActive: false, // only active inside an engagement (setActiveTools)
    description:
      "Send one HTTP(S) request to an in-scope host. The engagement's identity (User-Agent with token) is " +
      "added, the request is rate-limited, and redirects are NOT followed (the 3xx is returned for review).",
    parameters: Type.Object({
      url: Type.String({ description: "Absolute http(s) URL" }),
      method: Type.Optional(Type.String({ description: "GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS" })),
      headers: Type.Optional(Type.Record(Type.String(), Type.String())),
      body: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (state.mode !== "active") return text(`refused: engagement is ${state.mode}`, { refused: true });
      try {
        // Only the four request fields are forwarded. The poll exemption (purpose) is never reachable from here.
        const res = await scopedHttp(
          { url: params.url, method: params.method, headers: params.headers, body: params.body },
          {
            scope: state.scope,
            identity: state.identity,
            env: state.env,
            limiter: state.limiter,
            audit: state.audit,
            oob: { host: state.oobHost, pollPrefix: "" }, // no poll path configured: the exemption denies everything
          },
        );
        return text(JSON.stringify(res), { status: res.status });
      } catch (e) {
        if (e instanceof HttpRefusal) return text(`refused: ${e.message}`, { refused: true });
        return text(`error: ${(e as Error).message}`, { error: true });
      }
    },
  });

  pi.registerTool({
    name: "scoped_exec",
    label: "Scoped exec",
    defaultActive: false,
    description:
      "Run one allowlisted security tool (curl, ffuf, sqlmap, nmap) with an argv array. No shell. " +
      "Targets are scope-checked. Scanners claim all egress while they run and use the tool's native rate flag.",
    parameters: Type.Object({
      tool: Type.String({ description: "curl | ffuf | sqlmap | nmap" }),
      args: Type.Array(Type.String(), { description: "Arguments, one token per item, no shell syntax" }),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (state.mode !== "active") return text(`refused: engagement is ${state.mode}`, { refused: true });
      const st = state;
      let plan;
      try {
        plan = planExec(params.tool, params.args, {
          engagementDir: st.dir,
          rps: st.rps,
          scope: st.scope,
          identity: st.identityHeaders,
        });
      } catch (e) {
        const reason = e instanceof PolicyError ? e.message : (e as Error).message;
        await st.audit.write({ event: "refuse", tool: "scoped_exec", decision: "deny", reason, request: { tool: params.tool, args: params.args } });
        return text(`refused: ${reason}`, { refused: true });
      }

      let resolved: Record<string, string[]>;
      try {
        resolved = await dnsGuardAll(plan.targets, st.scope);
      } catch (e) {
        await st.audit.write({ event: "refuse", tool: "scoped_exec", decision: "deny", reason: (e as Error).message, request: { tool: params.tool, args: params.args } });
        return text(`refused: ${(e as Error).message}`, { refused: true });
      }
      await st.audit.write({
        event: "intent",
        tool: "scoped_exec",
        decision: "allow",
        targets: plan.targets,
        request: { bin: plan.bin, argv: plan.argv },
        detail: { scanner: plan.scanner, hasUI: ctx.hasUI, resolved },
      });

      const run = new AbortController();
      const onCallerAbort = () => run.abort();
      signal?.addEventListener("abort", onCallerAbort, { once: true });
      try {
        if (plan.scanner) {
          let lost: string | null = null;
          const claim = await ScannerClaim.start(st.limiter, (reason) => {
            lost = reason;
            run.abort(); // a scanner must never run without its claim
          }).catch((e: Error) => {
            throw new PolicyError(`cannot claim egress for ${plan.bin}: ${e.message}`);
          });
          try {
            const r = await runArgv(plan.bin, plan.argv, st.dir, SCANNER_TIMEOUT_MS, run.signal);
            return await finish(st, plan.targets, r, lost);
          } finally {
            await claim.release();
          }
        }
        const ids = await st.limiter.take(1);
        try {
          const r = await runArgv(plan.bin, plan.argv, st.dir, CALL_TIMEOUT_MS, run.signal);
          return await finish(st, plan.targets, r, null);
        } finally {
          await st.limiter.leave(ids);
        }
      } catch (e) {
        if (e instanceof PolicyError) return text(`refused: ${e.message}`, { refused: true });
        await st.audit.write({ event: "error", tool: "scoped_exec", reason: (e as Error).message });
        return text(`error: ${(e as Error).message}`, { error: true });
      } finally {
        signal?.removeEventListener("abort", onCallerAbort);
      }
    },
  });

  pi.registerTool({
    name: "oracle_check",
    label: "Oracle check",
    defaultActive: false,
    description:
      "Run one deterministic validation oracle. kind: sqli (boolean and in-band canary, no time-based), " +
      "oob (SSRF or XSS via the OOB provider), idor (known records, two accounts). Returns a check_id and the verdict. " +
      "Only a check_id from here can back a finding; the verdict is never set by the model.",
    parameters: Type.Object({
      kind: Type.String({ description: "sqli | oob | idor" }),
      spec: Type.String({ description: "JSON object for the oracle, as described in the engagement skill" }),
    }),
    async execute(_id, params) {
      if (state.mode !== "active") return text(`refused: engagement is ${state.mode}`, { refused: true });
      return runOracle(state, params.kind, params.spec);
    },
  });

  pi.registerTool({
    name: "finding_draft",
    label: "Finding draft",
    defaultActive: false,
    description:
      "Record a finding from an oracle check. Target, evidence and PoC come from the check. Status is confirmed only " +
      "when the oracle confirmed, otherwise draft. Never submits anything.",
    parameters: Type.Object({
      check_id: Type.String({ description: "check_id returned by oracle_check" }),
      id: Type.String({ description: "slug: [a-z0-9-], 3 to 64 characters" }),
      vuln_class: Type.String({ description: "e.g. sqli, idor, ssrf, xss" }),
      cwe: Type.String({ description: "CWE-<number>" }),
      owasp: Type.String({ description: "OWASP Top 10 category" }),
      cvss_vector: Type.String({ description: "CVSS 3.1 base vector, CVSS:3.1/AV:..." }),
      repro_steps: Type.Array(Type.String()),
      notes: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (state.mode !== "active") return text(`refused: engagement is ${state.mode}`, { refused: true });
      return draftFinding(state, params);
    },
  });
}

async function finish(
  st: Extract<State, { mode: "active" }>,
  targets: string[],
  r: { code: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean },
  lost: string | null,
) {
  await st.audit.write({
    event: "result",
    tool: "scoped_exec",
    targets,
    status: r.code ?? -1,
    detail: { signal: r.signal, timedOut: r.timedOut, aborted: r.aborted, claimLost: lost },
  });
  if (lost) return text(`aborted: scanner claim lost (${lost}); output discarded`, { aborted: true });
  const out = [r.stdout, r.stderr ? `--- stderr ---\n${r.stderr}` : ""].join("");
  return text(out || "(no output)", { code: r.code, timedOut: r.timedOut });
}

type Active = Extract<State, { mode: "active" }>;
let oobCollab: BurpCollaborator | null = null;

/** The one send path for oracles: every oracle request goes through scopedHttp, with all its gates. */
function makeSend(st: Active): Send {
  return async (req) => {
    const res = await scopedHttp(
      { url: req.url, method: req.method, headers: req.headers, body: req.body },
      { scope: st.scope, identity: st.identity, env: st.env, limiter: st.limiter, audit: st.audit },
    );
    return { status: res.status, headers: res.headers, body: res.body, url: res.url };
  };
}

async function runOracle(st: Active, kind: string, specText: string) {
  let spec: Record<string, unknown>;
  try {
    spec = JSON.parse(specText) as Record<string, unknown>;
  } catch {
    return text("refused: spec is not valid JSON", { refused: true });
  }
  const repo = await findRepoRoot();
  const send = makeSend(st);
  let outcome: Outcome;
  let sensitive: string[] = [];
  try {
    if (kind === "sqli") {
      outcome = await sqliCanary(send, spec as unknown as SqliSpec);
    } else if (kind === "oob") {
      if (!st.oobHost) throw new Error("oob_collab is not set in the manifest");
      if (!oobCollab) {
        const { url, key } = await readBurpKey(repo);
        oobCollab = new BurpCollaborator(url, key);
      }
      // The provider's callback domain must sit under the manifest's oob_collab host.
      const domain = await oobCollab.callbackDomain();
      if (domain !== st.oobHost && !domain.endsWith(`.${st.oobHost}`)) {
        throw new Error(`OOB provider domain ${domain} is not under oob_collab ${st.oobHost}`);
      }
      outcome = await oobOracle(send, oobCollab, spec as unknown as Parameters<typeof oobOracle>[2]);
    } else if (kind === "idor") {
      const kr = await loadKnownRecords(st.dir, repo);
      sensitive = Object.values(kr.accounts).map((a) => a.auth_header);
      outcome = await idorKnown(send, kr, {
        recordIndex: Number(spec.recordIndex),
        attacker: String(spec.attacker),
        env: st.env,
      });
    } else {
      throw new Error(`unknown oracle kind ${kind}`);
    }
  } catch (e) {
    const reason = (e as Error).message;
    await st.audit.write({ event: "refuse", tool: "oracle_check", decision: "deny", reason, request: { kind } });
    return text(`refused: ${reason}`, { refused: true });
  }

  const check_id = randomUUID();
  oracleChecks.set(check_id, { outcome, sensitive });
  await st.audit.write({
    event: "oracle",
    tool: "oracle_check",
    decision: "allow",
    targets: outcome.target ? [outcome.target.host] : [],
    detail: { check_id, kind, result: outcome.result, reason: outcome.reason, sends: outcome.sends },
  });
  return text(
    JSON.stringify({ check_id, kind, result: outcome.result, reason: outcome.reason, target: outcome.target, evidence: outcome.evidence, sends: outcome.sends }),
    { result: outcome.result },
  );
}

async function draftFinding(
  st: Active,
  p: { check_id: string; id: string; vuln_class: string; cwe: string; owasp: string; cvss_vector: string; repro_steps: string[]; notes?: string },
) {
  const rec = oracleChecks.get(p.check_id);
  if (!rec) return text("refused: unknown check_id; run oracle_check first", { refused: true });
  const o = rec.outcome;
  if (!o.attack || !o.target) return text("refused: this check has no attacking request to build a PoC from", { refused: true });

  let score: number;
  try {
    score = baseScore(p.cvss_vector);
  } catch (e) {
    return text(`refused: ${(e as Error).message}`, { refused: true });
  }
  const repo = await findRepoRoot();
  const tokenValue = st.identity.token_env ? (st.env[st.identity.token_env] ?? null) : null;
  const poc = buildPoc(o.attack, { tokenValue, sensitiveHeaders: rec.sensitive });
  const fp = fingerprint({
    vuln_class: p.vuln_class,
    host: o.target.host,
    endpoint: o.target.endpoint,
    method: o.target.method,
    param: o.target.param,
  });
  const dups = findDuplicates(await loadFindings(st.dir), fp);
  if (dups.length) return text(`refused: same fingerprint already recorded as ${dups.join(", ")}`, { refused: true });

  const finding: Finding = {
    id: p.id,
    vuln_class: p.vuln_class,
    mapping: { cwe: p.cwe, owasp: p.owasp },
    target: o.target,
    severity: { cvss_vector: p.cvss_vector, cvss_score: score },
    oracle_result: o.result,
    evidence: {
      request_excerpt: o.evidence.request_excerpt,
      response_excerpt: o.evidence.response_excerpt,
      ...(o.evidence.canary ? { canary: o.evidence.canary } : {}),
      ...(o.evidence.oob_interaction_id ? { oob_interaction_id: o.evidence.oob_interaction_id } : {}),
    },
    repro_steps: p.repro_steps,
    poc: { curl: poc.curl, raw_http: poc.raw_http },
    timestamp: new Date().toISOString(),
    manifest_hash: st.manifestSha,
    status: o.result === "confirmed" ? "confirmed" : "draft",
    fingerprint: fp,
    ...(p.notes ? { notes: p.notes } : {}),
  };
  let paths: { md: string; http: string };
  try {
    paths = await writeFinding(st.dir, repo, finding);
  } catch (e) {
    return text(`refused: ${(e as Error).message}`, { refused: true });
  }
  await st.audit.write({
    event: "finding",
    tool: "finding_draft",
    decision: "allow",
    targets: [o.target.host],
    detail: { id: p.id, fingerprint: fp, status: finding.status, oracle_result: o.result },
  });
  return text(
    JSON.stringify({ id: p.id, status: finding.status, oracle_result: o.result, md: paths.md, http: paths.http, env_vars: poc.env_vars }),
    { status: finding.status },
  );
}
