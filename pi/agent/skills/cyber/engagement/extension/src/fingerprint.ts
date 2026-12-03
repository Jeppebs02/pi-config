// Dedup fingerprint for findings: hash(vuln_class, host, normalized endpoint, method, param).
// The payload and the full URL are never inputs, so two payloads against the same parameter collide on purpose.

import { createHash } from "node:crypto";
import { normalizeHost } from "./scope.ts";

const NUMERIC = /^\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Path only: query and fragment dropped, numeric and UUID segments collapsed to {id}, trailing slash removed. */
export function normalizeEndpoint(path: string): string {
  const bare = (path.split(/[?#]/)[0] ?? "").trim();
  const withSlash = bare.startsWith("/") ? bare : `/${bare}`;
  const segs = withSlash.split("/").map((s) => (NUMERIC.test(s) || UUID.test(s) ? "{id}" : s));
  const joined = segs.join("/").replace(/\/+$/, "");
  return joined === "" ? "/" : joined;
}

export interface FingerprintInput {
  vuln_class: string;
  host: string;
  endpoint: string;
  method: string;
  param: string;
}

export function fingerprint(i: FingerprintInput): string {
  const host = normalizeHost(i.host);
  if (host === null) throw new Error(`fingerprint: not a plain hostname: ${i.host}`);
  // JSON array, not a delimiter join, so no field value can shift into another field.
  const tuple = [i.vuln_class.trim().toLowerCase(), host, normalizeEndpoint(i.endpoint), i.method.toUpperCase(), i.param];
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}
