// Connection-target and Host-header parsing shared by the HTTP, Burp and exec gates.
// Anything ambiguous throws TargetError, and callers treat that as a denial.

export class TargetError extends Error {}

export interface Target {
  scheme: "http" | "https";
  host: string; // lowercase, brackets stripped for IPv6
  port: number;
}

const ALLOWED_PORTS = new Set([80, 443]); // the manifest carries no port scope: web ports only

/** Parse an absolute http(s) URL into its connection target. Refuses userinfo and backslashes. */
export function parseUrlTarget(raw: string): Target {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) throw new TargetError(`not an absolute http(s) URL: ${JSON.stringify(raw)}`);
  if (/[\\\s]/.test(raw)) throw new TargetError("URL contains backslash or whitespace");
  const authority = raw.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] ?? "";
  if (authority.includes("@")) throw new TargetError("URL userinfo is not allowed");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new TargetError(`unparseable URL: ${JSON.stringify(raw)}`);
  }
  const scheme = u.protocol === "https:" ? "https" : "http";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new TargetError("URL has no host");
  const port = u.port === "" ? (scheme === "https" ? 443 : 80) : Number(u.port);
  if (!ALLOWED_PORTS.has(port)) throw new TargetError(`port ${port} is not a permitted web port (80/443)`);
  return { scheme, host, port };
}

export interface HostHeader {
  host: string;
  port: number | null; // null when the header has no explicit port
}

/** Parse a Host header value: "host", "host:port", "[v6]" or "[v6]:port". */
export function parseHostHeader(value: string): HostHeader {
  const v = value.trim();
  if (v === "" || /[\s,@/\\]/.test(v)) throw new TargetError(`unparseable Host header ${JSON.stringify(value)}`);
  let host: string;
  let portText: string | null = null;
  if (v.startsWith("[")) {
    const m = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i.exec(v);
    if (!m) throw new TargetError(`unparseable Host header ${JSON.stringify(value)}`);
    host = m[1].toLowerCase();
    portText = m[2] ?? null;
  } else {
    const parts = v.split(":");
    if (parts.length > 2) throw new TargetError(`unparseable Host header ${JSON.stringify(value)}`);
    host = parts[0].toLowerCase();
    portText = parts[1] ?? null;
  }
  if (!/^[a-z0-9.:-]+$/.test(host)) throw new TargetError(`bad Host header host ${JSON.stringify(host)}`);
  let port: number | null = null;
  if (portText !== null) {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TargetError("bad Host header port");
  }
  return { host: host.replace(/\.$/, ""), port };
}

/**
 * The connection target and the Host header must name the same host and port.
 * They are allowed to disagree in principle (host-header attacks, SSRF); the program scope is
 * the reason we refuse that: we cannot verify where the bytes actually go.
 */
export function assertHostMatchesTarget(conn: Target, hh: HostHeader): void {
  const headerPort = hh.port ?? (conn.scheme === "https" ? 443 : 80);
  if (hh.host !== conn.host || headerPort !== conn.port) {
    throw new TargetError(`Host header ${hh.host}:${headerPort} disagrees with connection target ${conn.host}:${conn.port}`);
  }
}
