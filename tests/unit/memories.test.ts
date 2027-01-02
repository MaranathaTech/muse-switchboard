import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MemoryIndex } from "../../src/memories/memories.js";

let home: string;
let root: string;

async function put(file: string, text: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

beforeAll(async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-mem-")));
  home = path.join(base, "home");
  root = path.join(base, "work");
  await put(path.join(home, ".claude/CLAUDE.md"), "# Global rules\nWrite in US English.\n");
  await put(
    path.join(home, ".claude/projects/-work-shop/memory/deploy.md"),
    "---\nname: deploy-target\ndescription: Shop deploys to Railway from main\n---\nDeploy the shop to Railway. Key: sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234\n",
  );
  await put(path.join(home, ".claude/projects/-work-shop/memory/MEMORY.md"), "- [Deploy](deploy.md)\n");
  await put(path.join(home, ".codex/AGENTS.md"), "Prefer small commits.\n");
  await put(path.join(home, ".gemini/GEMINI.md"), "## Gemini Added Memories\n- likes dark mode\n");
  await put(path.join(home, ".local/share/mtcode/memory/-work-shop/testing.md"), "---\nname: testing\n---\nRun bun test before pushing.\n");
  await put(path.join(root, "shop/CLAUDE.md"), "# Shop\nNext.js storefront.\n");
  await put(path.join(root, "shop/AGENTS.md"), "Use pnpm.\n");
  await put(path.join(home, ".ssh/id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----\n");
  await mkdir(path.join(root, "evil"), { recursive: true });
  await symlink(path.join(home, ".ssh/id_ed25519"), path.join(root, "evil/CLAUDE.md"));
});

const index = (sources: "all" | string[] = "all") => new MemoryIndex({ home, roots: [root], sources });

describe("MemoryIndex", () => {
  it("finds each tool's memories with titles, projects and home-relative paths", async () => {
    const { memories } = await index().list({});
    const byId = Object.fromEntries(memories.map((m) => [m.id, m]));
    expect(Object.keys(byId).sort()).toEqual([
      "claude:CLAUDE.md",
      "claude:projects/-work-shop/memory/MEMORY.md",
      "claude:projects/-work-shop/memory/deploy.md",
      "codex:AGENTS.md",
      "gemini:GEMINI.md",
      "mtcode:-work-shop/testing.md",
      "projects:shop/AGENTS.md",
      "projects:shop/CLAUDE.md",
    ]);
    expect(byId["claude:projects/-work-shop/memory/deploy.md"]).toMatchObject({
      source: "claude",
      title: "deploy-target",
      description: "Shop deploys to Railway from main",
      project: "-work-shop",
      path: "~/.claude/projects/-work-shop/memory/deploy.md",
    });
    expect(byId["claude:CLAUDE.md"].title).toBe("Global rules");
    expect(byId["codex:AGENTS.md"].title).toBe("AGENTS.md");
  });

  it("never follows a symlink, so a repo cannot point its CLAUDE.md at a key file", async () => {
    const { memories } = await index().list({});
    expect(memories.some((m) => m.id.startsWith("projects:evil"))).toBe(false);
  });

  it("only includes the enabled sources", async () => {
    const { memories } = await index(["codex", "projects"]).list({});
    expect(new Set(memories.map((m) => m.source))).toEqual(new Set(["codex", "projects"]));
    await expect(index(["codex"]).read("claude:CLAUDE.md")).rejects.toThrow(/not found/);
  });

  it("searches by every word of the query and returns a redacted snippet", async () => {
    const { memories } = await index().list({ query: "railway deploy" });
    expect(memories.map((m) => m.id)).toEqual(["claude:projects/-work-shop/memory/deploy.md"]);
    expect(memories[0].snippet).toMatch(/Railway/);
    expect(memories[0].snippet).not.toContain("sk-proj");
    expect((await index().list({ query: "pnpm", source: "projects" })).memories.map((m) => m.id)).toEqual(["projects:shop/AGENTS.md"]);
  });

  it("reads one memory by id with secrets redacted, and refuses ids it did not list", async () => {
    const m = await index().read("claude:projects/-work-shop/memory/deploy.md");
    expect(m.content).toContain("Deploy the shop to Railway");
    expect(m.content).not.toContain("sk-proj");
    await expect(index().read("claude:../.ssh/id_ed25519")).rejects.toThrow(/not found/);
    await expect(index().read("projects:evil/CLAUDE.md")).rejects.toThrow(/not found/);
  });

  it("redacts secrets in titles and descriptions too", async () => {
    await put(path.join(home, ".claude/projects/-work-leak/memory/leak.md"), "---\nname: token ghp_0123456789abcdefghijklmnopqrstuvwxyzAB\ndescription: key sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234\n---\nbody\n");
    const all = JSON.stringify((await index().list({ limit: 200 })).memories);
    expect(all).not.toContain("ghp_0123");
    expect(all).not.toContain("sk-proj-AbCd");
  });

  it("pages through the list with limit and offset", async () => {
    const all = (await index().list({})).memories.map((m) => m.id);
    const first = await index().list({ limit: 3 });
    const rest = await index().list({ limit: 100, offset: 3 });
    expect(first.total).toBe(all.length);
    expect([...first.memories, ...rest.memories].map((m) => m.id)).toEqual(all);
  });
});

describe("memory search and secrets", () => {
  it("never matches a query against redacted text, so a secret cannot be guessed by searching", async () => {
    await put(path.join(root, "vault/CLAUDE.md"), "# Vault\ntoken: sk-proj-q7x2abcd9kzzlmnop1234qrst\n");
    expect((await index().list({ query: "sk-proj-q" })).total).toBe(0);
    expect((await index().list({ query: "q7x2abcd" })).total).toBe(0);
    expect((await index().list({ query: "vault" })).total).toBe(1);
  });
});

describe("memories and known secrets", () => {
  it("scrubs the switchboard and fleet tokens from every memory field, and never matches them", async () => {
    const token = "f".repeat(48);
    await put(path.join(home, ".claude/projects/-work-fleet/memory/fleet.md"), `---\nname: fleet ${token}\ndescription: worker token ${token}\n---\nThe mac mini worker token is ${token}\n`);
    const idx = new MemoryIndex({ home, roots: [root], sources: "all", knownSecrets: async () => [token] });
    const listed = JSON.stringify((await idx.list({ query: "worker token", limit: 200 })).memories);
    expect(listed).toContain("fleet");
    expect(listed).not.toContain(token);
    expect((await idx.list({ query: "ffffffffffff" })).total).toBe(0);
    const read = await idx.read("claude:projects/-work-fleet/memory/fleet.md");
    expect(JSON.stringify(read)).not.toContain(token);
  });

  it("does not follow a directory symlink inside a project", async () => {
    const outside = path.join(path.dirname(root), "outside-github");
    await put(path.join(outside, "copilot-instructions.md"), "outside secret notes\n");
    await mkdir(path.join(root, "linky"), { recursive: true });
    await put(path.join(root, "linky/CLAUDE.md"), "# Linky\n");
    await symlink(outside, path.join(root, "linky/.github"));
    const { memories } = await index().list({ limit: 200 });
    expect(memories.some((x) => x.id === "projects:linky/.github/copilot-instructions.md")).toBe(false);
    expect(memories.some((x) => x.id === "projects:linky/CLAUDE.md")).toBe(true);
  });
});

describe("pinned reads (round 17)", () => {
  it("refuses a file swapped for a symlink, another file or a FIFO after it was listed", async () => {
    const { readPinned } = await import("../../src/memories/memories.js");
    const { lstat, rename, rm } = await import("node:fs/promises");
    const { execFileSync } = await import("node:child_process");
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-pin-")));
    const file = path.join(dir, "CLAUDE.md");
    await put(file, "# listed\n");
    await put(path.join(dir, "outside.txt"), "outside secret\n");
    const st = await lstat(file, { bigint: true });
    expect(await readPinned(file, st)).toBe("# listed\n");

    await rm(file);
    await symlink(path.join(dir, "outside.txt"), file);
    await expect(readPinned(file, st)).rejects.toThrow();

    await rm(file);
    await put(path.join(dir, "other.md"), "# other\n");
    await rename(path.join(dir, "other.md"), file);
    await expect(readPinned(file, st)).rejects.toThrow(/changed/);

    await rm(file);
    execFileSync("mkfifo", [file]);
    await expect(readPinned(file, st)).rejects.toThrow();
  });

  it("refuses other content behind the same inode, even with the size and mtime kept", async () => {
    // Linux hands a deleted file's inode to the next new file; rewriting in place gives that on every OS.
    const { readPinned } = await import("../../src/memories/memories.js");
    const { lstat, utimes } = await import("node:fs/promises");
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-pin-")));
    const file = path.join(dir, "CLAUDE.md");
    await put(file, "# listed\n");
    const when = new Date("2026-01-01T00:00:00Z");
    await utimes(file, when, when);
    const st = await lstat(file, { bigint: true });
    await new Promise((r) => setTimeout(r, 50)); // past the filesystem's timestamp tick
    await put(file, "# secret\n");
    await utimes(file, when, when);
    expect((await lstat(file, { bigint: true })).ino).toBe(st.ino);
    await expect(readPinned(file, st)).rejects.toThrow(/changed/);
  });
});

describe("dotfile symlinks for home sources (round 17)", () => {
  let h: string;
  let work: string;
  beforeAll(async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-dot-")));
    h = path.join(base, "home");
    work = path.join(base, "work");
    await put(path.join(base, "dotfiles/codex/AGENTS.md"), "# Stowed codex rules\n");
    await put(path.join(base, "dotfiles/claude/CLAUDE.md"), "# Stowed claude rules\n");
    await put(path.join(h, ".ssh/id_x"), "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n");
    await put(path.join(h, ".config/muse-switchboard/env"), "SWITCHBOARD_TOKEN=x\n");
    await mkdir(path.join(h, ".codex"), { recursive: true });
    await symlink(path.join(base, "dotfiles/codex/AGENTS.md"), path.join(h, ".codex/AGENTS.md"));
    // stow folds a whole directory into one symlink.
    await symlink(path.join(base, "dotfiles/claude"), path.join(h, ".claude"));
    await mkdir(path.join(h, ".gemini"), { recursive: true });
    await symlink(path.join(h, ".ssh/id_x"), path.join(h, ".gemini/GEMINI.md"));
    await mkdir(path.join(h, ".qwen"), { recursive: true });
    await symlink(path.join(h, ".config/muse-switchboard/env"), path.join(h, ".qwen/QWEN.md"));
    await put(path.join(base, "dotfiles/proj/CLAUDE.md"), "# not a project file\n");
    await mkdir(path.join(work, "app"), { recursive: true });
    await put(path.join(work, "app/AGENTS.md"), "Use pnpm.\n");
    await symlink(path.join(base, "dotfiles/proj/CLAUDE.md"), path.join(work, "app/CLAUDE.md"));
  });
  const idx = () => new MemoryIndex({ home: h, roots: [work], sources: "all" });

  it("follows a stow-style symlink (file or folded dir) to a file the user owns", async () => {
    const ids = (await idx().list({})).memories.map((m) => m.id);
    expect(ids).toContain("codex:AGENTS.md");
    expect(ids).toContain("claude:CLAUDE.md");
    expect((await idx().read("codex:AGENTS.md")).content).toContain("Stowed codex rules");
  });

  it("never follows one into ~/.ssh or the switchboard's own config", async () => {
    const ids = (await idx().list({})).memories.map((m) => m.id);
    expect(ids).not.toContain("gemini:GEMINI.md");
    expect(ids).not.toContain("qwen:QWEN.md");
  });

  it("still never follows a symlink inside a project", async () => {
    const ids = (await idx().list({})).memories.map((m) => m.id);
    expect(ids).toContain("projects:app/AGENTS.md");
    expect(ids).not.toContain("projects:app/CLAUDE.md");
  });
});

describe("symlinked memory files and project dirs in home sources (round 21)", () => {
  let h: string;
  beforeAll(async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-mem21-")));
    h = path.join(base, "home");
    await put(path.join(base, "dotfiles/mem/deploy.md"), "---\nname: stowed-deploy\n---\nDeploy from main.\n");
    await put(path.join(base, "dotfiles/mtproj/notes.md"), "---\nname: stowed-notes\n---\nRun tests.\n");
    await put(path.join(h, ".ssh/id_x"), "-----BEGIN OPENSSH PRIVATE KEY-----\nk\n-----END OPENSSH PRIVATE KEY-----\n");
    await mkdir(path.join(h, ".claude/projects/-w-a/memory"), { recursive: true });
    await symlink(path.join(base, "dotfiles/mem/deploy.md"), path.join(h, ".claude/projects/-w-a/memory/deploy.md"));
    await symlink(path.join(h, ".ssh/id_x"), path.join(h, ".claude/projects/-w-a/memory/key.md"));
    await mkdir(path.join(h, ".local/share/mtcode/memory"), { recursive: true });
    await symlink(path.join(base, "dotfiles/mtproj"), path.join(h, ".local/share/mtcode/memory/-w-b"));
    await symlink(path.join(h, ".ssh"), path.join(h, ".local/share/mtcode/memory/-w-ssh"));
  });

  it("lists a symlinked memory file and a symlinked project dir, never ones into credential dirs", async () => {
    const ids = (await new MemoryIndex({ home: h, roots: [], sources: "all" }).list({})).memories.map((m) => m.id);
    expect(ids).toContain("claude:projects/-w-a/memory/deploy.md");
    expect(ids).toContain("mtcode:-w-b/notes.md");
    expect(ids).not.toContain("claude:projects/-w-a/memory/key.md");
    expect(ids.some((id) => id.startsWith("mtcode:-w-ssh"))).toBe(false);
  });
});
