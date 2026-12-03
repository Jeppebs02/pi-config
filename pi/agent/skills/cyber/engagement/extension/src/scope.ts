// Scope matching over the rendered scope.txt. Pure: no I/O.
// Default deny. A deny entry that matches always wins over allow.
// Host entries are exact, wildcard entries match subdomains only (never the apex),
// cidr entries match IP literals.

export type Verb = "allow" | "deny";
export type Kind = "host" | "wildcard" | "cidr";
export interface ScopeEntry {
  verb: Verb;
  kind: Kind;
  value: string;
}

export interface Decision {
  allowed: boolean;
  reason: string;
}

const HOSTNAME = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

export class ScopeParseError extends Error {}

/** Parse scope.txt. Any line that is not a comment or a valid entry is an error (fail closed). */
export function parseScopeTxt(text: string): ScopeEntry[] {
  const out: ScopeEntry[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const parts = line.split(/\s+/);
    if (parts.length !== 3) throw new ScopeParseError(`scope.txt line ${i + 1}: expected 3 fields`);
    const [verb, kind, value] = parts;
    if (verb !== "allow" && verb !== "deny") throw new ScopeParseError(`scope.txt line ${i + 1}: bad verb ${verb}`);
    if (kind !== "host" && kind !== "wildcard" && kind !== "cidr")
      throw new ScopeParseError(`scope.txt line ${i + 1}: bad kind ${kind}`);
    if (kind === "cidr") parseCidr(value); // throws on malformed input
    else if (!HOSTNAME.test(value)) throw new ScopeParseError(`scope.txt line ${i + 1}: bad hostname ${value}`);
    out.push({ verb, kind, value });
  });
  return out;
}

/** Normalize a hostname: lowercase, no trailing dot. Returns null if it is not a plain hostname. */
export function normalizeHost(host: string): string | null {
  const h = host.toLowerCase().replace(/\.$/, "");
  return HOSTNAME.test(h) ? h : null;
}

// ---- IP handling (IPv4 and IPv6 as 128-bit BigInt) ----

function parseIp(ip: string): { version: 4 | 6; value: bigint } | null {
  if (ip.includes(":")) {
    const v = ipv6ToBigInt(ip);
    return v === null ? null : { version: 6, value: v };
  }
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let v = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    v = (v << 8n) | BigInt(Number(p));
  }
  return { version: 4, value: v };
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!/^[0-9a-f:.]+$/i.test(ip)) return null;
  let halves = ip.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string): string[] | null => {
    if (s === "") return [];
    const groups: string[] = [];
    for (const g of s.split(":")) {
      if (g.includes(".")) {
        const v4 = parseIp(g);
        if (!v4 || v4.version !== 4) return null;
        groups.push(((v4.value >> 16n) & 0xffffn).toString(16), (v4.value & 0xffffn).toString(16));
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
        groups.push(g);
      }
    }
    return groups;
  };
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  let v = 0n;
  for (const g of all) v = (v << 16n) | BigInt(parseInt(g, 16));
  return v;
}

function parseCidr(cidr: string): { version: 4 | 6; net: bigint; bits: number; width: number } {
  const m = /^(.+)\/(\d{1,3})$/.exec(cidr);
  if (!m) throw new ScopeParseError(`bad cidr ${cidr}`);
  const ip = parseIp(m[1]);
  if (!ip) throw new ScopeParseError(`bad cidr ip ${cidr}`);
  const width = ip.version === 4 ? 32 : 128;
  const bits = Number(m[2]);
  if (bits > width) throw new ScopeParseError(`bad cidr prefix ${cidr}`);
  const shift = BigInt(width - bits);
  return { version: ip.version, net: (ip.value >> shift) << shift, bits, width };
}

function cidrContains(entry: ReturnType<typeof parseCidr>, ip: { version: 4 | 6; value: bigint }): boolean {
  if (entry.version !== ip.version) return false;
  const shift = BigInt(entry.width - entry.bits);
  return (ip.value >> shift) << shift === entry.net;
}

/** True if the whole CIDR `inner` lies inside the CIDR `outer`. Used to vet scanner target ranges. */
export function cidrWithin(inner: string, outer: string): boolean {
  const a = parseCidr(inner);
  const b = parseCidr(outer);
  return a.version === b.version && a.bits >= b.bits && cidrContains(b, { version: a.version, value: a.net });
}

/** Parse an IP literal (no brackets, no port). */
export function parseIpLiteral(s: string): { version: 4 | 6; value: bigint } | null {
  return parseIp(s);
}

export class Scope {
  private readonly entries: ScopeEntry[];

  constructor(entries: ScopeEntry[]) {
    this.entries = entries;
  }

  /** Decide for a bare host (no port, no scheme). Unparseable hosts are denied. */
  decideHost(rawHost: string): Decision {
    const ip = parseIp(rawHost.replace(/^\[|\]$/g, ""));
    if (ip) return this.decideIp(ip);
    const host = normalizeHost(rawHost);
    if (host === null) return { allowed: false, reason: `unparseable host ${JSON.stringify(rawHost)}` };

    for (const e of this.entries) {
      if (e.verb !== "deny") continue;
      if (e.kind !== "cidr" && matchesName(e, host)) return { allowed: false, reason: `denied by ${e.kind} ${e.value}` };
    }
    for (const e of this.entries) {
      if (e.verb !== "allow") continue;
      if (e.kind !== "cidr" && matchesName(e, host)) return { allowed: true, reason: `allowed by ${e.kind} ${e.value}` };
    }
    return { allowed: false, reason: "not in scope (default deny)" };
  }

  private decideIp(ip: { version: 4 | 6; value: bigint }): Decision {
    const hit = (verb: Verb) =>
      this.entries.find((e) => e.verb === verb && e.kind === "cidr" && cidrContains(parseCidr(e.value), ip));
    const d = hit("deny");
    if (d) return { allowed: false, reason: `denied by cidr ${d.value}` };
    const a = hit("allow");
    if (a) return { allowed: true, reason: `allowed by cidr ${a.value}` };
    return { allowed: false, reason: "not in scope (default deny)" };
  }

  /** Whole-range check for scanner targets: a CIDR is allowed only if fully inside one allow CIDR and not touching a deny. */
  decideCidrRange(cidr: string): Decision {
    const r = parseCidr(cidr);
    for (const e of this.entries) {
      if (e.verb === "deny" && e.kind === "cidr" && cidrWithin(cidr, e.value)) return { allowed: false, reason: `overlaps denied ${e.value}` };
      if (e.verb === "deny" && e.kind === "cidr" && cidrWithin(e.value, cidr)) return { allowed: false, reason: `contains denied ${e.value}` };
    }
    for (const e of this.entries) {
      if (e.verb === "allow" && e.kind === "cidr" && r.version === parseCidr(e.value).version && cidrWithin(cidr, e.value))
        return { allowed: true, reason: `inside cidr ${e.value}` };
    }
    return { allowed: false, reason: "range not fully inside an allowed cidr" };
  }
}

function matchesName(e: ScopeEntry, host: string): boolean {
  if (e.kind === "host") return host === e.value;
  if (e.kind === "wildcard") return host.endsWith("." + e.value); // subdomains only, never the apex
  return false;
}

/** True if the IP literal lies inside the CIDR. Used by the DNS guard. */
export function ipInCidr(ip: string, cidr: string): boolean {
  const addr = parseIp(ip.replace(/^\[|\]$/g, ""));
  if (!addr) return false;
  return cidrContains(parseCidr(cidr), addr);
}

/**
 * Poll exemption for an OOB provider. Separate from target scope: it never adds a target. It allows
 * exactly one shape of request: GET to the configured oob_collab host, on the provider's poll path.
 */
export function decideOobPoll(host: string, method: string, path: string, oobHost: string | null, pollPrefix: string): Decision {
  if (oobHost === null || oobHost === "") return { allowed: false, reason: "no oob_collab configured" };
  if (normalizeHost(host) !== normalizeHost(oobHost)) return { allowed: false, reason: `${host} is not the oob_collab host` };
  if (method.toUpperCase() !== "GET") return { allowed: false, reason: "OOB poll must be GET" };
  if (pollPrefix === "" || !path.startsWith(pollPrefix) || path.includes("..")) {
    return { allowed: false, reason: `OOB poll path must start with ${pollPrefix || "(no poll path configured)"}` };
  }
  return { allowed: true, reason: "OOB poll exemption" };
}
