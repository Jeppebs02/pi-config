// Gate for burp-mcp tools (mcp__burp__<tool>). Pure: decides and rewrites arguments, sends nothing.
//
// Classes (approved gate list, with the refinements from the phase 2 review):
//   A  read / local, no egress                      -> allowed unchanged
//   B  egress through Burp's HTTP client           -> target + Host + identity checked, tokens taken
//   OFF everything else, including unknown tools    -> refused
//
// Unknown tools are OFF by default, so a new burp-mcp release cannot widen the surface silently.

import { injectHeaders, injectIntoRawRequest, type IdentityError } from "./identity.ts";
import type { Identity } from "./manifest.ts";
import { normalizeHost, type Scope } from "./scope.ts";
import { assertHostMatchesTarget, parseHostHeader, parseUrlTarget, TargetError, type Target } from "./target.ts";

export class BurpGateError extends Error {}

export type Gate =
  | { allow: true; args: Record<string, unknown>; tokens: number; targets: string[] }
  | { allow: false; reason: string };

export interface BurpGateCtx {
  scope: Scope;
  identity: Identity;
  env: NodeJS.ProcessEnv;
  rps: number;
}

const CLASS_A = new Set([
  "proxy_history", "proxy_websocket_history", "search_requests", "search_responses", "get_response_body",
  "sitemap_get", "traffic_analysis", "annotate_request", "decode_encode", "crypto_utils", "comparer_diff",
  "sequencer_analyze", "extract_from_response", "repeater_tabs", "build_request", "build_multipart",
  "burp_status", "scope_check", "extension_list", "collaborator_generate", "collaborator_poll",
]);

const CLASS_B = new Set(["send_request", "send_raw_request", "send_to_repeater", "send_batch"]);

/** Tools that are off, with the reason, for the refusal message. Anything not listed is off too. */
const OFF_REASON: Record<string, string> = {
  modify_and_resend: "the target is a proxy-history item id; the target cannot be checked from the arguments",
  request_sequence: "no pacing parameter; the bucket cannot pace a multi-step sequence",
  send_via_proxy: "sends directly from the MCP process, outside the Burp call path",
  helper_login: "sends directly from the MCP process and writes Burp's cookie jar",
  active_scan: "Class C: automated scanner (rules.automated_scanning is per-program)",
  audit_after_crawl: "Class C: scanner",
  passive_scan: "Class C: scanner (unverified target behaviour)",
  scan_config: "Class C: scanner configuration",
  scan_insertion_points: "Class C: scanner",
  scan_issues: "Class C: scanner",
  scan_status: "Class C: scanner",
  scan_task_control: "Class C: scanner control",
  create_scan_issue: "Class C: scanner",
  intruder_attack: "Class C: automated attack tool",
  intruder_results: "Class C: automated attack tool",
  bcheck: "Class C: automated checks",
  crawler_start: "Class C: crawler",
  crawler_status: "Class C: crawler",
  content_discovery: "Class C: directory brute force",
  dns_resolve: "class E: DNS egress, not needed yet",
  graphql_introspect: "class E: egress, not enabled",
  swagger_import: "class E: fetches a remote document",
  render_response: "class E: loads sub-resources from arbitrary hosts; high risk, needs its own sandbox",
  response_header_analysis: "class E: may fetch the URL",
  response_compare_bulk: "unverified: may re-send requests",
  export_request: "unverified: may write files outside the engagement",
  export_issues: "unverified: may write files outside the engagement",
  scope_include: "config-editing: the agent must not widen scope",
  scope_exclude: "config-editing",
  proxy_intercept: "config-editing",
  proxy_match_replace: "config-editing: can rewrite Host and redirect traffic",
  session_rules: "config-editing",
  session_macro: "config-editing",
  persistence_store: "config-editing: writes extension storage",
  cookie_jar: "config-editing: writes Burp's cookie jar",
  cookies: "config-editing: writes Burp's cookie jar",
};

export function burpToolName(mcpName: string): string | null {
  const m = /^mcp__burp__(.+)$/.exec(mcpName);
  return m ? m[1] : null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function headersOf(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new BurpGateError("headers must be an object");
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val !== "string") throw new BurpGateError(`header ${k} must be a string`);
    if (/[\r\n\0]/.test(k + val)) throw new BurpGateError("header contains control characters");
    out[k] = val;
  }
  return out;
}

/** Check a url-form request and return its rewritten header object and target. */
function gateUrlRequest(
  url: string,
  headers: Record<string, string>,
  ctx: BurpGateCtx,
): { target: Target; headers: Record<string, string> } {
  let target: Target;
  try {
    target = parseUrlTarget(url);
  } catch (e) {
    throw new BurpGateError((e as TargetError).message);
  }
  const d = ctx.scope.decideHost(target.host);
  if (!d.allowed) throw new BurpGateError(`connection target ${target.host}: ${d.reason}`);
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "host") {
      try {
        assertHostMatchesTarget(target, parseHostHeader(v));
      } catch (e) {
        throw new BurpGateError((e as Error).message);
      }
    }
  }
  return { target, headers: injectHeaders(headers, ctx.identity, ctx.env) };
}

/** Raw-bytes check: exactly one Host header, matching the connection target. */
function gateRawBytes(b64: string, conn: Target, ctx: BurpGateCtx): string {
  const raw = Buffer.from(b64, "base64");
  if (raw.length === 0) throw new BurpGateError("empty raw request");
  const text = raw.toString("latin1");
  const hostLines = text.split(/\r?\n/).filter((l) => /^host:/i.test(l));
  if (hostLines.length !== 1) throw new BurpGateError(`raw request must carry exactly one Host header (found ${hostLines.length})`);
  try {
    assertHostMatchesTarget(conn, parseHostHeader(hostLines[0].slice(5)));
  } catch (e) {
    throw new BurpGateError((e as Error).message);
  }
  try {
    return injectIntoRawRequest(raw, ctx.identity, ctx.env).toString("base64");
  } catch (e) {
    throw new BurpGateError((e as IdentityError).message);
  }
}

function gateSend(tool: string, args: Record<string, unknown>, ctx: BurpGateCtx): { args: Record<string, unknown>; tokens: number; targets: string[] } {
  if (tool === "send_request" || tool === "send_to_repeater") {
    if (str(args.request) !== undefined) throw new BurpGateError(`${tool}: use the url form; raw form has no checkable connection target`);
    const url = str(args.url);
    if (!url) throw new BurpGateError(`${tool}: url is required`);
    const { target, headers } = gateUrlRequest(url, headersOf(args.headers), ctx);
    const out: Record<string, unknown> = { ...args, headers, follow_redirects: false };
    if (tool === "send_to_repeater") out.use_https = target.scheme === "https";
    return { args: out, tokens: 1, targets: [`${target.scheme}://${target.host}:${target.port}`] };
  }

  if (tool === "send_raw_request") {
    const host = str(args.host);
    if (!host) throw new BurpGateError("send_raw_request: host is required");
    const h = normalizeHost(host.replace(/^\[|\]$/g, "")) ?? host.replace(/^\[|\]$/g, "");
    const port = Number(args.port ?? 443);
    const tls = args.tls !== false;
    const conn: Target = { scheme: tls ? "https" : "http", host: h.toLowerCase(), port };
    if (!Number.isInteger(port) || (port !== 80 && port !== 443)) throw new BurpGateError(`port ${port} is not a permitted web port`);
    const d = ctx.scope.decideHost(host);
    if (!d.allowed) throw new BurpGateError(`connection target ${host}: ${d.reason}`);
    const data = gateRawBytes(str(args.data) ?? "", conn, ctx);
    return { args: { ...args, data }, tokens: 1, targets: [`${conn.scheme}://${conn.host}:${conn.port}`] };
  }

  if (tool === "send_batch") {
    const reqs = args.requests;
    if (!Array.isArray(reqs) || reqs.length === 0) throw new BurpGateError("send_batch: requests must be a non-empty list");
    const targets: string[] = [];
    const out: unknown[] = [];
    for (const r of reqs) {
      if (typeof r !== "object" || r === null) throw new BurpGateError("send_batch: each request must be an object");
      const item = r as Record<string, unknown>;
      if (str(item.request) !== undefined || str(item.url) === undefined) throw new BurpGateError("send_batch: only url-form items are allowed");
      const { target, headers } = gateUrlRequest(str(item.url)!, headersOf(item.headers), ctx);
      targets.push(`${target.scheme}://${target.host}:${target.port}`);
      out.push({ ...item, headers, follow_redirects: false });
    }
    // Pace inside Burp as well: one request at a time, spaced at 1/rps. The bucket is charged per item.
    return {
      args: { ...args, requests: out, mode: "sequential", concurrency: 1, delay_ms: Math.ceil(1000 / ctx.rps) },
      tokens: reqs.length,
      targets,
    };
  }

  throw new BurpGateError(`${tool} is not a class B tool`);
}

/** Gate one burp-mcp call. Returns the rewritten arguments or a refusal reason. */
export function gateBurp(mcpName: string, args: Record<string, unknown>, ctx: BurpGateCtx): Gate {
  const tool = burpToolName(mcpName);
  if (tool === null) return { allow: false, reason: `${mcpName} is not a burp tool` };
  if (CLASS_A.has(tool)) return { allow: true, args, tokens: 0, targets: [] };
  if (CLASS_B.has(tool)) {
    try {
      const g = gateSend(tool, { ...args }, ctx);
      return { allow: true, args: g.args, tokens: g.tokens, targets: g.targets };
    } catch (e) {
      return { allow: false, reason: `${tool}: ${(e as Error).message}` };
    }
  }
  const why = OFF_REASON[tool] ?? "not on the engagement allowlist (unknown tools are off)";
  return { allow: false, reason: `${tool} is disabled in engagement mode: ${why}` };
}

export const BURP_CLASS_A = [...CLASS_A];
export const BURP_CLASS_B = [...CLASS_B];
