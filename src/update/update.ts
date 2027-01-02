import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { APP_DIR } from "../shared/version.js";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
/** A run still marked "running" after this long is treated as dead, so a crash cannot block updates forever. */
const STALE_RUN_MS = 20 * 60_000;
const COMMIT_ID = /^[0-9a-f]{7,40}$/;

export interface VersionRef {
  version: string;
  commit: string;
}

export interface UpdateStatus {
  state: "running" | "succeeded" | "rolled_back" | "failed";
  step?: string;
  from?: VersionRef;
  to?: VersionRef;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  report?: string;
  backup?: string;
  /** The updater process, so a live one is never mistaken for a stale one. */
  pid?: number;
}

export interface UpdateCheck {
  current: VersionRef;
  latest?: VersionRef;
  behind: number;
  changes: string[];
  updateAvailable: boolean;
  canUpdate: boolean;
  autoUpdate: boolean;
  reason?: string;
  lastUpdate?: UpdateStatus;
  /** Set when checked against a hub's commit: that commit, as the worker resolved it. */
  target?: string;
  /** Checked against a hub's commit: this machine already has commits past it (it never goes back). */
  ahead?: boolean;
}

export interface UpdaterOptions {
  appDir: string;
  stateDir: string;
  /** SWITCHBOARD_SELF_UPDATE; checks still work when false. */
  enabled: boolean;
  /** SWITCHBOARD_AUTO_UPDATE: install updates without asking (still backed up and rolled back on failure). */
  auto?: boolean;
  /** SWITCHBOARD_HUB is set: this worker takes its hub's version, so its own update timer stays off. */
  followsHub?: boolean;
  /** Starts scripts/self-update.sh outside the service, which it restarts. */
  launch?: (args: string[]) => void;
}

/** Checks the checkout against its upstream branch and starts scripts/self-update.sh. */
export class Updater {
  private readonly statusFile: string;
  private starting = false;
  private recoveryLaunched = false;

  constructor(private readonly opts: UpdaterOptions) {
    this.statusFile = path.join(opts.stateDir, "update-status.json");
  }

  private git(...args: string[]): Promise<string> {
    return run("git", ["-C", this.opts.appDir, ...args], { timeout: GIT_TIMEOUT_MS }).then((r) => r.stdout.trim());
  }

  private async versionAt(ref: string): Promise<VersionRef> {
    const pkg = ref === "HEAD"
      ? await readFile(path.join(this.opts.appDir, "package.json"), "utf8")
      : await this.git("show", `${ref}:package.json`);
    return { version: JSON.parse(pkg).version, commit: (await this.git("rev-parse", ref)).slice(0, 12) };
  }

  /** This checkout's commit (12 characters), or undefined when it is not a git checkout. */
  async headCommit(): Promise<string | undefined> {
    const top = await this.git("rev-parse", "--show-toplevel").catch(() => "");
    if (!top || path.resolve(top) !== path.resolve(this.opts.appDir)) return undefined;
    return (await this.git("rev-parse", "HEAD").catch(() => "")).slice(0, 12) || undefined;
  }

  async lastUpdate(): Promise<UpdateStatus | undefined> {
    try {
      return JSON.parse(await readFile(this.statusFile, "utf8")) as UpdateStatus;
    } catch {
      return undefined;
    }
  }

  /** Against the newest upstream commit, or with `target` (a fleet hub's commit) against that commit on upstream. */
  async check(target?: string): Promise<UpdateCheck> {
    if (target !== undefined && !COMMIT_ID.test(target)) throw new Error("The target must be a commit id (7 to 40 hex characters)");
    await this.recoverIfNeeded();
    const pkgVersion = JSON.parse(await readFile(path.join(this.opts.appDir, "package.json"), "utf8")).version as string;
    const lastUpdate = await this.lastUpdate();
    const none = (reason: string): UpdateCheck => ({
      current: { version: pkgVersion, commit: "" },
      behind: 0,
      changes: [],
      updateAvailable: false,
      canUpdate: false,
      autoUpdate: this.autoOn(),
      reason,
      lastUpdate,
    });
    const top = await this.git("rev-parse", "--show-toplevel").catch(() => "");
    if (!top || path.resolve(top) !== path.resolve(this.opts.appDir)) return none("not a git checkout, so it cannot update itself");
    const current = await this.versionAt("HEAD");
    const upstream = await this.git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}").catch(() => "");
    if (!upstream) return { ...none("the checkout has no upstream branch to update from"), current };
    const remote = upstream.split("/")[0];
    try {
      await this.git("fetch", "--quiet", remote);
    } catch (err) {
      return { ...none(`could not reach ${remote}: ${(err as Error).message.split("\n")[0]}`), current };
    }
    let to = upstream;
    let ahead: boolean | undefined;
    if (target !== undefined) {
      const resolved = await this.git("rev-parse", "--verify", "--quiet", `${target}^{commit}`).catch(() => "");
      const onUpstream = !!resolved && (await this.git("merge-base", "--is-ancestor", resolved, upstream).then(() => true, () => false));
      if (!onUpstream) return { ...none(`the hub's version ${target} is not on this machine's upstream branch (${upstream})`), current, target };
      to = resolved;
      const head = await this.git("rev-parse", "HEAD");
      ahead = head !== resolved && (await this.git("merge-base", "--is-ancestor", resolved, "HEAD").then(() => true, () => false));
    }
    const behind = Number(await this.git("rev-list", "--count", `HEAD..${to}`));
    const latest = await this.versionAt(to);
    const changes = behind ? (await this.git("log", "--format=%s", "-n", "20", `HEAD..${to}`)).split("\n").filter(Boolean) : [];
    const dirty = (await this.git("status", "--porcelain", "--untracked-files=no")) !== "";
    const reason = !this.opts.enabled
      ? "self-update is turned off (SWITCHBOARD_SELF_UPDATE=0)"
      : dirty
        ? "the checkout has local changes; commit or stash them first"
        : ahead
          ? "this machine is ahead of the hub; it never goes back to an older version"
          : !behind
            ? undefined
            : (await this.git("merge-base", "--is-ancestor", "HEAD", to).then(() => false, () => true))
              ? "the checkout has commits that are not upstream, so it cannot fast-forward"
              : undefined;
    const hub = target === undefined ? {} : { target: latest.commit, ahead: !!ahead };
    return { current, latest, behind, changes, updateAvailable: behind > 0, canUpdate: behind > 0 && !reason, autoUpdate: this.autoOn(), reason, lastUpdate, ...hub };
  }

  private autoOn(): boolean {
    return this.opts.enabled && (this.opts.auto ?? false);
  }

  /** The service's periodic tick: update when allowed, available and idle; never retry a version that rolled back. */
  async autoUpdate(idle: boolean): Promise<{ started: boolean; reason?: string; to?: VersionRef }> {
    if (!this.opts.enabled) return { started: false, reason: "self-update is turned off (SWITCHBOARD_SELF_UPDATE=0)" };
    if (!this.opts.auto) return { started: false, reason: "automatic updates are off (SWITCHBOARD_AUTO_UPDATE=0)" };
    if (this.opts.followsHub) return { started: false, reason: "this worker follows its hub's version; the hub starts its updates" };
    if (!idle) return { started: false, reason: "busy: tasks are running" };
    const c = await this.check();
    if (!c.canUpdate) return { started: false, reason: c.reason ?? "already up to date" };
    const last = c.lastUpdate;
    if (last && (last.state === "rolled_back" || last.state === "failed") && last.to?.commit === c.latest?.commit) {
      return { started: false, reason: `${c.latest?.version} (${c.latest?.commit}) already rolled back; waiting for a newer version` };
    }
    const r = await this.start();
    return { started: true, to: r.to };
  }

  /**
   * An updater that died mid-run (reboot, OOM, kill) leaves a "running" status with a dead pid and a half-
   * updated checkout: start `self-update.sh --recover` once, which rolls back to the backup.
   */
  async recoverIfNeeded(): Promise<boolean> {
    if (this.recoveryLaunched) return false;
    const last = await this.lastUpdate();
    if (last?.state !== "running" || !last.pid || alive(last.pid)) return false;
    this.recoveryLaunched = true;
    (this.opts.launch ?? launchDetached)([path.join(APP_DIR, "scripts", "self-update.sh"), "--recover", this.opts.appDir, this.opts.stateDir]);
    return true;
  }

  async start(target?: string): Promise<{ started: true; from: VersionRef; to: VersionRef }> {
    // One start at a time in this process; the script holds its own lock across processes.
    if (this.starting) throw new Error("An update is already starting; check_update shows its progress");
    this.starting = true;
    try {
      const last = await this.lastUpdate();
      if (last?.state === "running" && (last.pid ? alive(last.pid) : Date.now() - Date.parse(last.startedAt ?? "") < STALE_RUN_MS)) {
        throw new Error("An update is already running; check_update shows its progress");
      }
      const previous = await readFile(this.statusFile, "utf8").catch(() => undefined);
      // Claim the update before the slow fetch in check(), so another process sees it as running.
      await this.writeStatus({ state: "running", step: "checking", startedAt: new Date().toISOString(), pid: process.pid });
      let c: UpdateCheck;
      try {
        c = await this.check(target);
        if (!c.updateAvailable) throw new Error(`Already up to date (${c.current.version}, ${c.current.commit})${c.reason ? `: ${c.reason}` : ""}`);
        if (!c.canUpdate) throw new Error(`Cannot update: ${c.reason}`);
      } catch (err) {
        if (previous === undefined) await rm(this.statusFile, { force: true });
        else await writeFile(this.statusFile, previous, { mode: 0o600 });
        throw err;
      }
      await this.writeStatus({ state: "running", step: "starting", from: c.current, to: c.latest, startedAt: new Date().toISOString(), pid: process.pid });
      const script = [path.join(APP_DIR, "scripts", "self-update.sh"), this.opts.appDir, this.opts.stateDir];
      (this.opts.launch ?? launchDetached)(c.target ? [...script, c.target] : script);
      return { started: true, from: c.current, to: c.latest! };
    } finally {
      this.starting = false;
    }
  }

  private async writeStatus(status: UpdateStatus): Promise<void> {
    await mkdir(this.opts.stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.statusFile}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(status), { mode: 0o600 });
    await rename(tmp, this.statusFile);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The updater restarts the service that started it, so it must not be in the service's process
 * group (launchd) or cgroup (systemd): on systemd it runs as its own transient user unit.
 */
function launchDetached([script, ...args]: string[]): void {
  const env = { ...process.env };
  if (process.platform === "linux" && process.env.INVOCATION_ID) {
    const pass = ["PATH", "HOME", "SWITCHBOARD_BUG_REPORTS"].flatMap((k) => (env[k] ? [`--setenv=${k}=${env[k]}`] : []));
    spawn("systemd-run", ["--user", "--collect", "--quiet", `--unit=muse-switchboard-update-${Date.now()}`, ...pass, "/bin/bash", script, ...args], {
      detached: true,
      stdio: "ignore",
    }).unref();
    return;
  }
  spawn("/bin/bash", [script, ...args], { detached: true, stdio: "ignore", env }).unref();
}
