// Append-only JSONL audit log. Fail closed: if a record cannot be written and fsynced,
// the caller must not send. Secrets are redacted before anything touches disk.

import { promises as fs } from "node:fs";

export interface AuditRecord {
  ts: string;
  event: string; // e.g. "intent", "result", "refuse", "exec", "burp", "limiter"
  tool: string;
  decision?: "allow" | "deny";
  reason?: string;
  targets?: string[];
  status?: number;
  manifest_sha256: string;
  request?: Record<string, unknown>; // replayable: method, url, headers (redacted), body
  detail?: Record<string, unknown>;
}

const SENSITIVE_KEY = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;

/** Redact known secret values inside a string. */
export function redactString(s: string, secrets: string[]): string {
  let out = s;
  for (const sec of secrets) if (sec) out = out.split(sec).join("<redacted>");
  return out;
}

/** Deep-redact: sensitive header names lose their values; secret substrings are replaced everywhere. */
export function redact(v: unknown, secrets: string[]): unknown {
  if (typeof v === "string") return redactString(v, secrets);
  if (Array.isArray(v)) return v.map((x) => redact(x, secrets));
  if (typeof v === "object" && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? "<redacted>" : redact(val, secrets);
    }
    return out;
  }
  return v;
}

export class Audit {
  private readonly file: string;
  private readonly secrets: string[];
  private readonly manifestSha: string;

  constructor(file: string, secrets: string[], manifestSha256: string) {
    this.file = file;
    this.secrets = secrets.filter((s) => s.length >= 4);
    this.manifestSha = manifestSha256;
  }

  /** Write one record and fsync it. Throws on failure: the caller treats that as a refusal. */
  async write(rec: Omit<AuditRecord, "ts" | "manifest_sha256">): Promise<void> {
    const full: AuditRecord = {
      ts: new Date().toISOString(),
      manifest_sha256: this.manifestSha,
      ...(redact(rec, this.secrets) as Omit<AuditRecord, "ts" | "manifest_sha256">),
    };
    const line = JSON.stringify(full) + "\n";
    const fh = await fs.open(this.file, "a", 0o600);
    try {
      await fh.writeFile(line);
      await fh.datasync();
    } finally {
      await fh.close();
    }
  }
}
