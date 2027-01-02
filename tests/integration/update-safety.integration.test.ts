import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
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
const exists = (p: string) => stat(p).then(() => true, () => false);
const readStatus = async () => JSON.parse(await readFile(path.join(state, "update-status.json"), "utf8"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function commitVersion(dir: string, version: string, message: string) {
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "sb", version }) + "\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-qm", message);
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-upsafe-")));
  const origin = path.join(base, "origin.git");
  await run("git", ["init", "-q", "--bare", "-b", "main", origin]);
  upstream = path.join(base, "upstream");
  await run("git", ["clone", "-q", origin, upstream]);
  await writeFile(path.join(upstream, ".gitignore"), "dist/\nnode_modules/\nnode_modules.sb-old/\n");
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

function scriptEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH!,
    HOME: base,
    SB_INSTALL_CMD: "true",
    SB_BUILD_CMD: "printf 'new build\\n' > dist/cli.js",
    SB_TEST_CMD: "true",
    SB_RESTART_CMD: "true",
    SB_HEALTH_CMD: "cat package.json",
    SB_HEALTH_TRIES: "2",
    SB_IDLE_POLL: "0",
    SB_REDACT_MODULE: REDACT,
    SWITCHBOARD_BUG_REPORTS: "0",
    ...env,
  };
}

async function runScript(args: string[], env: Record<string, string> = {}): Promise<number> {
  try {
    await run("/bin/bash", [SCRIPT, ...args], { env: scriptEnv(env) });
    return 0;
  } catch (err) {
    return (err as { code?: number }).code ?? -1;
  }
}

describe("Updater.start concurrency and recovery", () => {
  it("launches only one updater when two starts overlap", async () => {
    const launched: string[][] = [];
    const u = new Updater({ appDir: app, stateDir: state, enabled: true, launch: (a) => void launched.push(a) });
    const results = await Promise.allSettled([u.start(), u.start()]);
    expect(launched).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([
      expect.stringMatching(/already/),
    ]);
  });

  it("puts the previous status back when a start finds nothing to do", async () => {
    await git(app, "fetch", "-q", "origin");
    await git(app, "merge", "-q", "--ff-only", "origin/main");
    await writeFile(path.join(state, "update-status.json"), JSON.stringify({ state: "succeeded", step: "done" }));
    const u = new Updater({ appDir: app, stateDir: state, enabled: true, launch: () => undefined });
    await expect(u.start()).rejects.toThrow(/up to date/);
    expect(await readStatus()).toEqual({ state: "succeeded", step: "done" });
  });

  it("starts a recovery once when the last updater died mid-run", async () => {
    await writeFile(
      path.join(state, "update-status.json"),
      JSON.stringify({ state: "running", step: "build", pid: 2147483646, from: { version: "0.1.0", commit: "abc" }, backup: "/x" }),
    );
    const launched: string[][] = [];
    const u = new Updater({ appDir: app, stateDir: state, enabled: true, launch: (a) => void launched.push(a) });
    await u.check();
    await u.check();
    expect(launched).toEqual([[SCRIPT, "--recover", app, state]]);
  });
});

describe("scripts/self-update.sh safety", () => {
  it("lets only one of two overlapping runs proceed", async () => {
    const slow = { SB_BUILD_CMD: "sleep 2; printf 'new build\\n' > dist/cli.js" };
    const codes = await Promise.all([runScript([app, state], slow), sleep(300).then(() => runScript([app, state], slow))]);
    expect(codes.sort()).toEqual([0, 3]);
    expect(await readStatus()).toMatchObject({ state: "succeeded" });
    expect((await readdir(path.join(state, "backups"))).length).toBe(1);
  });

  it("stops before changing anything when the backup cannot be written", async () => {
    const from = await git(app, "rev-parse", "HEAD");
    await mkdir(path.join(state, "backups"));
    await chmod(path.join(state, "backups"), 0o555);
    try {
      expect(await runScript([app, state])).toBe(1);
      expect(await readStatus()).toMatchObject({ state: "failed", step: "backup" });
      expect(await git(app, "rev-parse", "HEAD")).toBe(from);
      expect(await readFile(path.join(app, "dist/cli.js"), "utf8")).toBe("old build\n");
    } finally {
      await chmod(path.join(state, "backups"), 0o755);
    }
  });

  it("rebuilds on rollback when there was no build to back up", async () => {
    await rm(path.join(app, "dist"), { recursive: true });
    expect(await runScript([app, state], { SB_BUILD_CMD: "mkdir -p dist && printf 'rebuilt\\n' > dist/cli.js", SB_TEST_CMD: "exit 1" })).toBe(1);
    expect(await readStatus()).toMatchObject({ state: "rolled_back", step: "test" });
    expect(await readFile(path.join(app, "dist/cli.js"), "utf8")).toBe("rebuilt\n");
  });

  it("keeps the old dependencies when the install step fails, and replaces them when it succeeds", async () => {
    await mkdir(path.join(app, "node_modules"));
    await writeFile(path.join(app, "node_modules/old"), "");
    expect(await runScript([app, state], { SB_INSTALL_CMD: "rm -rf node_modules; exit 1" })).toBe(1);
    expect(await readStatus()).toMatchObject({ state: "rolled_back", step: "install" });
    expect(await exists(path.join(app, "node_modules/old"))).toBe(true);
    expect(await exists(path.join(app, "node_modules.sb-old"))).toBe(false);

    expect(await runScript([app, state], { SB_INSTALL_CMD: "mkdir -p node_modules && touch node_modules/new" })).toBe(0);
    expect(await exists(path.join(app, "node_modules/new"))).toBe(true);
    expect(await exists(path.join(app, "node_modules/old"))).toBe(false);
    expect(await exists(path.join(app, "node_modules.sb-old"))).toBe(false);
  });

  it("recovers from an updater killed mid-build", async () => {
    const from = await git(app, "rev-parse", "HEAD");
    const sleepPid = path.join(base, "sleep.pid");
    const child = spawn("/bin/bash", [SCRIPT, app, state], {
      env: scriptEnv({ SB_BUILD_CMD: `sleep 30 & echo $! > ${sleepPid}; wait` }),
      detached: true,
      stdio: "ignore",
    });
    let s: { step?: string } = {};
    let pid = 0;
    // The status says "build" just before the step starts, so wait for the step's pid too.
    for (let i = 0; i < 100 && !(s.step === "build" && pid); i++) {
      await sleep(100);
      s = await readStatus().catch(() => ({}));
      pid = Number(await readFile(sleepPid, "utf8").catch(() => "0"));
    }
    expect(s.step).toBe("build");
    expect(pid).toBeGreaterThan(0);
    process.kill(-child.pid!, "SIGKILL");
    // The step runs in its own process group (the time limit kills it that way); stop it too.
    process.kill(pid, "SIGKILL");
    await sleep(200);
    expect(await git(app, "rev-parse", "HEAD")).not.toBe(from);

    expect(await runScript(["--recover", app, state])).toBe(1);
    expect(await readStatus()).toMatchObject({ state: "rolled_back", step: "interrupted" });
    expect(await git(app, "rev-parse", "HEAD")).toBe(from);
    expect(await readFile(path.join(app, "dist/cli.js"), "utf8")).toBe("old build\n");
  }, 30_000);

  it("waits for running tasks to finish before restarting", async () => {
    const counter = path.join(base, "polls");
    const idle = `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}; if [ $n -lt 3 ]; then echo '{"tasks":{"running":1,"queued":0}}'; else echo '{"tasks":{"running":0,"queued":0}}'; fi`;
    const marker = path.join(base, "restarted");
    expect(await runScript([app, state], { SB_IDLE_CMD: idle, SB_RESTART_CMD: `cat ${counter} > ${marker}` })).toBe(0);
    expect((await readFile(marker, "utf8")).trim()).toBe("3");
  });

  it("restarts anyway once the idle wait runs out", async () => {
    const marker = path.join(base, "restarted");
    const busy = `echo '{"tasks":{"running":2,"queued":1}}'`;
    expect(await runScript([app, state], { SB_IDLE_CMD: busy, SB_IDLE_MAX: "1", SB_IDLE_POLL: "1", SB_RESTART_CMD: `touch ${marker}` })).toBe(0);
    expect(await exists(marker)).toBe(true);
  });

  it("rolls back a step that runs past its time limit", async () => {
    const started = Date.now();
    expect(await runScript([app, state], { SB_STEP_TIMEOUT: "1", SB_BUILD_CMD: "sleep 20" })).toBe(1);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await readStatus()).toMatchObject({ state: "rolled_back", step: "build" });
  });

  it("keeps a hostile upstream version string out of the status JSON and the issue title", async () => {
    await writeFile(path.join(upstream, "package.json"), JSON.stringify({ name: "sb", version: '9.9.9","state":"succeeded' }) + "\n");
    await git(upstream, "commit", "-qam", "Hostile version");
    await git(upstream, "push", "-q", "origin", "HEAD:main");
    const gh = path.join(base, "gh");
    await writeFile(gh, `#!/bin/sh\nprintf '%s\\n' "$@" > "${base}/gh-args"\necho https://github.com/o/r/issues/8\n`);
    await chmod(gh, 0o755);
    expect(await runScript([app, state], { SB_TEST_CMD: "exit 1", SWITCHBOARD_BUG_REPORTS: "1", SB_GH: gh })).toBe(1);
    const s = await readStatus();
    expect(s.state).toBe("rolled_back");
    expect(s.to.version).toBe('9.9.9","state":"succeeded');
    const title = (await readFile(path.join(base, "gh-args"), "utf8")).split("\n").find((l) => l.startsWith("Update "))!;
    expect(title).not.toMatch(/["]/);
  });

  it("never runs an upstream branch name as shell", async () => {
    const branch = "x;touch${IFS}PWNED";
    await git(upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    await git(app, "fetch", "-q", "origin");
    await git(app, "checkout", "-q", "-b", "local", "--track", `origin/${branch}`);
    await git(app, "reset", "-q", "--hard", "HEAD~1");
    await runScript([app, state]);
    expect(await exists(path.join(app, "PWNED"))).toBe(false);
    expect(await readStatus()).toMatchObject({ state: "succeeded" });
  });

  it("reads the health port from XDG_CONFIG_HOME and strips quotes", async () => {
    const xdg = path.join(base, "xdg");
    await mkdir(path.join(xdg, "muse-switchboard"), { recursive: true });
    await writeFile(path.join(xdg, "muse-switchboard/env"), 'SWITCHBOARD_PORT="8791"\n');
    await runScript([app, state], { XDG_CONFIG_HOME: xdg });
    expect(await readFile(path.join(state, "update-step.log"), "utf8")).toContain("== health port: 8791");
  });

  it("sends the service token to /health on stdin, never in curl's arguments", async () => {
    const xdg = path.join(base, "xdg");
    await mkdir(path.join(xdg, "muse-switchboard"), { recursive: true });
    await writeFile(path.join(xdg, "muse-switchboard/env"), "SWITCHBOARD_PORT=8792\nSWITCHBOARD_TOKEN='tok-0123456789abcdefghijklmnopqrstu'\n");
    const bin = path.join(base, "bin");
    await mkdir(bin);
    const record = path.join(base, "curl.log");
    // A stand-in curl: records its arguments and config on stdin, then answers as the updated service.
    await writeFile(
      path.join(bin, "curl"),
      `#!/bin/bash\n{ echo "ARGS $*"; echo "STDIN $(cat)"; } >> "${record}"\ncat package.json\n`,
    );
    await chmod(path.join(bin, "curl"), 0o755);
    const env = scriptEnv({ XDG_CONFIG_HOME: xdg, PATH: `${bin}:${process.env.PATH}` });
    delete env.SB_HEALTH_CMD;
    await run("/bin/bash", [SCRIPT, app, state], { env });
    expect(await readStatus()).toMatchObject({ state: "succeeded" });
    const log = await readFile(record, "utf8");
    expect(log).toContain("http://127.0.0.1:8792/health");
    expect(log).toContain("STDIN Authorization: Bearer tok-0123456789abcdefghijklmnopqrstu");
    expect(log.split("\n").filter((l) => l.startsWith("ARGS")).join("\n")).not.toContain("tok-");
  });
});
