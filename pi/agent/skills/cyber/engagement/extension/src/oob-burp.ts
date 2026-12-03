// Burp Collaborator as the OOB provider (oob_collab for Pluto). Talks to the local burp-mcp REST API the
// same way burp-sync.ts does. This is local tooling, not target egress, so it does not go through
// scopedHttp.
//
// UNVERIFIED: the /collaborator/generate and /collaborator/poll paths and their response shapes are
// assumptions. Check them against a running Burp before a live run (same rule as burp-sync.ts). The
// adapter accepts either a `payload` or a `domain` field so a small shape difference fails loudly
// instead of silently.

import type { OobInteraction, OobProvider } from "./oracles/oob.ts";

export class BurpCollaboratorError extends Error {}

export class BurpCollaborator implements OobProvider {
  base: string;
  key: string;
  fetchImpl: typeof fetch;
  domain: string | null;

  constructor(base: string, key: string, fetchImpl: typeof fetch = fetch) {
    this.base = base;
    this.key = key;
    this.fetchImpl = fetchImpl;
    this.domain = null;
  }

  async call(path: string, body: unknown): Promise<unknown> {
    const res = await this.fetchImpl(this.base + path, {
      method: "POST",
      headers: { "X-API-Key": this.key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) throw new BurpCollaboratorError(`${path} returned HTTP ${res.status}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new BurpCollaboratorError(`${path} did not return JSON`);
    }
  }

  async callbackDomain(): Promise<string> {
    if (this.domain) return this.domain;
    const r = (await this.call("/collaborator/generate", {})) as Record<string, unknown>;
    const d = typeof r.payload === "string" ? r.payload : typeof r.domain === "string" ? r.domain : null;
    if (!d) throw new BurpCollaboratorError("collaborator/generate returned no payload or domain");
    this.domain = d;
    return d;
  }

  async poll(): Promise<OobInteraction[]> {
    const domain = await this.callbackDomain();
    const r = (await this.call("/collaborator/poll", { payload: domain })) as unknown;
    const list = Array.isArray(r) ? r : Array.isArray((r as { interactions?: unknown }).interactions) ? (r as { interactions: unknown[] }).interactions : null;
    if (!list) throw new BurpCollaboratorError("collaborator/poll returned no interaction list");
    return list.map((x) => {
      const o = x as Record<string, unknown>;
      return {
        protocol: String(o.type ?? o.protocol ?? "unknown").toLowerCase(),
        remote: String(o.client_ip ?? o.remote ?? ""),
        raw: JSON.stringify(x),
      };
    });
  }
}
