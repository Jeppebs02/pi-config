import { test } from "node:test";
import assert from "node:assert/strict";
import { planExec, PolicyError, specFor } from "../src/exec-policy.ts";
import { parseScopeTxt, Scope } from "../src/scope.ts";

const scope = new Scope(parseScopeTxt("allow host app.example.com\nallow wildcard api.example.com\nallow cidr 10.0.0.0/24\n"));
const identity = [
  { name: "User-Agent", value: "BugBounty/1.0 token/T" },
  { name: "X-BugBounty", value: "researcher T" },
];
const base = { engagementDir: "/eng", rps: 10, interactive: true, scope, identity };
const ctx = (o: Partial<typeof base> = {}) => ({ ...base, ...o });

const refuses = (tool: string, args: string[], c = ctx()) =>
  assert.throws(() => planExec(tool, args, c), PolicyError);

test("unknown tools are refused, including inherited names", () => {
  refuses("bash", ["-c", "id"]);
  refuses("sh", ["-c", "id"]);
  refuses("constructor", []);
  refuses("__proto__", []);
  assert.equal(specFor("constructor"), undefined);
});

test("curl: one URL, identity injected, rate-free single request, globbing off", () => {
  const p = planExec("curl", ["-s", "https://app.example.com/a"], ctx());
  assert.equal(p.bin, "curl");
  assert.ok(p.argv.includes("-g"));
  assert.ok(p.argv.join(" ").includes("-H User-Agent: BugBounty/1.0 token/T".replace("-H User-Agent", "User-Agent")) || p.argv.includes("User-Agent: BugBounty/1.0 token/T"));
  assert.ok(p.argv.includes("X-BugBounty: researcher T"));
  assert.equal(p.argv[p.argv.length - 1], "https://app.example.com/a");
  assert.equal(p.scanner, false);
});

test("curl: multiple URLs, globbing, reserved headers, @file bodies, redirects are refused", () => {
  refuses("curl", ["https://app.example.com/a", "https://app.example.com/b"]);
  refuses("curl", ["https://app.example.com/{a,b}"]);
  refuses("curl", ["https://app.example.com/[1-100]"]);
  refuses("curl", ["-H", "User-Agent: evil", "https://app.example.com/"]);
  refuses("curl", ["-H", "x-bugbounty: spoof", "https://app.example.com/"]);
  refuses("curl", ["-d", "@/etc/passwd", "https://app.example.com/"]);
  refuses("curl", ["-L", "https://app.example.com/"]);
  refuses("curl", ["--resolve", "app.example.com:443:10.0.0.1", "https://app.example.com/"]);
  refuses("curl", ["-x", "http://proxy:8080", "https://app.example.com/"]);
});

test("curl: Host header must match the URL host", () => {
  refuses("curl", ["-H", "Host: other.example.com", "https://app.example.com/"]);
  const p = planExec("curl", ["-H", "Host: app.example.com", "https://app.example.com/"], ctx());
  assert.ok(p.argv.includes("Host: app.example.com"));
});

test("curl: out-of-scope host refused; output path must stay in the engagement folder", () => {
  refuses("curl", ["https://evil.example.org/"]);
  refuses("curl", ["-o", "../../escape.txt", "https://app.example.com/"]);
  planExec("curl", ["-o", "out/body.txt", "https://app.example.com/"], ctx());
});

test("unknown flags and missing values are refused (allowlist, not denylist)", () => {
  refuses("curl", ["--config", "x", "https://app.example.com/"]);
  refuses("curl", ["-K", "x", "https://app.example.com/"]);
  refuses("curl", ["-X"]);
  refuses("curl", ["-s=1", "https://app.example.com/"]);
});

test("ffuf: rate flag injected at rate_limit_rps, user -rate is reserved", () => {
  const p = planExec("ffuf", ["-u", "https://app.example.com/FUZZ", "-w", "words.txt"], ctx({ rps: 7 }));
  const i = p.argv.indexOf("-rate");
  assert.equal(p.argv[i + 1], "7");
  assert.equal(p.scanner, true);
  refuses("ffuf", ["-u", "https://app.example.com/FUZZ", "-rate", "500"]);
});

test("ffuf: fractional rates below 1 req/s are refused, not rounded up", () => {
  refuses("ffuf", ["-u", "https://app.example.com/FUZZ"], ctx({ rps: 0.5 }));
});

test("ffuf: fuzzing the host or the Host header is refused; scope still applies", () => {
  refuses("ffuf", ["-u", "https://FUZZ.example.com/"]);
  refuses("ffuf", ["-u", "https://app.example.com/", "-H", "Host: FUZZ.example.com"]);
  refuses("ffuf", ["-u", "https://evil.example.org/FUZZ"]);
});

test("scanner tools are gated on scope and rate, not on who is at the keyboard", () => {
  // The scanner claim and native rate flags do the rate work; scope checks still apply to every target.
  const p = planExec("ffuf", ["-u", "https://app.example.com/FUZZ"], ctx());
  assert.equal(p.scanner, true);
  refuses("ffuf", ["-u", "https://evil.example.org/FUZZ"]);
  refuses("nmap", ["192.0.2.9"]);
});

test("sqlmap: escape hatches are refused as unknown flags", () => {
  for (const f of ["--os-shell", "--os-pwn", "--os-cmd", "--sql-shell", "--eval", "--crawl", "--forms", "--file-read", "--file-write", "--tor"]) {
    refuses("sqlmap", ["-u", "https://app.example.com/?id=1", f]);
  }
});

test("sqlmap: delay and single thread derived from the rate, user delay is reserved", () => {
  const p = planExec("sqlmap", ["-u", "https://app.example.com/?id=1"], ctx({ rps: 4 }));
  assert.equal(p.argv[p.argv.indexOf("--delay") + 1], "0.250");
  assert.equal(p.argv[p.argv.indexOf("--threads") + 1], "1");
  assert.ok(p.argv.includes("--batch"));
  assert.ok(p.argv.includes("--user-agent=BugBounty/1.0 token/T"));
  refuses("sqlmap", ["-u", "https://app.example.com/?id=1", "--delay", "0"]);
});

test("feroxbuster is refused: it follows redirects and has no flag to disable them", () => {
  refuses("feroxbuster", ["-u", "https://app.example.com/", "-w", "w.txt"]);
  refuses("feroxbuster", ["-u", "https://app.example.com/", "-r"]);
});

test("ffuf: redirect-based recursion and -r are refused (they can leave the host)", () => {
  refuses("ffuf", ["-u", "https://app.example.com/FUZZ", "-recursion"]);
  refuses("ffuf", ["-u", "https://app.example.com/FUZZ", "-recursion-depth", "2"]);
  refuses("ffuf", ["-u", "https://app.example.com/FUZZ", "-r"]);
});

test("sqlmap: redirects are forced off with --ignore-redirects, and the caller cannot pass it", () => {
  const p = planExec("sqlmap", ["-u", "https://app.example.com/?id=1"], ctx());
  assert.ok(p.argv.includes("--ignore-redirects"));
  refuses("sqlmap", ["-u", "https://app.example.com/?id=1", "--ignore-redirects"]);
});

test("nmap: discovery only; scripts, version detection and OS detection are refused", () => {
  for (const f of ["--script", "-sC", "-sV", "-A", "-O", "--script=vuln", "-iL"]) refuses("nmap", [f, "10.0.0.5"]);
});

test("nmap: rate injected; ranges, wildcards and out-of-scope targets refused", () => {
  const p = planExec("nmap", ["-p", "443", "10.0.0.5"], ctx({ rps: 3 }));
  assert.equal(p.argv[p.argv.indexOf("--max-rate") + 1], "3");
  refuses("nmap", ["10.0.0.1-50"]);
  refuses("nmap", ["10.0.0.*"]);
  refuses("nmap", ["192.0.2.9"]);
  refuses("nmap", ["10.0.0.0/16"], ctx());
});

test("nmap: a hostname with dashes is an ordinary host, not a range", () => {
  const s = new Scope(parseScopeTxt("allow host web-1.example.com\n"));
  planExec("nmap", ["web-1.example.com"], ctx({ scope: s }));
});

test("nmap: a cidr fully inside an allowed range is accepted", () => {
  planExec("nmap", ["10.0.0.0/25"], ctx());
});

test("'--' end-of-options and NUL bytes are refused", () => {
  refuses("curl", ["--", "https://app.example.com/"]);
  refuses("curl", ["https://app.example.com/\0x"]);
});
