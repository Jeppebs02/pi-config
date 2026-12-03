// OOB oracle for SSRF and XSS. Provider-agnostic: it only sees the OobProvider interface, so the
// callback domain comes from oob_collab in the manifest, never from code.
//
// Flow: a unique canary label is prefixed to the provider's domain, the payload template is filled
// with that callback host, the request is sent, then the provider is polled. Confirmed only when an
// HTTP(S) interaction carries the canary. A DNS-only interaction is needs_manual: a resolver can look
// up a name without the target fetching anything.

import { randomBytes } from "node:crypto";
import { excerpt, requestExcerpt, setParam, targetOf, type Outcome, type OutReq, type OutRes, type ParamLocation, type Send } from "./types.ts";

export interface OobInteraction {
  protocol: string; // "dns", "http", "https", "smtp", ...
  remote: string;
  raw: string; // full interaction text; the canary is searched here
}

export interface OobProvider {
  /** Base domain for callbacks. Stable for the provider instance. */
  callbackDomain(): Promise<string>;
  /** Every interaction seen so far for this provider. */
  poll(): Promise<OobInteraction[]>;
}

export interface OobSpec {
  kind: "ssrf" | "xss";
  request: OutReq;
  location: ParamLocation;
  param: string;
  payload_template: string; // must contain {{CALLBACK}}, which becomes "<canary>.<domain>"
  canary?: string;
  polls?: number;
  pollDelayMs?: number;
}

const PLACEHOLDER = "{{CALLBACK}}";
const LABEL = /^[a-z0-9]{8,24}$/;
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function oobOracle(
  send: Send,
  provider: OobProvider,
  spec: OobSpec,
  sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<Outcome> {
  if (!spec.payload_template.includes(PLACEHOLDER)) throw new Error(`payload_template must contain ${PLACEHOLDER}`);
  const canary = spec.canary ?? randomBytes(8).toString("hex");
  if (!LABEL.test(canary)) throw new Error("canary must be 8-24 lowercase alphanumerics");
  const domain = await provider.callbackDomain();
  const callback = `${canary}.${domain}`;
  const value = spec.payload_template.split(PLACEHOLDER).join(callback);
  const attack = setParam(spec.request, spec.location, spec.param, value);
  const res: OutRes = await send(attack);
  let sends = 1;

  const polls = spec.polls ?? 3;
  const delay = spec.pollDelayMs ?? 5000;
  let dnsOnly: OobInteraction | null = null;
  for (let i = 0; i < polls; i++) {
    await sleep(delay);
    const hits = (await provider.poll()).filter((x) => x.raw.includes(canary));
    const web = hits.find((x) => x.protocol === "http" || x.protocol === "https");
    if (web) {
      return outcome(spec, "confirmed", `HTTP(S) callback received carrying the canary (${web.protocol} from ${web.remote})`, attack, res, canary, web, sends);
    }
    dnsOnly = dnsOnly ?? hits.find((x) => x.protocol === "dns") ?? null;
  }
  if (dnsOnly) {
    return outcome(spec, "needs_manual", "only a DNS lookup arrived; a resolver can do that without the target fetching the URL", attack, res, canary, dnsOnly, sends);
  }
  return outcome(spec, "unverified", `no callback carrying the canary within ${polls} poll(s); the payload may not have fired`, attack, res, canary, null, sends);
}

function outcome(
  spec: OobSpec,
  result: Outcome["result"],
  reason: string,
  attack: OutReq,
  res: OutRes,
  canary: string,
  hit: OobInteraction | null,
  sends: number,
): Outcome {
  return {
    kind: "oob",
    result,
    reason,
    attack,
    control: null,
    target: targetOf(attack, spec.param),
    evidence: {
      request_excerpt: requestExcerpt(attack),
      response_excerpt: excerpt(res.body),
      canary,
      ...(hit ? { oob_interaction_id: `${hit.protocol}:${canary}` } : {}),
    },
    sends,
  };
}
