import { test } from "node:test";
import assert from "node:assert/strict";
import { oobOracle, type OobInteraction, type OobProvider } from "../src/oracles/oob.ts";
import type { OutReq, OutRes, Send } from "../src/oracles/types.ts";

const noSleep = async () => undefined;

/** Provider whose interactions are computed from what was sent, so tests can answer the callback. */
function provider(domain: string, answer: (label: string) => OobInteraction[]) {
  const sent: string[] = [];
  const p: OobProvider & { sent: string[] } = {
    sent,
    async callbackDomain() {
      return domain;
    },
    async poll() {
      const label = sent.length ? labelFrom(sent[sent.length - 1] as string, domain) : null;
      return label ? answer(label) : [];
    },
  };
  return p;
}

function labelFrom(value: string, domain: string): string | null {
  const re = new RegExp(`([a-z0-9]{8,24})\\.${domain.replace(/\./g, "\\.")}`);
  return re.exec(value)?.[1] ?? null;
}

const okRes = (req: OutReq): OutRes => ({ status: 200, headers: {}, body: "ok", url: req.url });

function spec(template = "http://{{CALLBACK}}/", kind: "ssrf" | "xss" = "ssrf") {
  return {
    kind,
    request: { method: "GET", url: "https://app.example.com/fetch?url=x", headers: {} },
    location: "query" as const,
    param: "url",
    payload_template: template,
    pollDelayMs: 0,
    polls: 2,
  };
}

test("HTTP callback carrying the canary confirms and records the interaction id", async () => {
  const domain = "collab.example.test";
  const sentValues: string[] = [];
  const p = provider(domain, (label) => [{ protocol: "http", remote: "203.0.113.9", raw: `GET /${label}` }]);
  const send: Send = async (req) => {
    const v = new URL(req.url).searchParams.get("url") ?? "";
    sentValues.push(v);
    p.sent.push(v);
    return okRes(req);
  };
  const out = await oobOracle(send, p, spec(), noSleep);
  assert.equal(out.kind, "oob");
  assert.equal(out.result, "confirmed");
  assert.ok(out.evidence.oob_interaction_id?.startsWith("http:"));
  assert.ok(out.attack);
  assert.equal(out.target?.param, "url");
  assert.match(sentValues[0] as string, new RegExp(`^http://[a-z0-9]{16}\\.${domain.replace(/\./g, "\\.")}/$`));
});

test("no callback: unverified", async () => {
  const p = provider("collab.example.test", () => []);
  const send: Send = async (req) => {
    p.sent.push(new URL(req.url).searchParams.get("url") ?? "");
    return okRes(req);
  };
  const out = await oobOracle(send, p, spec(), noSleep);
  assert.equal(out.result, "unverified");
});

test("DNS-only callback: needs_manual, not confirmed", async () => {
  const p = provider("collab.example.test", (label) => [{ protocol: "dns", remote: "198.51.100.1", raw: `${label} A` }]);
  const send: Send = async (req) => {
    p.sent.push(new URL(req.url).searchParams.get("url") ?? "");
    return okRes(req);
  };
  const out = await oobOracle(send, p, spec(), noSleep);
  assert.equal(out.result, "needs_manual");
});

test("an interaction without this run's canary does not count", async () => {
  const p = provider("collab.example.test", () => [{ protocol: "http", remote: "203.0.113.9", raw: "GET /someoneelse" }]);
  const send: Send = async (req) => {
    p.sent.push(new URL(req.url).searchParams.get("url") ?? "");
    return okRes(req);
  };
  const out = await oobOracle(send, p, spec(), noSleep);
  assert.equal(out.result, "unverified");
});

test("the callback domain comes from the provider: nothing is hardcoded", async () => {
  const p = provider("other-provider.test", (label) => [{ protocol: "https", remote: "203.0.113.9", raw: label }]);
  const send: Send = async (req) => {
    p.sent.push(new URL(req.url).searchParams.get("url") ?? "");
    return okRes(req);
  };
  const out = await oobOracle(send, p, spec("https://{{CALLBACK}}/x", "xss"), noSleep);
  assert.equal(out.result, "confirmed");
  assert.ok(p.sent[0]?.includes("other-provider.test"));
  assert.ok(!p.sent[0]?.includes("oob.jeppebs.xyz"));
});

test("a payload template without the placeholder is refused", async () => {
  const p = provider("collab.example.test", () => []);
  const send: Send = async (req) => okRes(req);
  await assert.rejects(oobOracle(send, p, spec("http://fixed.example/"), noSleep), /CALLBACK/);
});
