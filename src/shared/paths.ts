import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

export class WorkdirError extends Error {}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === "") return true;
  return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..";
}

export async function resolveRoots(roots: string[]): Promise<string[]> {
  if (roots.length === 0) throw new Error("ALLOWED_ROOTS must list at least one directory");
  return Promise.all(
    roots.map(async (r) => {
      const real = await realpath(r).catch(() => {
        throw new Error(`ALLOWED_ROOTS entry does not exist: ${r}`);
      });
      if (!(await stat(real)).isDirectory()) throw new Error(`ALLOWED_ROOTS entry is not a directory: ${r}`);
      return real;
    }),
  );
}

/** Resolve a requested working directory, following symlinks, and require it to sit inside an allowed root. */
export async function resolveWorkdir(requested: string | undefined, roots: string[]): Promise<string> {
  const candidate = !requested ? roots[0] : path.isAbsolute(requested) ? requested : path.join(roots[0], requested);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new WorkdirError(`Working directory does not exist: ${requested}`);
  }
  if (!(await stat(real)).isDirectory()) throw new WorkdirError(`Not a directory: ${requested}`);
  if (!roots.some((root) => isWithin(root, real))) {
    throw new WorkdirError(`Working directory is outside the allowed roots: ${requested}`);
  }
  return real;
}

export interface Project {
  name: string;
  path: string;
  git: boolean;
}

export async function listProjects(roots: string[]): Promise<Project[]> {
  const projects: Project[] = [];
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const full = path.join(root, entry.name);
      const git = await stat(path.join(full, ".git")).then(
        () => true,
        () => false,
      );
      projects.push({ name: entry.name, path: full, git });
    }
  }
  return projects.sort((a, b) => a.path.localeCompare(b.path));
}
