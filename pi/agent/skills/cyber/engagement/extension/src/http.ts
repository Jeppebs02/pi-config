// scoped_http: the one direct HTTP path. Order of operations, each step can refuse:
//   1. parse the connection target, check it against scope
//   2. check any Host header against the connection target
//   3. inject identity headers (overwriting caller values)
//   4. write the audit intent (if this fails, nothing is sent)
//   5. take one limiter token
//   6. send with redirects disabled; the 3xx comes back to the caller for review

import { injectHeaders, IdentityError } from "./identity.ts";
import type { Audit } from "./audit.ts";
import type { Identity } from "./manifest.ts";
import type { SharedLimiter } from "./limiter.ts";
import { decideOobPoll, type Scope } from "./scope.ts";
import { assertHostMatchesTarget, parseHostHeader, parseUrlTarget, TargetError } from "./target.ts";
import { DnsGuardError, guardHost, type Lookup } from "./dns-guard.ts";

export class HttpRefusal extends Error {}

export interface ScopedHttpArgs {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout_ms?: number;
  /**
   * "target" (default) is checked against target scope. "oob_poll" is the poll exemption: only GET to
   * the oob_collab host on the provider's poll path. The model-facing tool never sets this.
   */
  purpose?: "target" | "oob_poll";
}

export interface ScopedHttpDeps {
  scope: Scope;
  identity: Identity;
  env: NodeJS.ProcessEnv;
  limiter: SharedLimiter;
  audit: Audit;
  fetchImpl?: typeof fetch;
  /** Injectable resolver for tests. Defaults to the system resolver. */
  lookup?: Lookup;
  /** The oob_collab host and the poll path prefix for the poll exemption. */
  oob?: { host: string | null; pollPrefix: string };
}

export interface ScopedHttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  body_truncated: boolean;
  url: string;
}

const MAX_BODY = 1_000_000;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export async function scopedHttp(args: ScopedHttpArgs, deps: ScopedHttpDeps): Promise<ScopedHttpResult> {
  const method = (args.method ?? "GET").toUpperCase();
  if (!METHODS.has(method)) throw new HttpRefusal(`method ${method} is not allowed`);

  let target;
  try {
    target = parseUrlTarget(args.url);
  } catch (e) {
    throw await refuse(deps, args, `URL refused: ${(e as TargetError).message}`);
  }
  const d =
    args.purpose === "oob_poll"
      ? decideOobPoll(target.host, method, new URL(args.url).pathname, deps.oob?.host ?? null, deps.oob?.pollPrefix ?? "")
      : deps.scope.decideHost(target.host);
  if (!d.allowed) throw await refuse(deps, args, `connection target ${target.host}: ${d.reason}`);

  for (const [k, v] of Object.entries(args.headers ?? {})) {
    if (k.toLowerCase() === "host") {
      try {
        assertHostMatchesTarget(target, parseHostHeader(v));
      } catch (e) {
        throw await refuse(deps, args, (e as Error).message);
      }
    }
  }

  let headers: Record<string, string>;
  try {
    headers = injectHeaders(args.headers, deps.identity, deps.env);
  } catch (e) {
    throw await refuse(deps, args, (e as IdentityError).message);
  }

  let resolved: string[];
  try {
    resolved = (await guardHost(target.host, deps.scope, deps.lookup)).addresses;
  } catch (e) {
    throw await refuse(deps, args, (e as DnsGuardError).message);
  }

  const targetStr = `${target.scheme}://${target.host}:${target.port}`;
  // Replayable record: caller-visible parts, with identity headers shown as redacted values by the audit layer.
  const request = { method, url: args.url, headers, body: args.body ?? "" };
  await deps.audit.write({ event: "intent", tool: "scoped_http", decision: "allow", targets: [targetStr], request, detail: { resolved } });

  const ids = await deps.limiter.take(1);
  let res: Response;
  let text: string;
  try {
    const f = deps.fetchImpl ?? fetch;
    res = await f(args.url, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : args.body,
      redirect: "manual",
      signal: AbortSignal.timeout(args.timeout_ms ?? 30000),
    });
    text = await res.text();
  } finally {
    await deps.limiter.leave(ids);
  }
  const truncated = text.length > MAX_BODY;
  const out: ScopedHttpResult = {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body: truncated ? text.slice(0, MAX_BODY) : text,
    body_truncated: truncated,
    url: args.url,
  };
  await deps.audit.write({ event: "result", tool: "scoped_http", targets: [targetStr], status: res.status });
  return out;
}

async function refuse(deps: ScopedHttpDeps, args: ScopedHttpArgs, reason: string): Promise<HttpRefusal> {
  // Refusals are audited too. If the audit write fails, that error surfaces instead, which also refuses.
  await deps.audit.write({ event: "refuse", tool: "scoped_http", decision: "deny", reason, request: { url: args.url, method: args.method ?? "GET" } });
  return new HttpRefusal(reason);
}
