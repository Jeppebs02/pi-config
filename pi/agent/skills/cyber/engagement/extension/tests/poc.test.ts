import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPoc, varNameFor } from "../src/poc.ts";

const TOKEN = "TOKTOK123456";
const req = {
  method: "POST",
  url: "https://app.example.com/api/x?q=1",
  headers: {
    "User-Agent": `BugBounty/1.0 token/${TOKEN}`,
    Cookie: "sid=abcdef123456",
    "Content-Type": "application/x-www-form-urlencoded",
    "X-Custom": "plainsecretvalue",
  },
  body: "name=O'Brien \"x\" $HOME",
};

test("no token, cookie or custom credential value appears in either output", () => {
  const poc = buildPoc(req, { tokenValue: TOKEN, sensitiveHeaders: ["X-Custom"] });
  for (const secret of [TOKEN, "sid=abcdef123456", "abcdef123456", "plainsecretvalue"]) {
    assert.ok(!poc.curl.includes(secret), `curl leaks ${secret}`);
    assert.ok(!poc.raw_http.includes(secret), `raw leaks ${secret}`);
  }
});

test("secrets are replaced by environment variable references", () => {
  const poc = buildPoc(req, { tokenValue: TOKEN, sensitiveHeaders: ["X-Custom"] });
  assert.ok(poc.curl.includes("$ENGAGEMENT_TOKEN"));
  assert.ok(poc.curl.includes("-H \"Cookie: $ENG_COOKIE\""));
  assert.ok(poc.curl.includes("-H \"X-Custom: $ENG_X_CUSTOM\""));
  assert.ok(poc.raw_http.includes("Cookie: $ENG_COOKIE"));
  assert.deepEqual([...poc.env_vars].sort(), ["ENGAGEMENT_TOKEN", "ENG_COOKIE", "ENG_X_CUSTOM"]);
});

test("curl escapes quotes, dollar signs and backticks in literal body text", () => {
  const poc = buildPoc(req, { tokenValue: TOKEN, sensitiveHeaders: ["X-Custom"] });
  assert.ok(poc.curl.includes('--data-binary "name=O\'Brien \\"x\\" \\$HOME"'), poc.curl);
});

test("raw request has Host from the URL and Content-Length from the real body", () => {
  const poc = buildPoc(req, { tokenValue: TOKEN, sensitiveHeaders: ["X-Custom"] });
  const lines = poc.raw_http.split("\r\n");
  assert.equal(lines[0], "POST /api/x?q=1 HTTP/1.1");
  assert.equal(lines[1], "Host: app.example.com");
  assert.ok(lines.includes(`Content-Length: ${Buffer.byteLength(req.body, "utf8")}`));
  assert.ok(poc.raw_http.endsWith("\r\n\r\n" + req.body));
});

test("headers are not duplicated and the caller's Host and Content-Length are replaced", () => {
  const poc = buildPoc(
    { ...req, headers: { ...req.headers, Host: "evil.example", "Content-Length": "999" } },
    { tokenValue: TOKEN, sensitiveHeaders: ["X-Custom"] },
  );
  assert.equal(poc.raw_http.split("\r\n").filter((l) => l.startsWith("Host:")).length, 1);
  assert.equal(poc.raw_http.split("\r\n").filter((l) => l.startsWith("Content-Length:")).length, 1);
});

test("no token configured: nothing is replaced for the token", () => {
  const poc = buildPoc({ ...req, headers: { Cookie: "sid=abcdef123456" } }, { tokenValue: null });
  assert.deepEqual(poc.env_vars, ["ENG_COOKIE"]);
  assert.ok(!poc.curl.includes("ENGAGEMENT_TOKEN"));
});

test("variable names are derived from header names", () => {
  assert.equal(varNameFor("X-Api-Key"), "ENG_X_API_KEY");
  assert.equal(varNameFor("Cookie"), "ENG_COOKIE");
});
