import { lstat, readdir, readFile, realpath } from "node:fs/promises";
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

interface Found {
  memory: Memory;
  file: string;
}

const MAX_FILE_BYTES = 1_000_000;
const MAX_READ_CHARS = 100_000;
const PROJECT_FILES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md", "QWEN.md", ".github/copilot-instructions.md"];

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
        const text = scrub(await readFile(f.file, "utf8"), known);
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
    const text = scrub(await readFile(hit.file, "utf8"), known);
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

/** A regular file only: symlinks are never followed, so a repo cannot point a memory at a key file. */
async function memoryFile(source: MemorySource, base: string, rel: string, home: string, known: string[], project?: string): Promise<Found | null> {
  const file = path.join(base, rel);
  const st = await lstat(file).catch(() => null);
  if (!st?.isFile() || st.size > MAX_FILE_BYTES) return null;
  // lstat checks only the last component: a symlinked directory (a repo's .github) must not lead outside.
  const owner = source === "projects" && project ? path.join(base, project) : base;
  const [realFile, realOwner] = await Promise.all([realpath(file).catch(() => ""), realpath(owner).catch(() => "")]);
  if (!realFile || !realOwner || !realFile.startsWith(realOwner + path.sep)) return null;
  const head = (await readFile(file, "utf8")).slice(0, 4000);
  const front = frontmatter(head);
  const heading = /^#{1,3}\s+(.+)$/m.exec(head)?.[1]?.trim();
  return {
    file,
    memory: {
      id: `${source}:${rel}`,
      source,
      title: scrub(front.name ?? heading ?? path.basename(rel), known),
      description: front.description === undefined ? undefined : scrub(front.description, known),
      project,
      path: file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file,
      bytes: st.size,
      modifiedAt: st.mtime.toISOString(),
    },
  };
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

async function dirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

async function mdFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name).sort();
}
