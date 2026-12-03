// Burp Collaborator as the OOB provider. Calls the same local REST API that burp-mcp uses for its
// collaborator_generate and collaborator_poll tools (burp_mcp/tools/collaborator.py):
//   POST /collaborator/generate  body {count}            -> generated payload(s)
//   GET  /collaborator/poll      query payload_id=<id>  -> interactions correlated to that payload
// Verified against the burp-mcp source. Local tooling, not target egress, so it does not go through scopedHttp.
//
// NOT YET VERIFIED LIVE: the response bodies. The source does not define them (it returns Burp's JSON as is).
// parseGenerate and parsePoll accept the shapes we expect and throw on anything else, so a mismatch fails
// loudly on the first live run. Confirm against a running Burp before trusting an oracle verdict.

import type { OobInteraction, OobProvider } from "./oracles/oob.ts";

export class BurpCollaboratorError extends Error {}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Pull the callback domain and the payload id out of a generate response. */
export function parseGenerate(r: unknown): { domain: string; payloadId: string } {
  if (!isObj(r)) throw new BurpCollaboratorError("collaborator/generate: response is not an object");
  const first = Array.isArray(r.payloads) ? r.payloads[0] : undefined;
  const candidate: unknown = first ?? r;
  if (typeof candidate === "string") {
    throw new BurpCollaboratorError("collaborator/generate: payload id missing; the response shape needs live verification");
  }
  if (!isObj(candidate)) throw new BurpCollaboratorError("collaborator/generate: no payload object in response");
  const domain = [candidate.domain, candidate.payload, candidate.host].find((x) => typeof x === "string" && x !== "");
  const payloadId = [candidate.payload_id, candidate.id].find((x) => typeof x === "string" && x !== "");
  if (typeof domain !== "string" || typeof payloadId !== "string") {
    throw new BurpCollaboratorError("collaborator/generate: expected a domain and a payload id; the response shape needs live verification");
  }
  return { domain, payloadId };
}

/** Map a poll response to interactions. The canary is searched in the JSON text of each item. */
export function parsePoll(r: unknown): OobInteraction[] {
  const list = Array.isArray(r) ? r : isObj(r) && Array.isArray(r.interactions) ? r.interactions : null;
  if (list === null) throw new BurpCollaboratorError("collaborator/poll: no interaction list in response");
  return list.map((x) => {
    const o = isObj(x) ? x : {};
    return {
      protocol: String(o.type ?? o.protocol ?? "unknown").toLowerCase(),
      remote: String(o.client_ip ?? o.remote ?? o.client ?? ""),
      raw: JSON.stringify(x),
    };
  });
}

export class BurpCollaborator implements OobProvider {
  base: string;
  key: string;
  fetchImpl: typeof fetch;
  payloadId: string | null;
  domain: string | null;

  constructor(base: string, key: string, fetchImpl: typeof fetch = fetch) {
    this.base = base;
    this.key = key;
    this.fetchImpl = fetchImpl;
    this.payloadId = null;
    this.domain = null;
  }

  async request(method: "GET" | "POST", path: string, opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<unknown> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const res = await this.fetchImpl(url.toString(), {
      method,
      headers: { "X-API-Key": this.key, "Content-Type": "application/json" },
      body: method === "POST" ? JSON.stringify(opts.body ?? {}) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) throw new BurpCollaboratorError(`${method} ${path} returned HTTP ${res.status}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new BurpCollaboratorError(`${method} ${path} did not return JSON`);
    }
  }

  async callbackDomain(): Promise<string> {
    if (this.domain && this.payloadId) return this.domain;
    const g = parseGenerate(await this.request("POST", "/collaborator/generate", { body: { count: 1 } }));
    this.domain = g.domain;
    this.payloadId = g.payloadId;
    return g.domain;
  }

  async poll(): Promise<OobInteraction[]> {
    await this.callbackDomain();
    const r = await this.request("GET", "/collaborator/poll", { query: { payload_id: this.payloadId as string } });
    return parsePoll(r);
  }
}
