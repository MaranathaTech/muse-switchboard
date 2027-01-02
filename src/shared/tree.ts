import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
const MAX_FILES = 20_000;

/**
 * A digest of a working tree's state, or undefined when it cannot be taken. In a git repo: HEAD, the
 * status, and the size and mtime of every changed path (so a second edit to an already-dirty file
 * counts). Elsewhere: the size and mtime of every file, up to `maxFiles`.
 */
export async function treeFingerprint(dir: string, opts: { maxFiles?: number } = {}): Promise<string | undefined> {
  try {
    const hash = createHash("sha256");
    const inGit = await run("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { timeout: GIT_TIMEOUT_MS })
      .then((r) => r.stdout.trim() === "true", () => false);
    if (inGit) {
      const head = await run("git", ["-C", dir, "rev-parse", "HEAD"], { timeout: GIT_TIMEOUT_MS }).then((r) => r.stdout.trim(), () => "");
      const top = (await run("git", ["-C", dir, "rev-parse", "--show-toplevel"], { timeout: GIT_TIMEOUT_MS })).stdout.trim();
      const status = (await run("git", ["-C", dir, "status", "--porcelain=v1", "-uall", "-z"], { timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 })).stdout;
      hash.update(`${head}\0${status}\0`);
      const paths = status.split("\0").filter(Boolean).map((e) => e.slice(3));
      if (paths.length > (opts.maxFiles ?? MAX_FILES)) return undefined;
      for (const p of paths) hash.update(`${p}\0${await stamp(path.join(top, p))}\0`);
      return hash.digest("hex");
    }
    let count = 0;
    const walk = async (d: string): Promise<boolean> => {
      for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (++count > (opts.maxFiles ?? MAX_FILES)) return false;
        const p = path.join(d, e.name);
        hash.update(`${p}\0${await stamp(p)}\0`);
        if (e.isDirectory() && !(await walk(p))) return false;
      }
      return true;
    };
    return (await walk(dir)) ? hash.digest("hex") : undefined;
  } catch {
    return undefined;
  }
}

async function stamp(p: string): Promise<string> {
  const s = await lstat(p).catch(() => undefined);
  return s ? `${s.size}:${s.mtimeMs}` : "gone";
}
