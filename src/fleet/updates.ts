import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { log } from "../shared/logger.js";

/** Let the fleet settle after the hub starts (workers restarting beside it, a first refresh). */
const STARTUP_DELAY_MS = 2 * 60_000;
/** Minimum gap between attempts on one worker: each check_update makes the worker fetch from git. */
const MIN_GAP_MS = 30 * 60_000;
const CALL_TIMEOUT_MS = 30_000;
const TOOL_MISSING = /tool (check_update|update_switchboard) not found/i;

interface Capacity { running: number; queued: number; max: number }

/** An online worker as the hub sees it, with a way to call its tools. */
export interface NudgePeer {
  name: string;
  version: string;
  capacity: Capacity;
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ isError: boolean; body: unknown }>;
}

/** What happened on the last attempt for one worker. `final` means: done for this hub commit. */
export interface NudgeRecord {
  commit: string;
  result: "started" | "declined" | "failed" | "current" | "ahead" | "unsupported";
  reason?: string;
  at: number;
  final: boolean;
}

interface WorkerCheck {
  updateAvailable?: boolean;
  canUpdate?: boolean;
  autoUpdate?: boolean;
  reason?: string;
  latest?: { commit?: string };
  lastUpdate?: { state?: string; to?: { commit?: string } };
  /** Echoed by workers that can take the hub's commit; older ones leave it out. */
  target?: string;
  ahead?: boolean;
}

/** a < b for dotted numeric versions; a prerelease sorts before its release. Unparseable: false. */
export function versionLower(a: string, b: string): boolean {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(v.trim());
    return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: !!m[4] } : undefined;
  };
  const x = parse(a), y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] < y.n[i];
  return x.pre && !y.pre;
}

const busy = (c: Capacity) => c.running > 0 || c.queued > 0;

/** Why the hub should not ask this worker about updates now, or null to ask (check_update). */
export function shouldCheck(i: { now: number; startedAt: number; hubVersion: string; hubKey: string; worker: { version: string; capacity: Capacity }; record?: NudgeRecord }): string | null {
  if (i.now - i.startedAt < STARTUP_DELAY_MS) return "the hub started moments ago; letting the fleet settle";
  const r = i.record;
  if (r && r.commit === i.hubKey && r.final) return `already ${r.result} for this hub version`;
  if (r && i.now - r.at < MIN_GAP_MS) return "tried less than 30 minutes ago; waiting";
  if (busy(i.worker.capacity)) return "the worker is busy";
  // Versions stay the same across unreleased commits, so a new hub commit is reason enough to ask.
  return null;
}

/**
 * Whether to call the worker's update_switchboard after its check_update reply. A worker that can take the
 * hub's commit follows the hub whatever its own automatic-update setting; an older one keeps its own rule.
 */
export function decideUpdate(c: WorkerCheck, capacity: Capacity): { update: true } | { update: false; reason: string; final: boolean; current?: boolean; ahead?: boolean } {
  if (typeof c.target !== "string" && c.autoUpdate !== true) return { update: false, final: false, reason: "automatic updates are off on the worker" };
  if (c.ahead) return { update: false, final: true, ahead: true, reason: c.reason ?? "the worker is ahead of the hub" };
  if (!c.updateAvailable) return { update: false, final: true, current: true, reason: "already up to date" };
  const last = c.lastUpdate;
  if (last && (last.state === "rolled_back" || last.state === "failed") && last.to?.commit && last.to.commit === c.latest?.commit) {
    return { update: false, final: true, reason: `the worker ${last.state === "failed" ? "failed on" : "rolled back"} this version; waiting for a newer one` };
  }
  if (c.canUpdate !== true) return { update: false, final: false, reason: c.reason ?? "the worker cannot update itself now" };
  if (busy(capacity)) return { update: false, final: false, reason: "the worker is busy" };
  return { update: true };
}

export interface FleetUpdatesOptions {
  /** SWITCHBOARD_FLEET_UPDATE on the hub (default on). */
  enabled: boolean;
  file: string;
  hubVersion: string;
  /** The hub checkout's commit; undefined when it is not a git checkout (nudges then key on the version). */
  hubCommit: () => Promise<string | undefined>;
  peers: () => NudgePeer[];
  now?: () => number;
  startedAt?: number;
}

/** After each fleet refresh, moves workers behind the hub to the hub's commit, at most once per hub commit. */
export class FleetUpdates {
  private records?: Record<string, NudgeRecord>;
  private hubKey?: string;
  /** The hub's commit, sent to workers as their target; undefined when the hub is not a git checkout. */
  private hubCommit?: string;
  private running = false;
  private readonly now: () => number;
  private readonly startedAt: number;

  constructor(private readonly opts: FleetUpdatesOptions) {
    this.now = opts.now ?? Date.now;
    this.startedAt = opts.startedAt ?? this.now();
  }

  /** For switchboard_providers' fleet entries. */
  view(name: string): { lastNudge: string; result: NudgeRecord["result"]; reason?: string } | undefined {
    const r = this.records?.[name];
    return r ? { lastNudge: new Date(r.at).toISOString(), result: r.result, ...(r.reason ? { reason: r.reason } : {}) } : undefined;
  }

  async tick(): Promise<void> {
    if (!this.opts.enabled || this.running) return;
    this.running = true;
    try {
      await this.load();
      if (this.hubKey === undefined) {
        this.hubCommit = await this.opts.hubCommit().catch(() => undefined);
        this.hubKey = this.hubCommit ?? `v${this.opts.hubVersion}`;
      }
      for (const peer of this.opts.peers()) await this.consider(peer, this.hubKey);
    } catch (err) {
      log.warn("fleet update check failed", { error: (err as Error).message.slice(0, 300) });
    } finally {
      this.running = false;
    }
  }

  private async consider(peer: NudgePeer, hubKey: string): Promise<void> {
    const record = this.records![peer.name];
    if (shouldCheck({ now: this.now(), startedAt: this.startedAt, hubVersion: this.opts.hubVersion, hubKey, worker: peer, record }) !== null) return;
    let next: Omit<NudgeRecord, "commit" | "at">;
    try {
      const target = this.hubCommit ? { commit: this.hubCommit } : {};
      const checked = await this.callTool(peer, "check_update", target);
      if (checked.missing) next = { result: "unsupported", reason: "the worker runs an older switchboard without update tools", final: true };
      else {
        const d = decideUpdate((checked.body ?? {}) as WorkerCheck, peer.capacity);
        if (!d.update) next = { result: d.ahead ? "ahead" : d.current ? "current" : "declined", reason: d.reason, final: d.final };
        else {
          const started = await this.callTool(peer, "update_switchboard", { confirm: true, ...target });
          next = started.missing
            ? { result: "unsupported", reason: "the worker runs an older switchboard without update tools", final: true }
            : { result: "started", final: true };
        }
      }
    } catch (err) {
      next = { result: "failed", reason: (err as Error).message.split("\n")[0].slice(0, 200), final: false };
    }
    const changed = !record || record.commit !== hubKey || record.result !== next.result || record.reason !== next.reason;
    this.records![peer.name] = { commit: hubKey, at: this.now(), ...next };
    if (changed) log.info("fleet update nudge", { peer: peer.name, result: next.result, ...(next.reason ? { reason: next.reason } : {}) });
    await this.save();
  }

  private async callTool(peer: NudgePeer, tool: string, args: Record<string, unknown>): Promise<{ missing?: true; body?: unknown }> {
    const r = await peer.call(tool, args, AbortSignal.timeout(CALL_TIMEOUT_MS));
    if (!r.isError) return { body: r.body };
    const text = JSON.stringify(r.body ?? "");
    if (TOOL_MISSING.test(text)) return { missing: true };
    throw new Error(`${tool}: ${((r.body as { error?: string })?.error ?? text).slice(0, 200)}`);
  }

  /** Reads fleet-update.json once; a missing or bad file starts empty. */
  async load(): Promise<void> {
    if (this.records) return;
    try {
      const raw = JSON.parse(await readFile(this.opts.file, "utf8")) as unknown;
      this.records = Object.create(null) as Record<string, NudgeRecord>;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [name, r] of Object.entries(raw as Record<string, Partial<NudgeRecord>>)) {
          if (r && typeof r.commit === "string" && typeof r.at === "number" && typeof r.result === "string") this.records[name] = { commit: r.commit, at: r.at, result: r.result, reason: typeof r.reason === "string" ? r.reason : undefined, final: !!r.final };
        }
      }
    } catch {
      this.records = Object.create(null) as Record<string, NudgeRecord>;
    }
  }

  private async save(): Promise<void> {
    await mkdir(path.dirname(this.opts.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.opts.file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(this.records), { mode: 0o600 });
    await rename(tmp, this.opts.file);
  }
}
