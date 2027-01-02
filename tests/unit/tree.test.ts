import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { treeFingerprint } from "../../src/shared/tree.js";

const dirs: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sb-tree-")));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });

describe("treeFingerprint", () => {
  it("is stable for an untouched git tree and changes on edits, new files and commits", async () => {
    const d = tmp();
    git(d, "init", "-q");
    writeFileSync(path.join(d, "a.txt"), "one\n");
    git(d, "add", ".");
    git(d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    writeFileSync(path.join(d, "dirty.txt"), "already dirty\n");
    const first = await treeFingerprint(d);
    expect(first).toBeDefined();
    expect(await treeFingerprint(d)).toBe(first);

    // A second edit to an already-dirty file leaves git status the same: the fingerprint must still move.
    writeFileSync(path.join(d, "dirty.txt"), "edited again, longer\n");
    const second = await treeFingerprint(d);
    expect(second).not.toBe(first);
    writeFileSync(path.join(d, "new.txt"), "x");
    expect(await treeFingerprint(d)).not.toBe(second);
    const third = await treeFingerprint(d);
    git(d, "add", ".");
    git(d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "two");
    expect(await treeFingerprint(d)).not.toBe(third);
  });

  it("works in a directory that is not a git repo", async () => {
    const d = tmp();
    writeFileSync(path.join(d, "f.txt"), "1");
    const first = await treeFingerprint(d);
    expect(first).toBeDefined();
    expect(await treeFingerprint(d)).toBe(first);
    utimesSync(path.join(d, "f.txt"), new Date(0), new Date(1000));
    expect(await treeFingerprint(d)).not.toBe(first);
  });

  it("gives up (undefined) on a missing directory or one with too many files", async () => {
    expect(await treeFingerprint("/nonexistent/sb-tree-test")).toBeUndefined();
    const d = tmp();
    for (let i = 0; i < 30; i++) writeFileSync(path.join(d, `f${i}`), "x");
    expect(await treeFingerprint(d, { maxFiles: 10 })).toBeUndefined();
  });
});
