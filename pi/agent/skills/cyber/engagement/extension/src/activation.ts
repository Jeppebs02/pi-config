// Activation: find the nearest engagement.yaml, then load its rendered artifacts.
//   inert   - no engagement.yaml found: the cyber layer does nothing
//   active  - engagement found and its artifacts match the manifest
//   blocked - something is present but unusable: every tool is refused (fail closed)
//
// Search: from cwd upward, stopping at $HOME (inclusive). If cwd is outside $HOME, only cwd is searched.

import { promises as fs } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import { loadArtifacts, type Artifacts } from "./manifest.ts";

export type Activation =
  | { state: "inert" }
  | { state: "active"; name: string; manifestPath: string; artifacts: Artifacts }
  | { state: "blocked"; manifestPath: string | null; reason: string };

function within(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

/** Directories to search, nearest first. */
export function searchPath(cwd: string, home: string): string[] {
  const start = resolve(cwd);
  const h = resolve(home);
  if (!within(start, h)) return [start];
  const dirs: string[] = [];
  let d = start;
  for (;;) {
    dirs.push(d);
    if (d === h) break;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return dirs;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** The nearest engagement.yaml from cwd (bounded by HOME), or null. */
export async function findManifest(cwd: string, home: string): Promise<string | null> {
  for (const d of searchPath(cwd, home)) {
    const candidate = join(d, "engagement.yaml");
    if (await exists(candidate)) return candidate;
  }
  return null;
}

export async function activate(cwd: string, home: string, repoRoot: string): Promise<Activation> {
  const manifestPath = await findManifest(cwd, home);
  if (manifestPath === null) return { state: "inert" };

  const real = await fs.realpath(manifestPath).catch(() => null);
  if (real === null) return { state: "blocked", manifestPath, reason: "engagement.yaml found but cannot be resolved" };
  if (within(real, await fs.realpath(repoRoot))) {
    return { state: "blocked", manifestPath, reason: "engagement.yaml is inside the pi-config repo; refusing to activate" };
  }

  const dir = dirname(real);
  try {
    const artifacts = await loadArtifacts(dir);
    const name = artifacts.policy.program;
    return { state: "active", name, manifestPath: real, artifacts };
  } catch (e) {
    return { state: "blocked", manifestPath: real, reason: (e as Error).message };
  }
}
