// Argv policy for scoped_exec. No shell is ever involved: the planned argv goes straight to execFile.
//
// Each tool has an ALLOWLIST of flags with their arity. Any flag not on the list is refused, so
// unknown options (including escape hatches like sqlmap --os-shell or nmap --script) fail closed.
// The policy also:
//   - injects the native rate flag derived from rules.rate_limit_rps (scanners only; see below)
//   - injects the identity header with the tool's native flag
//   - checks every host/URL/range argument against the scope
//   - refuses scanner tools (ffuf, sqlmap, nmap, feroxbuster) when no human is present (hasUI=false)
//
// Honest limit: this is a policy over each tool's documented flags, not a sandbox. The tools
// themselves can still open connections the policy did not see. The OS-level backstop (phase 5)
// is the containment for that.

import { isAbsolute, relative, resolve } from "node:path";
import { parseIpLiteral, normalizeHost, type Scope } from "./scope.ts";
import { assertHostMatchesTarget, parseHostHeader, parseUrlTarget, TargetError, type Target } from "./target.ts";
import type { IdentityHeader } from "./identity.ts";

export class PolicyError extends Error {}

export interface ExecCtx {
  engagementDir: string;
  rps: number;
  /** True when a human is at the keyboard (ctx.hasUI). Scanner tools need one; unattended runs are refused. */
  interactive: boolean;
  scope: Scope;
  identity: IdentityHeader[];
}

export interface ExecPlan {
  bin: string;
  argv: string[];
  /** Connection targets checked against scope, for the audit log. */
  targets: string[];
  /** True for tools that generate many requests from one invocation. */
  scanner: boolean;
}

type Arity = 0 | 1;
interface Spec {
  bin: string;
  scanner: boolean;
  flags: Record<string, Arity>;
  /** Flags the policy sets itself; the caller may not pass them. */
  reserved: string[];
  /** Flags whose path value must stay inside the engagement folder. */
  pathFlags: string[];
  /** Flags whose value is a URL target. */
  urlFlags?: string[];
  /** Build the policy's own flags. */
  build(ctx: ExecCtx, user: Parsed): { own: string[]; targets: string[] };
}

interface Parsed {
  flags: Array<{ name: string; value?: string }>;
  positional: string[];
}

function parseArgs(args: string[], spec: Spec): Parsed {
  const flags: Parsed["flags"] = [];
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === "--") throw new PolicyError("'--' is not allowed");
    if (!t.startsWith("-") || t === "-") {
      positional.push(t);
      continue;
    }
    let name = t;
    let value: string | undefined;
    const eq = t.indexOf("=");
    if (t.startsWith("--") && eq > 0) {
      name = t.slice(0, eq);
      value = t.slice(eq + 1);
    }
    if (!(name in spec.flags)) {
      // short flag with an attached value, e.g. -p80 or -H"X: y" (only for value flags)
      const short = t.slice(0, 2);
      if (!t.startsWith("--") && short in spec.flags && spec.flags[short] === 1 && t.length > 2) {
        flags.push({ name: short, value: t.slice(2) });
        continue;
      }
      throw new PolicyError(`flag ${name} is not allowed for ${spec.bin}`);
    }
    if (spec.reserved.includes(name)) throw new PolicyError(`flag ${name} is set by the policy and cannot be passed`);
    if (spec.flags[name] === 1) {
      if (value === undefined) {
        value = args[++i];
        if (value === undefined) throw new PolicyError(`flag ${name} needs a value`);
      }
    } else if (value !== undefined) {
      throw new PolicyError(`flag ${name} takes no value`);
    }
    flags.push({ name, value });
  }
  return { flags, positional };
}

function valuesOf(p: Parsed, names: string[]): string[] {
  return p.flags.filter((f) => names.includes(f.name)).map((f) => f.value ?? "");
}

function assertPaths(p: Parsed, spec: Spec, ctx: ExecCtx): void {
  for (const f of p.flags) {
    if (!spec.pathFlags.includes(f.name)) continue;
    const full = resolve(ctx.engagementDir, f.value ?? "");
    const rel = relative(ctx.engagementDir, full);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new PolicyError(`output path for ${f.name} must stay inside the engagement folder`);
  }
}

function urlTargetOf(raw: string, scanner: boolean): Target {
  if (!/^https?:\/\//i.test(raw)) throw new PolicyError(`URL argument needs an explicit http(s):// scheme: ${JSON.stringify(raw)}`);
  // FUZZ placeholders are allowed in the path and query only. A fuzzed authority would hit unknown hosts.
  const authority = raw.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] ?? "";
  if (/FUZZ/.test(authority)) throw new PolicyError("fuzzing the host part of a URL is not allowed");
  if (/[{}[\]]/.test(raw) && !scanner) throw new PolicyError("URL globbing / brace expansion is not allowed");
  try {
    return parseUrlTarget(raw.replace(/FUZZ/g, "fuzz"));
  } catch (e) {
    throw new PolicyError(`URL refused: ${(e as TargetError).message}`);
  }
}

function assertScope(scope: Scope, host: string, what: string): void {
  const d = scope.decideHost(host);
  if (!d.allowed) throw new PolicyError(`${what} ${host}: ${d.reason}`);
}

/** Reject a caller-supplied header that the policy owns, and check any Host header against the URL target. */
function checkHeaderArgs(p: Parsed, owned: Set<string>, target: Target | null): void {
  for (const h of valuesOf(p, ["-H", "--header"])) {
    const idx = h.indexOf(":");
    if (idx < 1) throw new PolicyError(`malformed header ${JSON.stringify(h)}`);
    const name = h.slice(0, idx).trim().toLowerCase();
    if (owned.has(name)) throw new PolicyError(`header ${name} is set by the policy and cannot be overridden`);
    if (name === "host") {
      if (!target) throw new PolicyError("Host header is not allowed here");
      try {
        assertHostMatchesTarget(target, parseHostHeader(h.slice(idx + 1)));
      } catch (e) {
        throw new PolicyError((e as Error).message);
      }
    }
  }
}

/** Flags the policy owns for identity, per tool. Lower-cased header names. */
function ownedHeaderNames(ctx: ExecCtx): Set<string> {
  return new Set(["user-agent", ...ctx.identity.map((h) => h.name.toLowerCase())]);
}

function headerArgs(ctx: ExecCtx): string[] {
  const out: string[] = [];
  for (const h of ctx.identity) out.push("-H", `${h.name}: ${h.value}`);
  return out;
}

function rateInt(rps: number): number {
  const n = Math.floor(rps);
  if (n < 1) throw new PolicyError(`rate ${rps} rps is below 1 req/s, which this tool cannot express; refusing`);
  return n;
}

const CURL: Spec = {
  bin: "curl",
  scanner: false,
  flags: {
    "-s": 0, "-S": 0, "-i": 0, "-I": 0, "-k": 0, "-v": 0, "--compressed": 0, "--http1.1": 0, "--http2": 0,
    "--path-as-is": 0, "-G": 0,
    "-X": 1, "--request": 1, "-H": 1, "--header": 1, "-d": 1, "--data": 1, "--data-raw": 1, "--data-binary": 1,
    "-o": 1, "-m": 1, "--max-time": 1, "-w": 1, "-b": 1,
  },
  reserved: [],
  pathFlags: ["-o"],
  build(ctx, user) {
    if (user.positional.length !== 1) throw new PolicyError("curl takes exactly one URL (one request per invocation)");
    const url = user.positional[0];
    if (/[{}[\]]/.test(url)) throw new PolicyError("curl URL globbing is not allowed");
    const target = urlTargetOf(url, false);
    assertScope(ctx.scope, target.host, "host");
    checkHeaderArgs(user, ownedHeaderNames(ctx), target);
    for (const d of valuesOf(user, ["-d", "--data", "--data-raw", "--data-binary"])) {
      if (d.startsWith("@")) throw new PolicyError("reading request bodies from files (@file) is not allowed");
    }
    return { own: ["-g", ...headerArgs(ctx)], targets: [`${target.scheme}://${target.host}:${target.port}`] };
  },
};

const FFUF: Spec = {
  bin: "ffuf",
  scanner: true,
  flags: {
    "-u": 1, "-w": 1, "-H": 1, "-X": 1, "-d": 1, "-mc": 1, "-fc": 1, "-fs": 1, "-fw": 1, "-fl": 1,
    "-ms": 1, "-mr": 1, "-t": 1, "-p": 1, "-timeout": 1, "-e": 1, "-recursion": 0, "-recursion-depth": 1,
    "-ac": 0, "-s": 0, "-v": 0, "-o": 1, "-of": 1,
  },
  reserved: ["-rate"],
  pathFlags: ["-o"],
  urlFlags: ["-u"],
  build(ctx, user) {
    if (user.positional.length) throw new PolicyError("ffuf takes its target via -u only");
    const urls = valuesOf(user, ["-u"]);
    if (urls.length !== 1) throw new PolicyError("ffuf takes exactly one -u");
    const target = urlTargetOf(urls[0], true);
    assertScope(ctx.scope, target.host, "host");
    checkHeaderArgs(user, ownedHeaderNames(ctx), null);
    for (const h of valuesOf(user, ["-H"])) if (/FUZZ/.test(h) && /^host:/i.test(h)) throw new PolicyError("fuzzing the Host header is not allowed");
    return { own: ["-rate", String(rateInt(ctx.rps)), ...headerArgs(ctx)], targets: [`${target.scheme}://${target.host}:${target.port}`] };
  },
};

const FEROX: Spec = {
  bin: "feroxbuster",
  scanner: true,
  flags: {
    "-u": 1, "-w": 1, "-H": 1, "-x": 1, "-t": 1, "-d": 1, "-s": 1, "-C": 1, "-k": 0, "-n": 0, "-q": 0,
    "--timeout": 1, "-o": 1,
  },
  reserved: ["-a", "--user-agent", "--rate-limit"],
  pathFlags: ["-o"],
  urlFlags: ["-u"],
  build(ctx, user) {
    if (user.positional.length) throw new PolicyError("feroxbuster takes its target via -u only");
    const urls = valuesOf(user, ["-u"]);
    if (urls.length !== 1) throw new PolicyError("feroxbuster takes exactly one -u");
    const target = urlTargetOf(urls[0], true);
    assertScope(ctx.scope, target.host, "host");
    checkHeaderArgs(user, ownedHeaderNames(ctx), null);
    const own: string[] = ["--rate-limit", String(rateInt(ctx.rps))];
    for (const h of ctx.identity) {
      if (h.name.toLowerCase() === "user-agent") own.push("-a", h.value);
      else own.push("-H", `${h.name}: ${h.value}`);
    }
    return { own, targets: [`${target.scheme}://${target.host}:${target.port}`] };
  },
};

const SQLMAP: Spec = {
  bin: "sqlmap",
  scanner: true,
  flags: {
    "-u": 1, "--data": 1, "--method": 1, "--cookie": 1, "--level": 1, "--risk": 1, "-p": 1, "--dbms": 1,
    "--technique": 1, "--batch": 0, "--banner": 0, "--current-user": 0, "--current-db": 0, "--dbs": 0,
    "--tables": 0, "--columns": 0, "--dump": 0, "-D": 1, "-T": 1, "-C": 1, "--timeout": 1, "--retries": 1,
    "--flush-session": 0, "--output-dir": 1, "-v": 1, "--smart": 0, "--string": 1, "--not-string": 1, "--code": 1,
  },
  reserved: ["--delay", "--threads", "--user-agent", "--headers", "--random-agent"],
  pathFlags: ["--output-dir"],
  urlFlags: ["-u"],
  build(ctx, user) {
    if (user.positional.length) throw new PolicyError("sqlmap takes its target via -u only");
    const urls = valuesOf(user, ["-u"]);
    if (urls.length !== 1) throw new PolicyError("sqlmap takes exactly one -u");
    const target = urlTargetOf(urls[0], true);
    assertScope(ctx.scope, target.host, "host");
    checkHeaderArgs(user, ownedHeaderNames(ctx), null);
    const delay = (1 / ctx.rps).toFixed(3);
    const own = ["--delay", delay, "--threads", "1"];
    if (!user.flags.some((f) => f.name === "--batch")) own.push("--batch");
    const ua = ctx.identity.find((h) => h.name.toLowerCase() === "user-agent");
    if (ua) own.push(`--user-agent=${ua.value}`);
    const others = ctx.identity.filter((h) => h.name.toLowerCase() !== "user-agent");
    if (others.length) own.push(`--headers=${others.map((h) => `${h.name}: ${h.value}`).join("\n")}`);
    return { own, targets: [`${target.scheme}://${target.host}:${target.port}`] };
  },
};

const NMAP: Spec = {
  bin: "nmap",
  scanner: true,
  flags: {
    "-p": 1, "-Pn": 0, "-n": 0, "-sS": 0, "-sT": 0, "-sU": 0, "-F": 0, "--top-ports": 1, "--open": 0,
    "-v": 0, "--reason": 0, "-T2": 0, "-T3": 0, "-T4": 0, "--max-retries": 1, "--host-timeout": 1,
    "-oN": 1, "-oX": 1, "-oG": 1,
  },
  reserved: ["--max-rate"],
  pathFlags: ["-oN", "-oX", "-oG"],
  build(ctx, user) {
    if (!user.positional.length) throw new PolicyError("nmap needs at least one target");
    const targets: string[] = [];
    for (const raw of user.positional) {
      for (const t of raw.split(",")) {
        // IPv4 ranges (10.0.0.1-50, 10.0.0.*) and empty items. Hostnames with dashes are fine.
        if (t === "" || (/^[\d.*-]+$/.test(t) && /[-*]/.test(t))) {
          throw new PolicyError(`nmap target range/wildcard is not allowed: ${t}`);
        }
        if (t.includes("/")) {
          const [addr, bits] = t.split("/");
          const d = ctx.scope.decideCidrRange(`${addr}/${bits}`);
          if (!d.allowed) throw new PolicyError(`nmap range ${t}: ${d.reason}`);
        } else if (parseIpLiteral(t)) {
          assertScope(ctx.scope, t, "target");
        } else {
          const host = normalizeHost(t);
          if (host === null) throw new PolicyError(`nmap target is not a valid host: ${t}`);
          assertScope(ctx.scope, host, "target");
        }
        targets.push(t);
      }
    }
    return { own: ["--max-rate", String(rateInt(ctx.rps))], targets };
  },
};

const SPECS: Record<string, Spec> = { curl: CURL, ffuf: FFUF, feroxbuster: FEROX, sqlmap: SQLMAP, nmap: NMAP };

export const ALLOWED_TOOLS = Object.keys(SPECS);

/** Plan an exec call. Throws PolicyError on any refusal; nothing is run here. */
export function planExec(tool: string, args: string[], ctx: ExecCtx): ExecPlan {
  const spec = Object.hasOwn(SPECS, tool) ? SPECS[tool] : undefined;
  if (!spec) throw new PolicyError(`tool ${JSON.stringify(tool)} is not on the exec allowlist (${ALLOWED_TOOLS.join(", ")})`);
  // Pluto bans unattended/fire-and-forget scanning, not targeted human-directed fuzzing. So scanner
  // tools run only with a human present, gated by the scanner slot and the native rate flag.
  if (spec.scanner && !ctx.interactive) {
    throw new PolicyError(`${tool} needs a human at the keyboard; unattended scanner runs are refused`);
  }
  if (args.some((a) => /\0/.test(a))) throw new PolicyError("NUL bytes in arguments");
  const parsed = parseArgs(args, spec);
  assertPaths(parsed, spec, ctx);
  const { own, targets } = spec.build(ctx, parsed);
  // Policy flags first, then the caller's args (already validated flag by flag), so a URL stays last.
  return { bin: spec.bin, argv: [...own, ...args], targets, scanner: spec.scanner };
}

/** Exported for tests: the allowlist entry for a tool, or undefined. */
export function specFor(tool: string): { bin: string; scanner: boolean } | undefined {
  const s = Object.hasOwn(SPECS, tool) ? SPECS[tool] : undefined;
  return s ? { bin: s.bin, scanner: s.scanner } : undefined;
}
