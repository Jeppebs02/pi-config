import { test } from "node:test";
import assert from "node:assert/strict";
import { BurpCollaborator, parseGenerate, parsePoll, BurpCollaboratorError } from "../src/oob-burp.ts";

interface Seen {
  method: string;
  url: string;
  key: string | null;
  body: string | undefined;
}

function fakeBurp(generate: unknown, poll: unknown) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit) => {
    const url = String(input);
    const headers = init.headers as Record<string, string>;
    seen.push({ method: init.method ?? "GET", url, key: headers["X-API-Key"] ?? null, body: init.body as string | undefined });
    const body = url.includes("/collaborator/generate") ? generate : poll;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}

test("generate is POST /collaborator/generate with {count}, authenticated with X-API-Key", async () => {
  const { seen, fetchImpl } = fakeBurp({ payloads: [{ domain: "abc123.burpcollaborator.net", id: "pid-1" }] }, []);
  const p = new BurpCollaborator("http://127.0.0.1:8089", "KEY", fetchImpl);
  assert.equal(await p.callbackDomain(), "abc123.burpcollaborator.net");
  assert.equal(seen[0]?.method, "POST");
  assert.equal(seen[0]?.url, "http://127.0.0.1:8089/collaborator/generate");
  assert.deepEqual(JSON.parse(seen[0]?.body ?? "{}"), { count: 1 });
  assert.equal(seen[0]?.key, "KEY");
});

test("poll is GET /collaborator/poll filtered by payload_id, not a POST with a body", async () => {
  const { seen, fetchImpl } = fakeBurp(
    { payloads: [{ domain: "abc123.burpcollaborator.net", id: "pid-1" }] },
    { interactions: [{ type: "HTTP", client_ip: "203.0.113.9", payload_id: "pid-1" }] },
  );
  const p = new BurpCollaborator("http://127.0.0.1:8089", "KEY", fetchImpl);
  const hits = await p.poll();
  const pollCall = seen[seen.length - 1];
  assert.equal(pollCall?.method, "GET");
  assert.ok(pollCall?.url.includes("/collaborator/poll?payload_id=pid-1"), pollCall?.url);
  assert.equal(pollCall?.body, undefined);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.protocol, "http");
  assert.equal(hits[0]?.remote, "203.0.113.9");
  assert.ok(hits[0]?.raw.includes("pid-1"));
});

test("the generated domain is requested once and reused", async () => {
  const { seen, fetchImpl } = fakeBurp({ domain: "abc.burpcollaborator.net", payload_id: "pid-9" }, []);
  const p = new BurpCollaborator("http://127.0.0.1:8089", "KEY", fetchImpl);
  await p.callbackDomain();
  await p.callbackDomain();
  await p.poll();
  assert.equal(seen.filter((s) => s.url.includes("/collaborator/generate")).length, 1);
});

test("parseGenerate accepts payloads[] with id, and top-level domain with payload_id", () => {
  assert.deepEqual(parseGenerate({ payloads: [{ domain: "a.test", id: "x" }] }), { domain: "a.test", payloadId: "x" });
  assert.deepEqual(parseGenerate({ domain: "b.test", payload_id: "y" }), { domain: "b.test", payloadId: "y" });
});

test("parseGenerate refuses a bare domain with no payload id: correlation would be lost", () => {
  assert.throws(() => parseGenerate({ payloads: ["c.test"] }), BurpCollaboratorError);
  assert.throws(() => parseGenerate({}), BurpCollaboratorError);
  assert.throws(() => parseGenerate("not an object"), BurpCollaboratorError);
});

test("parsePoll accepts a bare list or {interactions}, refuses anything else", () => {
  assert.equal(parsePoll([{ type: "DNS" }]).length, 1);
  assert.equal(parsePoll({ interactions: [{ type: "HTTP" }] })[0]?.protocol, "http");
  assert.throws(() => parsePoll({ unexpected: true }), BurpCollaboratorError);
});

test("a non-2xx response from Burp fails the call", async () => {
  const fetchImpl = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
  const p = new BurpCollaborator("http://127.0.0.1:8089", "BAD", fetchImpl);
  await assert.rejects(p.callbackDomain(), /HTTP 401/);
});
