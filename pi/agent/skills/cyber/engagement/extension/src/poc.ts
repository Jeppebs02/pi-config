// Builds the two replay forms from one captured request: a curl command (canonical PoC) and a raw
// HTTP/1.1 request (Repeater-importable). Secrets never appear in either output. The token from
// identity.token_env, every sensitive header (Authorization, Cookie, ...) and every header the caller
// names as an account credential are replaced by an environment variable reference:
//   $ENGAGEMENT_TOKEN, $ENG_<HEADER NAME>
// The reader exports those variables before running the PoC. Nothing is written to disk as a value.

export interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface PocOptions {
  tokenValue: string | null;
  sensitiveHeaders?: string[];
}

export interface Poc {
  curl: string;
  raw_http: string;
  env_vars: string[]; // the variables the reader must export, names only
}

export const TOKEN_VAR = "ENGAGEMENT_TOKEN";
const SENSITIVE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;

interface Secret {
  value: string;
  varName: string;
}
type Part = { lit: string } | { ph: string };

export function varNameFor(header: string): string {
  return "ENG_" + header.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** Split a string into literal runs and variable references. Longest secret wins at each position. */
function split(s: string, secrets: Secret[]): Part[] {
  const sorted = secrets.filter((x) => x.value.length > 0).sort((a, b) => b.value.length - a.value.length);
  const parts: Part[] = [];
  let buf = "";
  let i = 0;
  while (i < s.length) {
    const hit = sorted.find((sec) => s.startsWith(sec.value, i));
    if (hit) {
      if (buf) parts.push({ lit: buf });
      buf = "";
      parts.push({ ph: `$${hit.varName}` });
      i += hit.value.length;
    } else {
      buf += s[i];
      i += 1;
    }
  }
  if (buf) parts.push({ lit: buf });
  return parts;
}

/** Inside a double-quoted bash string: escape the characters that stay special, keep variable references live. */
function shellQuoted(parts: Part[]): string {
  return parts
    .map((p) => ("ph" in p ? p.ph : p.lit.replace(/[\\"$`]/g, (m) => "\\" + m)))
    .join("");
}

function plain(parts: Part[]): string {
  return parts.map((p) => ("ph" in p ? p.ph : p.lit)).join("");
}

export function buildPoc(req: CapturedRequest, opts: PocOptions): Poc {
  const secrets: Secret[] = [];
  if (opts.tokenValue) secrets.push({ value: opts.tokenValue, varName: TOKEN_VAR });

  const sensitive = new Set((opts.sensitiveHeaders ?? []).map((h) => h.toLowerCase()));
  for (const [k, v] of Object.entries(req.headers)) {
    if (!v) continue;
    if (SENSITIVE.test(k) || sensitive.has(k.toLowerCase())) secrets.push({ value: v, varName: varNameFor(k) });
  }
  const envVars = [...new Set(secrets.map((s) => s.varName))];

  const url = new URL(req.url);
  const pathAndQuery = split(url.pathname + url.search, secrets);
  const headers = Object.entries(req.headers).filter(([k]) => !["host", "content-length"].includes(k.toLowerCase()));
  const body = req.body ?? "";
  const bodyParts = split(body, secrets);

  // curl: the canonical PoC. Variables expand in the reader's shell.
  const curlArgs = [`curl -sS -i -X ${req.method} "${shellQuoted(split(req.url, secrets))}"`];
  for (const [k, v] of headers) {
    curlArgs.push(`  -H "${shellQuoted([{ lit: k }])}: ${shellQuoted(split(v, secrets))}"`);
  }
  if (body) curlArgs.push(`  --data-binary "${shellQuoted(bodyParts)}"`);
  const curl = curlArgs.join(" \\\n");

  // Raw HTTP: a Repeater template. Variable references are written as literal text, so the reader
  // replaces them with the real values before sending. Content-Length comes from the real body.
  const lines = [`${req.method} ${plain(pathAndQuery)} HTTP/1.1`, `Host: ${url.host}`];
  for (const [k, v] of headers) lines.push(`${k}: ${plain(split(v, secrets))}`);
  if (body) lines.push(`Content-Length: ${Buffer.byteLength(body, "utf8")}`);
  const raw_http = lines.join("\r\n") + "\r\n\r\n" + plain(bodyParts);

  return { curl, raw_http, env_vars: envVars };
}
