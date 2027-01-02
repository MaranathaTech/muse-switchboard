import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { listProjects } from "../shared/paths.js";
import { scrub } from "../shared/redact.js";

export const MEMORY_SOURCES = ["claude", "codex", "gemini", "qwen", "copilot", "mtcode", "projects"] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

export interface Memory {
  id: string;
  source: MemorySource;
  title: string;
  description?: string;
  project?: string;
  path: string;
  bytes: number;
  modifiedAt: string;
  snippet?: string;
}

/**
 * What identifies a listed file. dev and ino alone are not enough: Linux gives a deleted file's inode to
 * the next new file. ctime is set by the kernel and cannot be put back the way mtime can.
 */
export type Pin = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

interface Found {
  memory: Memory;
  /** The resolved path to open, and the file the scan saw there: a read never lands anywhere else. */
  file: string;
  pin: Pin;
}

const MAX_FILE_BYTES = 1_000_000;
const MAX_READ_CHARS = 100_000;
const PROJECT_FILES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md", "QWEN.md", ".github/copilot-instructions.md"];
/** Home dirs a dotfile symlink may never lead into: keys and credentials. */
const NEVER_FOLLOW_INTO = [".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".netrc", ".git-credentials", ".config/gh", ".config/gcloud", ".config/muse-switchboard", ".local/share/mtcode/keys"];

/** Read a listed file only if it is still the same, unchanged regular file, never through a symlink, FIFO or device. */
export async function readPinned(file: string, pin: Pin): Promise<string> {
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat({ bigint: true });
    const same = st.dev === pin.dev && st.ino === pin.ino && st.size === pin.size && st.mtimeNs === pin.mtimeNs && st.ctimeNs === pin.ctimeNs;
    if (!st.isFile() || !same) throw new Error(`memory file ${file} changed since it was listed`);
    if (st.size > MAX_FILE_BYTES) throw new Error(`memory file ${file} grew past ${MAX_FILE_BYTES} bytes`);
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

export interface MemoryIndexOptions {
  home: string;
  roots: string[];
  sources: "all" | string[];
  /** Secrets the switchboard knows verbatim (its token, fleet tokens): scrubbed from every field. */
  knownSecrets?: () => Promise<string[]>;
}

/** Read-only view of what the user's other AI tools remember. Files are re-scanned on every call. */
export class MemoryIndex {
  constructor(private readonly opts: MemoryIndexOptions) {}

  enabled(source: MemorySource): boolean {
    return this.opts.sources === "all" || this.opts.sources.includes(source);
  }

  async list(q: { source?: MemorySource; query?: string; limit?: number; offset?: number }): Promise<{ memories: Memory[]; total: number }> {
    const terms = (q.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const known = await this.known();
    let found = await this.scan(q.source, known);
    if (terms.length) {
      const hits: Found[] = [];
      for (const f of found) {
        // Match against the redacted text only: matching raw text would let a query guess a secret.
        const text = scrub(await readPinned(f.file, f.pin).catch(() => ""), known);
        const hay = `${f.memory.title}\n${f.memory.description ?? ""}\n${text}`.toLowerCase();
        if (terms.every((t) => hay.includes(t))) hits.push({ ...f, memory: { ...f.memory, snippet: snippet(text, terms[0], known) } });
      }
      found = hits;
    }
    found.sort((a, b) => b.memory.modifiedAt.localeCompare(a.memory.modifiedAt) || a.memory.id.localeCompare(b.memory.id));
    const offset = q.offset ?? 0;
    return { memories: found.slice(offset, offset + (q.limit ?? 50)).map((f) => f.memory), total: found.length };
  }

  async read(id: string): Promise<Memory & { content: string; truncated: boolean }> {
    const source = id.split(":", 1)[0] as MemorySource;
    const known = await this.known();
    const hit = MEMORY_SOURCES.includes(source) ? (await this.scan(source, known)).find((f) => f.memory.id === id) : undefined;
    if (!hit) throw new Error(`Memory ${id} not found (see list_memories)`);
    const text = scrub(await readPinned(hit.file, hit.pin), known);
    return { ...hit.memory, content: text.slice(0, MAX_READ_CHARS), truncated: text.length > MAX_READ_CHARS };
  }

  private async known(): Promise<string[]> {
    return this.opts.knownSecrets ? await this.opts.knownSecrets().catch(() => []) : [];
  }

  private async scan(only: MemorySource | undefined, known: string[]): Promise<Found[]> {
    const { home } = this.opts;
    const out: Found[] = [];
    const want = (s: MemorySource) => this.enabled(s) && (!only || only === s);
    const add = async (source: MemorySource, base: string, rel: string, project?: string) => {
      const f = await memoryFile(source, base, rel, home, known, project);
      if (f && !out.some((o) => o.memory.id === f.memory.id)) out.push(f);
    };
    if (want("claude")) {
      const base = path.join(home, ".claude");
      await add("claude", base, "CLAUDE.md");
      for (const project of await dirs(path.join(base, "projects"))) {
        for (const name of await mdFiles(path.join(base, "projects", project, "memory"))) {
          await add("claude", base, `projects/${project}/memory/${name}`, project);
        }
      }
    }
    if (want("codex")) await add("codex", path.join(home, ".codex"), "AGENTS.md");
    if (want("gemini")) await add("gemini", path.join(home, ".gemini"), "GEMINI.md");
    if (want("qwen")) await add("qwen", path.join(home, ".qwen"), "QWEN.md");
    if (want("copilot")) await add("copilot", path.join(home, ".copilot"), "copilot-instructions.md");
    if (want("mtcode")) {
      const base = path.join(home, ".local/share/mtcode/memory");
      for (const project of await dirs(base)) {
        for (const name of await mdFiles(path.join(base, project))) await add("mtcode", base, `${project}/${name}`, project);
      }
    }
    if (want("projects")) {
      for (const root of this.opts.roots) {
        const projects = await listProjects([root]).catch(() => []);
        for (const p of projects) {
          for (const name of PROJECT_FILES) await add("projects", root, `${p.name}/${name}`, p.name);
        }
      }
    }
    return out;
  }
}

/**
 * A regular file. In projects a symlink is never followed, so a repo cannot point a memory at a key file.
 * In the home sources (~/.claude and the like) dotfile managers such as stow symlink these files, so a
 * symlink is followed to a regular file the user owns, outside the credential dirs.
 */
async function memoryFile(source: MemorySource, base: string, rel: string, home: string, known: string[], project?: string): Promise<Found | null> {
  const file = path.join(base, rel);
  const link = await lstat(file).catch(() => null);
  if (!link) return null;
  const owner = source === "projects" && project ? path.join(base, project) : base;
  const [realFile, realOwner, realHome] = await Promise.all([realpath(file).catch(() => ""), realpath(owner).catch(() => ""), realpath(home).catch(() => home)]);
  if (!realFile || !realOwner) return null;
  const inside = realFile.startsWith(realOwner + path.sep);
  if (source === "projects" || (link.isFile() && inside)) {
    // lstat checks only the last component: a symlinked directory (a repo's .github) must not lead outside.
    if (!link.isFile() || !inside) return null;
  } else if (!followable(realFile, realHome, home)) {
    return null;
  }
  const st = await stat(realFile, { bigint: true }).catch(() => null);
  if (!st?.isFile() || st.size > MAX_FILE_BYTES) return null;
  if (source !== "projects" && (link.isSymbolicLink() || !inside) && typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return null;
  const head = (await readPinned(realFile, st).catch(() => null))?.slice(0, 4000);
  if (head === undefined) return null;
  const front = frontmatter(head);
  const heading = /^#{1,3}\s+(.+)$/m.exec(head)?.[1]?.trim();
  return {
    file: realFile,
    pin: st,
    memory: {
      id: `${source}:${rel}`,
      source,
      title: scrub(front.name ?? heading ?? path.basename(rel), known),
      description: front.description === undefined ? undefined : scrub(front.description, known),
      project,
      path: file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file,
      bytes: Number(st.size),
      modifiedAt: st.mtime.toISOString(),
    },
  };
}

function followable(realFile: string, realHome: string, home: string): boolean {
  for (const h of new Set([realHome, home])) {
    for (const d of NEVER_FOLLOW_INTO) {
      const dir = path.join(h, d);
      if (realFile === dir || realFile.startsWith(dir + path.sep)) return false;
    }
  }
  return true;
}

function frontmatter(text: string): { name?: string; description?: string } {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) return {};
  const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(m[1])?.[1]?.trim().replace(/^["']|["']$/g, "");
  return { name: field("name"), description: field("description") };
}

function snippet(text: string, term: string, known: string[]): string {
  const i = text.toLowerCase().indexOf(term);
  const start = Math.max(0, i - 80);
  return scrub(text.slice(start, start + 240).replace(/\s+/g, " ").trim(), known);
}

// Only the home sources list with these, so a dotfile symlink is listed; memoryFile decides whether
// its target may be read (a user-owned regular file outside NEVER_FOLLOW_INTO).
async function dirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    if (e.isDirectory() || (e.isSymbolicLink() && (await stat(path.join(dir, e.name)).catch(() => null))?.isDirectory())) out.push(e.name);
  }
  return out.sort();
}

async function mdFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".md")).map((e) => e.name).sort();
}
