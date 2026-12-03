// Shared types for the validation oracles. An oracle is a deterministic check: it returns a verdict
// from observed responses and never from model text. Every request goes through the injected `send`,
// which the extension wires to scopedHttp (scope, DNS guard, rate limit and identity all apply).

export interface OutReq {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface OutRes {
  status: number;
  headers: Record<string, string>;
  body: string;
  url: string;
}

export type Send = (req: OutReq) => Promise<OutRes>;

export type OracleResult = "confirmed" | "unverified" | "needs_manual";
export type ParamLocation = "query" | "form";

export interface OutcomeTarget {
  host: string;
  method: string;
  endpoint: string;
  param: string;
}

export interface Outcome {
  kind: "sqli" | "oob" | "idor";
  result: OracleResult;
  reason: string;
  attack: OutReq | null; // the request that carries the proof; becomes the PoC
  control: OutReq | null; // the negative or positive control that the verdict depends on
  target: OutcomeTarget | null;
  evidence: { request_excerpt: string; response_excerpt: string; canary?: string; oob_interaction_id?: string };
  sends: number;
}

export const EXCERPT = 1500;

export function excerpt(s: string): string {
  return s.length > EXCERPT ? s.slice(0, EXCERPT) + "\n[truncated]" : s;
}

/** Request line for the evidence record. Headers are left out: they can carry credentials. */
export function requestExcerpt(req: OutReq | null): string {
  if (!req) return "";
  return `${req.method} ${req.url}` + (req.body ? `\n\n${excerpt(req.body)}` : "");
}

/** Copy of a request with one parameter replaced. Throws on an unsupported location. */
export function setParam(req: OutReq, loc: ParamLocation, name: string, value: string): OutReq {
  if (loc === "query") {
    const u = new URL(req.url);
    u.searchParams.set(name, value);
    return { ...req, url: u.toString(), headers: { ...req.headers } };
  }
  if (loc === "form") {
    const params = new URLSearchParams(req.body ?? "");
    params.set(name, value);
    const headers = { ...req.headers };
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    return { ...req, body: params.toString(), headers };
  }
  throw new Error(`unsupported parameter location: ${String(loc)}`);
}

/** Target fields for the finding, taken from the request that carries the proof. */
export function targetOf(req: OutReq | null, param: string): OutcomeTarget | null {
  if (!req) return null;
  const u = new URL(req.url);
  return { host: u.hostname.toLowerCase(), method: req.method.toUpperCase(), endpoint: u.pathname || "/", param };
}
