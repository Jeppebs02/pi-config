// Engagement enforcement extension for Pi (phase 2).
//
// NOT WIRED YET. This file lives in the skill folder, not in pi/agent/extensions/, so Pi does not
// load it. It is wired only after the live Burp checks (/status, /scope/check) pass.
//
// Behaviour:
//   no engagement.yaml up to $HOME  -> inert: nothing changes
//   engagement found and current    -> active: allowlisted tools only, every egress gated
//   anything else                   -> blocked: every tool refused (fail closed)
//
// Two layers: pi.setActiveTools() narrows what the model sees; the tool_call guard below refuses
// anything off the allowlist regardless. The guard is the authoritative one.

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
import type { Scope } from "./src/scope.ts";
import { planExec, PolicyError } from "./src/exec-policy.ts";
import { runArgv } from "./src/exec-run.ts";
import { scopedHttp, HttpRefusal } from "./src/http.ts";
import { SharedLimiter } from "./src/limiter.ts";
import { ScannerSlot } from "./src/slot.ts";

const BASE_TOOLS = ["read", "grep", "find", "ls", "scoped_http", "scoped_exec"];
const BURP_TOOLS = [...BURP_CLASS_A, ...BURP_CLASS_B].map((n) => `mcp__burp__${n}`);
const ALLOWED = new Set([...BASE_TOOLS, ...BURP_TOOLS]);
const SCANNER_TIMEOUT_MS = 30 * 60_000;
const CALL_TIMEOUT_MS = 120_000;

type Active = {
  name: string;
  dir: string;
  manifestPath: string;
  rps: number;
  audit: Audit;
  limiter: SharedLimiter;
  gate: BurpGateCtx;
  env: NodeJS.ProcessEnv;
  identity: Identity;
  scope: Scope;
  identityHeaders: IdentityHeader[];
};

type State =
  | { mode: "inert" }
  | { mode: "blocked"; reason: string; manifestPath: string | null }
  | ({ mode: "active" } & Active);

let state: State = { mode: "inert" };
let originalTools: string[] | null = null;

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
    notify(ctx, `ENGAGEMENT BLOCKED: ${act.reason}. All tools refused.`, "error");
    return;
  }

  const art = act.artifacts;
  if (art.policy.autonomous === "prohibited" && !ctx.hasUI) {
    state = { mode: "blocked", reason: "autonomous runs are prohibited for this program", manifestPath: act.manifestPath };
    pi.setActiveTools([]);
    return;
  }

  const env = process.env;
  const tokenEnv = art.identity.token_env;
  const secrets = tokenEnv && env[tokenEnv] ? [env[tokenEnv] as string] : [];
  let headers: IdentityHeader[];
  try {
    headers = identityHeaders(art.identity, env); // missing token env var fails closed here
  } catch (e) {
    state = { mode: "blocked", reason: (e as Error).message, manifestPath: act.manifestPath };
    pi.setActiveTools([]);
    notify(ctx, `ENGAGEMENT BLOCKED: ${(e as Error).message}`, "error");
    return;
  }
  const audit = new Audit(join(art.dir, "audit.jsonl"), secrets, art.sourceSha256);
  const rps = art.policy.rate_limit_rps;
  const limiter = new SharedLimiter({ dir: art.dir, rps });
  const gate: BurpGateCtx = { scope: art.scope, identity: art.identity, env, rps };
  state = {
    mode: "active",
    name: act.name,
    dir: art.dir,
    manifestPath: act.manifestPath,
    rps,
    audit,
    limiter,
    gate,
    env,
    identity: art.identity,
    scope: art.scope,
    identityHeaders: headers,
  };
  pi.setActiveTools([...ALLOWED]);
  notify(ctx, `ENGAGEMENT: ${act.name} (${act.manifestPath})`, "info");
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

  // Authoritative gate. Anything not allowed is refused, whatever the active tool set says.
  pi.on("tool_call", async (event) => {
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
      try {
        await state.limiter.take(g.tokens);
        await state.audit.write({ event: "intent", tool: name, decision: "allow", targets: g.targets, request: g.args });
      } catch (e) {
        return { block: true, reason: `refused: ${(e as Error).message}` };
      }
      for (const k of Object.keys(input)) delete input[k];
      Object.assign(input, g.args);
    }
    return undefined;
  });

  pi.registerTool({
    name: "scoped_http",
    label: "Scoped HTTP",
    defaultActive: false, // only active inside an engagement (setActiveTools)
    description:
      "Send one HTTP(S) request to an in-scope host. The engagement's identity headers are added, the " +
      "request is rate-limited, and redirects are NOT followed (the 3xx is returned for review).",
    parameters: Type.Object({
      url: Type.String({ description: "Absolute http(s) URL" }),
      method: Type.Optional(Type.String({ description: "GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS" })),
      headers: Type.Optional(Type.Record(Type.String(), Type.String())),
      body: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (state.mode !== "active") return text(`refused: engagement is ${state.mode}`, { refused: true });
      try {
        const res = await scopedHttp(params, {
          scope: state.scope,
          identity: state.identity,
          env: state.env,
          limiter: state.limiter,
          audit: state.audit,
        });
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
      "Run one allowlisted security tool (curl, ffuf, feroxbuster, sqlmap, nmap) with an argv array. " +
      "No shell. Scanners run exclusively and use the tool's native rate flag. Hosts are scope-checked.",
    parameters: Type.Object({
      tool: Type.String({ description: "curl | ffuf | feroxbuster | sqlmap | nmap" }),
      args: Type.Array(Type.String(), { description: "Arguments, one token per item, no shell syntax" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (state.mode !== "active") return text(`refused: engagement is ${state.mode}`, { refused: true });
      let plan;
      try {
        plan = planExec(params.tool, params.args, {
          engagementDir: state.dir,
          rps: state.rps,
          interactive: ctx.hasUI,
          scope: state.scope,
          identity: state.identityHeaders,
        });
      } catch (e) {
        const reason = e instanceof PolicyError ? e.message : (e as Error).message;
        await state.audit.write({ event: "refuse", tool: "scoped_exec", decision: "deny", reason, request: { tool: params.tool, args: params.args } });
        return text(`refused: ${reason}`, { refused: true });
      }

      await state.audit.write({ event: "intent", tool: "scoped_exec", decision: "allow", targets: plan.targets, request: { bin: plan.bin, argv: plan.argv } });
      let slot: ScannerSlot | null = null;
      try {
        if (plan.scanner) {
          slot = new ScannerSlot(state.dir);
          await slot.acquire(60_000);
        } else {
          await state.limiter.take(1);
        }
        const r = await runArgv(plan.bin, plan.argv, state.dir, plan.scanner ? SCANNER_TIMEOUT_MS : CALL_TIMEOUT_MS);
        await state.audit.write({ event: "result", tool: "scoped_exec", targets: plan.targets, status: r.code ?? -1, detail: { signal: r.signal, timedOut: r.timedOut } });
        const out = [r.stdout, r.stderr ? `--- stderr ---\n${r.stderr}` : ""].join("");
        return text(out || "(no output)", { code: r.code, timedOut: r.timedOut });
      } catch (e) {
        await state.audit.write({ event: "error", tool: "scoped_exec", reason: (e as Error).message });
        return text(`error: ${(e as Error).message}`, { error: true });
      } finally {
        if (slot) await slot.release();
      }
    },
  });
}

