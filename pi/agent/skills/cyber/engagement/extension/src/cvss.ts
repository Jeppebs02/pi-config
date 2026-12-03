// CVSS 3.1 base score from a base vector. Pure. A finding's score must match its vector.

const AV: Record<string, number> = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 };
const AC: Record<string, number> = { L: 0.77, H: 0.44 };
const UI: Record<string, number> = { N: 0.85, R: 0.62 };
const CIA: Record<string, number> = { H: 0.56, L: 0.22, N: 0 };

const VECTOR = /^CVSS:3\.1\/AV:([NALP])\/AC:([LH])\/PR:([NLH])\/UI:([NR])\/S:([UC])\/C:([HLN])\/I:([HLN])\/A:([HLN])$/;

export class CvssError extends Error {}

export function parseCvss(vector: string): Record<"av" | "ac" | "pr" | "ui" | "s" | "c" | "i" | "a", string> {
  const m = VECTOR.exec(vector);
  if (!m) throw new CvssError(`not a CVSS 3.1 base vector: ${vector}`);
  return { av: m[1], ac: m[2], pr: m[3], ui: m[4], s: m[5], c: m[6], i: m[7], a: m[8] };
}

/** CVSS 3.1 Roundup: smallest value with one decimal that is >= x, with float noise removed. */
function roundUp(x: number): number {
  const i = Math.round(x * 100000);
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10;
}

export function baseScore(vector: string): number {
  const v = parseCvss(vector);
  const changed = v.s === "C";
  const pr = v.pr === "N" ? 0.85 : v.pr === "L" ? (changed ? 0.68 : 0.62) : changed ? 0.5 : 0.27;
  const iss = 1 - (1 - CIA[v.c]) * (1 - CIA[v.i]) * (1 - CIA[v.a]);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  const exploitability = 8.22 * AV[v.av] * AC[v.ac] * pr * UI[v.ui];
  if (impact <= 0) return 0;
  return changed ? roundUp(Math.min(1.08 * (impact + exploitability), 10)) : roundUp(Math.min(impact + exploitability, 10));
}
