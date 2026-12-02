// Interim DNS guard (until the nftables backstop lands). Before any connection, resolve the target host
// and refuse internal addresses: loopback, RFC1918, CGNAT, link-local (incl. the cloud metadata address
// 169.254.169.254), unique-local IPv6, and multicast/reserved. An internal address is accepted only when
// the manifest explicitly allows it with an allow cidr. Resolved addresses are returned for the audit log.
//
// Known limit: this is a check-then-connect guard. A name can change its answer between this lookup and
// the connection (DNS rebinding). The nftables backstop (phase 5) closes that: it constrains the IP.

import { lookup as dnsLookup } from "node:dns/promises";
import { ipInCidr, parseIpLiteral, type Scope } from "./scope.ts";

export class DnsGuardError extends Error {}

export interface ResolvedGuard {
  host: string;
  addresses: string[];
}

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

const INTERNAL_V4 = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
];
const INTERNAL_V6 = ["::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8"];

/** Map ::ffff:a.b.c.d to a.b.c.d so IPv4-mapped IPv6 cannot dodge the v4 list. */
function normalize(addr: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  return m ? m[1] : addr.toLowerCase();
}

/** The internal range an address falls in, or null if it is public. */
export function internalRange(addr: string): string | null {
  const a = normalize(addr);
  const v4 = parseIpLiteral(a);
  if (!v4) return null;
  for (const r of v4.version === 4 ? INTERNAL_V4 : INTERNAL_V6) if (ipInCidr(a, r)) return r;
  return null;
}

/**
 * Resolve host and vet every address. Throws DnsGuardError on any refusal (fail closed):
 * no records, a lookup error, or an internal address not explicitly allowed by the scope.
 */
export async function guardHost(host: string, scope: Scope, lookup?: Lookup): Promise<ResolvedGuard> {
  const h = host.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (parseIpLiteral(h)) {
    addresses = [h];
  } else {
    const look: Lookup = lookup ?? ((name) => dnsLookup(name, { all: true, verbatim: true }));
    let recs: { address: string; family: number }[];
    try {
      recs = await look(h);
    } catch (e) {
      throw new DnsGuardError(`cannot resolve ${h}: ${(e as Error).message}`);
    }
    if (recs.length === 0) throw new DnsGuardError(`${h} resolved to no addresses`);
    addresses = recs.map((r) => r.address);
  }
  for (const a of addresses) {
    const range = internalRange(a);
    if (range === null) continue;
    // An explicit allow cidr for this address is a deliberate choice by the program scope; accept it.
    if (scope.decideHost(normalize(a)).allowed) continue;
    throw new DnsGuardError(`${h} resolves to ${a}, inside internal range ${range}; refused`);
  }
  return { host: h, addresses };
}
