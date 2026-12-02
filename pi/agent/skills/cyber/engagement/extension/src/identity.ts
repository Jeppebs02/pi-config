// Identity header injection. Every egress path must carry the identifying headers:
//   - scoped_http:   headers object
//   - Burp url-form: headers object on the MCP call (overwrites any caller value)
//   - Burp raw:      inserted into the request head bytes (refused if not possible)
//   - exec tools:    the tool's own flag (see exec-policy.ts)
//
// Token handling: identity.token_env names an env var. The value is read here, put on the wire,
// and never written to a file or log. If the variable is missing, identity fails closed.
//
// ASSUMPTION (confirm against the program's requirement text): when token_env is set, the token
// is appended to the fallback header value as "<fallback value> <token>". Without a fallback
// header the token goes into the User-Agent as " token/<token>".

import type { Identity } from "./manifest.ts";

export class IdentityError extends Error {}

export interface IdentityHeader {
  name: string;
  value: string;
}

/** Build the identity headers. Throws if the token env var is required and missing. */
export function identityHeaders(id: Identity, env: NodeJS.ProcessEnv): IdentityHeader[] {
  let token: string | null = null;
  if (id.token_env) {
    token = env[id.token_env] ?? null;
    if (!token) throw new IdentityError(`env var ${id.token_env} is not set; refusing to send without identity`);
    if (/[\r\n\x00]/.test(token)) throw new IdentityError("token contains control characters; refusing");
  }
  const headers: IdentityHeader[] = [];
  if (id.fallback_header) {
    headers.push({
      name: id.fallback_header.name,
      value: token ? `${id.fallback_header.value} ${token}` : id.fallback_header.value,
    });
  }
  headers.push({
    name: "User-Agent",
    value: !id.fallback_header && token ? `${id.user_agent} token/${token}` : id.user_agent,
  });
  return headers;
}

const OWNED = new Set(["user-agent"]);

/** Add the identity headers to a headers object, overwriting caller values for the same names. */
export function injectHeaders(
  headers: Record<string, string> | undefined,
  id: Identity,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const ours = identityHeaders(id, env);
  const ourNames = new Set(ours.map((h) => h.name.toLowerCase()));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const lk = k.toLowerCase();
    if (ourNames.has(lk) || OWNED.has(lk)) continue; // we own these names
    out[k] = v;
  }
  for (const h of ours) out[h.name] = h.value;
  return out;
}

const REQUEST_LINE = /^[A-Z]+ [^ \r\n]+ HTTP\/\d(?:\.\d)?\r?$/;

/**
 * Insert identity headers into a raw HTTP/1.x request. Refuses anything that is not exactly one
 * request with a recognizable request line, because inserting into pipelined or malformed bytes
 * could change what the server parses.
 */
export function injectIntoRawRequest(raw: Buffer, id: Identity, env: NodeJS.ProcessEnv): Buffer {
  const text = raw.toString("latin1");
  const lineEnd = text.indexOf("\n");
  if (lineEnd < 0) throw new IdentityError("raw request has no request line; refusing");
  const requestLine = text.slice(0, lineEnd);
  if (!REQUEST_LINE.test(requestLine)) throw new IdentityError("raw request line not recognized; refusing");
  const requestLines = text.split("\n").filter((l) => /^[A-Z]+ \S+ HTTP\/\d/.test(l));
  if (requestLines.length !== 1) throw new IdentityError("raw payload holds more than one request; refusing");
  const terminators = [text.indexOf("\r\n\r\n"), text.indexOf("\n\n")].filter((i) => i >= 0);
  const headEnd = terminators.length ? Math.min(...terminators) : text.length; // earliest wins
  const headBlock = text.slice(lineEnd + 1, headEnd);

  const ours = identityHeaders(id, env);
  const ourNames = new Set(ours.map((h) => h.name.toLowerCase()));
  const kept = headBlock
    .split(/\r?\n/)
    .filter((l) => l !== "" && !ourNames.has((l.split(":")[0] ?? "").trim().toLowerCase()) && !OWNED.has((l.split(":")[0] ?? "").trim().toLowerCase()));
  const injected = ours.map((h) => `${h.name}: ${h.value}\r\n`).join("");
  const body = text.slice(headEnd).replace(/^\r?\n\r?\n/, "");
  const rebuilt = requestLine.replace(/\r$/, "") + "\r\n" + kept.map((l) => l + "\r\n").join("") + injected + "\r\n" + body;
  return Buffer.from(rebuilt, "latin1");
}
