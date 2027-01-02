import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { Updater } from "../../src/update/update.js";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts/self-update.sh");
const REDACT = path.join(ROOT, "dist/shared/redact.js");

let base: string;
let app: string;
let state: string;
let upstream: string;

const git = (cwd: string, ...args: string[]) =>
  run("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]).then((r) => r.stdout.trim());

async function commitVersion(dir: string, version: string, message: string) {
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "sb", version }) + "\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-qm", message);
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-update-")));
  const origin = path.join(base, "origin.git");
  await run("git", ["init", "-q", "--bare", "-b", "main", origin]);
  upstream = path.join(base, "upstream");
  await run("git", ["clone", "-q", origin, upstream]);
  await writeFile(path.join(upstream, ".gitignore"), "dist/\nnode_modules/\n");
  await commitVersion(upstream, "0.1.0", "Initial");
  await git(upstream, "push", "-q", "origin", "HEAD:main");
  app = path.join(base, "app");
  await run("git", ["clone", "-q", origin, app]);
  await mkdir(path.join(app, "dist"));
  await writeFile(path.join(app, "dist/cli.js"), "old build\n");
  await commitVersion(upstream, "0.2.0", "Add a feature");
  await git(upstream, "push", "-q", "origin", "HEAD:main");
  state = path.join(base, "state");
  await mkdir(state);
});

describe("Updater.check", () => {
  it("reports the current and latest versions and what changed", async () => {
    const c = await new Updater({ appDir: app, stateDir: state, enabled: true }).check();
    expect(c).toMatchObject({ current: { version: "0.1.0" }, latest: { version: "0.2.0" }, behind: 1, updateAvailable: true, canUpdate: true });
    expect(c.changes).toEqual(["Add a feature"]);
    expect(c.current.commit).toMatch(/^[0-9a-f]{12}$/);
  });

  it("says why it cannot update: turned off, local changes, or not a git checkout", async () => {
    expect((await new Updater({ appDir: app, stateDir: state, enabled: false }).check()).reason).toMatch(/SWITCHBOARD_SELF_UPDATE/);
    await writeFile(path.join(app, "package.json"), "{}\n");
    const dirty = await new Updater({ appDir: app, stateDir: state, enabled: true }).check();
    expect(dirty).toMatchObject({ canUpdate: false, reason: expect.stringMatching(/local changes/) });
    const plain = await mkdtemp(path.join(base, "plain-"));
    await writeFile(path.join(plain, "package.json"), JSON.stringify({ version: "0.1.0" }));
    expect((await new Updater({ appDir: plain, stateDir: state, enabled: true }).check()).reason).toMatch(/not a git checkout/);
  });

  it("never treats an updater that is still alive as stale", async () => {
    const u = new Updater({ appDir: app, stateDir: state, enabled: true, launch: () => undefined });
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    await writeFile(path.join(state, "update-status.json"), JSON.stringify({ state: "running", startedAt: old, pid: process.pid }));
    await expect(u.start()).rejects.toThrow(/already running/);
    await writeFile(path.join(state, "update-status.json"), JSON.stringify({ state: "running", startedAt: new Date().toISOString(), pid: 2147483646 }));
    await expect(u.start()).resolves.toMatchObject({ started: true });
  });

  it("starts the updater detached, once, and refuses when already current", async () => {
    const launched: string[][] = [];
    const u = new Updater({ appDir: app, stateDir: state, enabled: true, launch: (args) => void launched.push(args) });
    const started = await u.start();
    expect(started).toMatchObject({ started: true, from: { version: "0.1.0" }, to: { version: "0.2.0" } });
    expect(launched).toEqual([[SCRIPT, app, state]]);
    await expect(u.start()).rejects.toThrow(/already running/);
    await git(app, "merge", "-q", "--ff-only", "origin/main");
    await writeFile(path.join(state, "update-status.json"), JSON.stringify({ state: "succeeded" }));
    await expect(u.start()).rejects.toThrow(/up to date/);
  });
});

describe("Updater with a hub's commit as the target", () => {
  const updater = (launched: string[][] = []) => new Updater({ appDir: app, stateDir: state, enabled: true, auto: false, launch: (args) => void launched.push(args) });

  it("checks against the hub's commit instead of the newest upstream one", async () => {
    const hub = (await git(upstream, "rev-parse", "HEAD")).slice(0, 12);
    await commitVersion(upstream, "0.3.0", "Newer than the hub");
    await git(upstream, "push", "-q", "origin", "HEAD:main");
    const c = await updater().check(hub);
    expect(c).toMatchObject({ target: hub, latest: { version: "0.2.0", commit: hub }, behind: 1, updateAvailable: true, canUpdate: true });
    expect(c.changes).toEqual(["Add a feature"]);
  });

  it("never goes back: a worker past the hub's commit reports that it is ahead", async () => {
    const hub = (await git(app, "rev-parse", "HEAD")).slice(0, 12);
    await git(app, "fetch", "-q", "origin");
    await git(app, "merge", "-q", "--ff-only", "origin/main");
    const c = await updater().check(hub);
    expect(c).toMatchObject({ target: hub, updateAvailable: false, canUpdate: false, ahead: true, reason: expect.stringMatching(/ahead of the hub/) });
    expect(await updater().check((await git(app, "rev-parse", "HEAD")).slice(0, 12))).toMatchObject({ updateAvailable: false, ahead: false });
  });

  it("refuses a commit that is not on the upstream branch, or is not a commit id", async () => {
    await git(upstream, "checkout", "-qb", "side");
    await commitVersion(upstream, "9.9.9", "Not on main");
    await git(upstream, "push", "-q", "origin", "side");
    const side = (await git(upstream, "rev-parse", "HEAD")).slice(0, 12);
    expect(await updater().check(side)).toMatchObject({ canUpdate: false, reason: expect.stringMatching(/not on this machine's upstream/) });
    expect(await updater().check("deadbeefdeadbeef")).toMatchObject({ canUpdate: false, reason: expect.stringMatching(/not on this machine's upstream/) });
    await expect(updater().check("--all")).rejects.toThrow(/commit id/);
  });

  it("hands the target to the update script", async () => {
    const launched: string[][] = [];
    const hub = (await git(upstream, "rev-parse", "HEAD")).slice(0, 12);
    await expect(updater(launched).start(hub)).resolves.toMatchObject({ started: true, to: { commit: hub } });
    expect(launched).toEqual([[SCRIPT, app, state, hub]]);
  });

  it("turns its own update timer off on a worker that follows its hub", async () => {
    const u = new Updater({ appDir: app, stateDir: state, enabled: true, auto: true, followsHub: true, launch: () => undefined });
    expect(await u.autoUpdate(true)).toMatchObject({ started: false, reason: expect.stringMatching(/follows its hub/) });
  });
});

describe("Updater.autoUpdate", () => {
  const updater = (over: { auto?: boolean; enabled?: boolean } = {}) => {
    const launched: string[][] = [];
    const u = new Updater({ appDir: app, stateDir: state, enabled: over.enabled ?? true, auto: over.auto ?? true, launch: (args) => void launched.push(args) });
    return { u, launched };
  };

  it("starts an update by itself when one is available and nothing is running", async () => {
    const { u, launched } = updater();
    expect(await u.autoUpdate(true)).toMatchObject({ started: true });
    expect(launched).toHaveLength(1);
  });

  it("waits while tasks are running, and does nothing when turned off", async () => {
    expect(await updater().u.autoUpdate(false)).toMatchObject({ started: false, reason: expect.stringMatching(/busy/) });
    expect(await updater({ auto: false }).u.autoUpdate(true)).toMatchObject({ started: false, reason: expect.stringMatching(/SWITCHBOARD_AUTO_UPDATE/) });
    expect(await updater({ enabled: false }).u.autoUpdate(true)).toMatchObject({ started: false, reason: expect.stringMatching(/SWITCHBOARD_SELF_UPDATE/) });
  });

  it("does not retry a version that already rolled back, but takes a newer one", async () => {
    const latest = (await git(upstream, "rev-parse", "HEAD")).slice(0, 12);
    await writeFile(path.join(state, "update-status.json"), JSON.stringify({ state: "rolled_back", to: { version: "0.2.0", commit: latest } }));
    expect(await updater().u.autoUpdate(true)).toMatchObject({ started: false, reason: expect.stringMatching(/rolled back/) });
    await commitVersion(upstream, "0.3.0", "Fix it");
    await git(upstream, "push", "-q", "origin", "HEAD:main");
    expect(await updater().u.autoUpdate(true)).toMatchObject({ started: true });
  });

  it("reports whether automatic updates are on", async () => {
    expect((await updater().u.check()).autoUpdate).toBe(true);
    expect((await updater({ auto: false }).u.check()).autoUpdate).toBe(false);
  });
});

describe("scripts/self-update.sh", () => {
  async function fakeGh() {
    const bin = path.join(base, "gh");
    await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${base}/gh-args"\ncp "$(printf '%s\\n' "$@" | sed -n '/^--body-file$/{n;p;}')" "${base}/gh-body"\necho https://github.com/o/r/issues/7\n`);
    await chmod(bin, 0o755);
    return bin;
  }

  async function update(env: Record<string, string>, target?: string) {
    const from = await git(app, "rev-parse", "HEAD");
    await writeFile(path.join(state, "update-status.json"), JSON.stringify({ state: "running" }));
    await run("/bin/bash", [SCRIPT, app, state, ...(target === undefined ? [] : [target])], {
      env: {
        PATH: process.env.PATH!,
        HOME: base,
        SB_INSTALL_CMD: "true",
        SB_BUILD_CMD: "printf 'new build\\n' > dist/cli.js",
        SB_TEST_CMD: "true",
        SB_RESTART_CMD: "true",
        SB_HEALTH_CMD: `cat package.json`,
        SB_HEALTH_TRIES: "2",
        SB_REDACT_MODULE: REDACT,
        SB_GH: await fakeGh(),
        ...env,
      },
    }).catch((err: { code?: number }) => {
      // A rolled-back update exits 1 by design; anything else is a real failure.
      if (err.code !== 1) throw err;
    });
    return { from, status: JSON.parse(await readFile(path.join(state, "update-status.json"), "utf8")) };
  }

  it("backs up, fast-forwards, builds, tests, restarts and confirms the new version", async () => {
    const { from, status } = await update({});
    expect(status).toMatchObject({ state: "succeeded", from: { version: "0.1.0" }, to: { version: "0.2.0" } });
    expect(await git(app, "rev-parse", "HEAD")).toBe(await git(app, "rev-parse", "origin/main"));
    expect(await readFile(path.join(app, "dist/cli.js"), "utf8")).toBe("new build\n");
    const backup = path.join(state, "backups", (await readdir(path.join(state, "backups")))[0]);
    expect(await readFile(path.join(backup, "dist/cli.js"), "utf8")).toBe("old build\n");
    expect((await readFile(path.join(backup, "commit"), "utf8")).trim()).toBe(from);
  });

  it("updates to a hub's commit, never past it", async () => {
    const hub = await git(upstream, "rev-parse", "HEAD");
    await commitVersion(upstream, "0.3.0", "Newer than the hub");
    await git(upstream, "push", "-q", "origin", "HEAD:main");
    const { status } = await update({}, hub.slice(0, 12));
    expect(status).toMatchObject({ state: "succeeded", to: { version: "0.2.0", commit: hub.slice(0, 12) } });
    expect(await git(app, "rev-parse", "HEAD")).toBe(hub);
  });

  it("refuses a target that is not on the upstream branch, or not a commit id, and changes nothing", async () => {
    await git(upstream, "checkout", "-qb", "side");
    await commitVersion(upstream, "9.9.9", "Not on main");
    await git(upstream, "push", "-q", "origin", "side");
    const side = await git(upstream, "rev-parse", "HEAD");
    for (const target of [side, "zz;touch pwned", "-h"]) {
      const { from, status } = await update({}, target);
      expect(status).toMatchObject({ state: "failed", step: "target" });
      expect(status.report).toBeUndefined();
      expect(await git(app, "rev-parse", "HEAD")).toBe(from);
    }
    await expect(readFile(path.join(app, "pwned"))).rejects.toThrow();
  });

  it("rolls back to the backup and files a sanitized bug report when a step fails", async () => {
    const { from, status } = await update({ SB_TEST_CMD: `echo "failing in ${base}/app with sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234"; exit 1` });
    expect(status).toMatchObject({ state: "rolled_back", step: "test", from: { version: "0.1.0" }, to: { version: "0.2.0" }, report: "https://github.com/o/r/issues/7" });
    expect(await git(app, "rev-parse", "HEAD")).toBe(from);
    expect(await readFile(path.join(app, "dist/cli.js"), "utf8")).toBe("old build\n");
    const args = await readFile(path.join(base, "gh-args"), "utf8");
    expect(args).toMatch(/issue\ncreate\n-R\nMaranathaTech\/muse-switchboard/);
    expect(args).toMatch(/Update 0\.1\.0 -> 0\.2\.0 failed at test/);
    const body = await readFile(path.join(base, "gh-body"), "utf8");
    expect(body).toContain("failing in <switchboard>");
    expect(body).not.toContain(base);
    expect(body).not.toContain("sk-proj");
  });

  it("reinstalls the old dependencies on rollback after the new ones were installed", async () => {
    const log = path.join(base, "install.log");
    await update({ SB_INSTALL_CMD: `echo install >> "${log}"`, SB_TEST_CMD: "exit 1", SWITCHBOARD_BUG_REPORTS: "0" });
    expect((await readFile(log, "utf8")).trim().split("\n")).toEqual(["install", "install"]);
  });

  it("does not roll back or file a report when it cannot even fetch", async () => {
    await git(app, "remote", "set-url", "origin", path.join(base, "nowhere.git"));
    const { from, status } = await update({});
    expect(status).toMatchObject({ state: "failed", step: "fetch" });
    expect(status.report).toBeUndefined();
    expect(await git(app, "rev-parse", "HEAD")).toBe(from);
  });

  it("keeps usernames, emails and API headers out of the report, and files one report per version", async () => {
    const leak = "echo '/run/media/someone/x /home/else/y /Users/mac/z me@example.com x-api-key: abcdef0123456789abcdef refresh 1//0gAbCdEfGhIjKlMnOpQrStUvWxYz'; exit 1";
    const first = await update({ SB_TEST_CMD: leak });
    expect(first.status.report).toBe("https://github.com/o/r/issues/7");
    const body = await readFile(path.join(base, "gh-body"), "utf8");
    for (const s of ["someone", "/home/else", "/Users/mac", "me@example.com", "abcdef0123456789abcdef", "1//0gAbCd", app]) expect(body, s).not.toContain(s);
    await rm(path.join(base, "gh-args"));
    const second = await update({ SB_TEST_CMD: leak });
    expect(second.status).toMatchObject({ state: "rolled_back", report: "https://github.com/o/r/issues/7" });
    await expect(readFile(path.join(base, "gh-args"))).rejects.toThrow();
  });

  it("rolls back without a report when reports are off", async () => {
    const { status } = await update({ SB_TEST_CMD: "exit 1", SWITCHBOARD_BUG_REPORTS: "0" });
    expect(status).toMatchObject({ state: "rolled_back", step: "test" });
    expect(status.report).toBeUndefined();
  });

  it("rolls back when the new version never reports healthy", async () => {
    const { from, status } = await update({ SB_HEALTH_CMD: `echo '{"version":"0.1.0"}'` });
    expect(status).toMatchObject({ state: "rolled_back", step: "health" });
    expect(await git(app, "rev-parse", "HEAD")).toBe(from);
  }, 30_000);
});
