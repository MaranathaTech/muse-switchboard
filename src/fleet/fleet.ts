import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { laneFor, type Lane } from "../providers/catalog.js";
import type { AttemptFailure, AttemptResult } from "../providers/command.js";
import type { Browser, Mode, ProviderSpec, Tier } from "../providers/types.js";
import type { RouteRequest } from "../router/router.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { capText } from "../shared/limits.js";
import { log } from "../shared/logger.js";
import { VERSION } from "../shared/version.js";
import type { PeerConfig } from "./store.js";
import type { NudgePeer } from "./updates.js";

export interface PeerCaller {
  /** `signal` cuts a long-poll short; callers that ignore it still work, just less promptly. */
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ isError: boolean; body: unknown }>;
}

interface RemoteLane {
  lane: string;
  readyForAsk: boolean;
  quality: Record<string, number>;
}

interface RemoteProvider {
  id: string;
  tier: Tier;
  installed: boolean;
  readyNow: boolean;
  canWrite: boolean;
  modes: Mode[];
  browsers: Partial<Record<Browser, Mode[]>>;
  priority: number;
  quotaScope: "provider" | "lane";
  quality: Record<string, number>;
  lanes: RemoteLane[];
}

interface RemoteStatus {
  machine: { name: string; version: string; capacity: { running: number; queued: number; max: number }; browsers?: Browser[] };
  providers: RemoteProvider[];
}

const MODES = ["ask", "agent", "write"] as const;
const BROWSER_NAMES = ["headless", "chrome"] as const;
const scores = z.record(z.string(), z.number());
const knownModes = (ms: string[]) => ms.filter((m): m is Mode => (MODES as readonly string[]).includes(m));
/** The worker's machine block must be right, or the worker is dropped; never the hub. */
const machineSchema = z.object({
  name: z.string(),
  version: z.string(),
  capacity: z.object({ running: z.number(), queued: z.number(), max: z.number() }),
  browsers: z.array(z.string()).optional().transform((bs) => bs?.filter((b): b is Browser => (BROWSER_NAMES as readonly string[]).includes(b))),
});
/**
 * One provider. Unknown modes, browsers and fields from a newer worker are ignored, and a provider
 * that doesn't parse is dropped on its own, so a version mismatch never takes the whole worker offline.
 */
const providerSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
  tier: z.enum(["free", "subscription", "local"]),
  installed: z.boolean(),
  readyNow: z.boolean(),
  canWrite: z.boolean(),
  modes: z.array(z.string()).transform(knownModes),
  browsers: z
    .record(z.string(), z.array(z.string()))
    .default({})
    .transform((bs) => Object.fromEntries(Object.entries(bs).filter(([b]) => (BROWSER_NAMES as readonly string[]).includes(b)).map(([b, ms]) => [b, knownModes(ms)]))),
  priority: z.number(),
  quotaScope: z.enum(["provider", "lane"]),
  quality: scores,
  lanes: z.array(z.object({ lane: z.string(), readyForAsk: z.boolean(), quality: scores })).default([]),
});

function parseStatus(body: unknown, peer: string): RemoteStatus {
  const b = (body ?? {}) as { machine?: unknown; providers?: unknown };
  const machine = machineSchema.safeParse(b.machine);
  if (!machine.success) throw new Error(`invalid status from ${peer}: ${machine.error.issues[0]?.message ?? "bad machine"}`);
  if (!Array.isArray(b.providers)) throw new Error(`invalid status from ${peer}: no providers`);
  const providers = b.providers.flatMap((p) => {
    const r = providerSchema.safeParse(p);
    return r.success ? [r.data as RemoteProvider] : [];
  });
  return { machine: machine.data, providers };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const clampScores = (q: Record<string, number>) => Object.fromEntries(Object.entries(q).map(([k, v]) => [k, clamp(v, 0, 10)]));
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

interface PeerState {
  peer: PeerConfig;
  checkedAt?: number;
  status?: RemoteStatus;
  error?: string;
}

export interface FleetOptions {
  peers: () => Promise<PeerConfig[]>;
  client?: (peer: PeerConfig) => PeerCaller;
  now?: () => number;
  /** A peer not heard from for this long is left out of routing. */
  staleMs?: number;
  /** How long each call to a peer waits for a result before polling with get_task. */
  pollWaitSeconds?: number;
  /** Minimum gap between get_task polls, so a peer that answers instantly is not hammered. */
  minPollMs?: number;
  /** The hub's own installed providers: only those share a quota bucket with a worker's lane. */
  localProviders?: () => Set<string>;
  /** Base delay between retries of a get_task that failed on the network; they back off to about 2 minutes. */
  pollRetryMs?: number;
  /** A status call that takes longer than this marks the peer offline (default 15 s). */
  statusTimeoutMs?: number;
  /** Remote tasks in flight, so a crash can cancel them on the next start. */
  journalFile?: string;
}

const STALE_MS = 3 * 60_000;
const STATUS_TIMEOUT_MS = 15_000;
const POLL_RETRY_MS = 1_000;
const POLL_RETRY_TOTAL_MS = 120_000;
/** The hop header tells a worker the call came from a hub, so it never fans out to its own fleet. */
export const HOP_HEADER = "x-switchboard-hop";
const MAX_PEER_RESPONSE_BYTES = 16 * 1024 * 1024;
const CANCEL_ALL_CAP_MS = 3_000;
const SESSION_ID = /^(?!-)[A-Za-z0-9_-]{1,100}$/;
const POLL_WAIT_SECONDS = 50;
/** What an MCP server says about a tool it doesn't have: a worker from before send_message. */
const OLDER_WORKER = /tool send_message not found/i;
const FAILURES: ReadonlySet<string> = new Set(["quota", "auth", "unsupported", "error", "unavailable", "timeout", "aborted"]);

/** Other switchboards this hub can send work to, seen through their own MCP tools. */
export class Fleet {
  private states = new Map<string, PeerState>();
  /** Remote tasks this hub is waiting on, so shutdown can cancel them. */
  private readonly remoteTasks = new Map<symbol, { caller: PeerCaller; taskId: string; peer: string }>();
  private readonly now: () => number;
  private refreshing?: Promise<void>;
  private lastGoodPeers: PeerConfig[] = [];
  private journalWrite: Promise<void> = Promise.resolve();
  /** Each worker's update-nudge state, for switchboard_providers (set by the app). */
  updateView?: (name: string) => unknown;

  constructor(private readonly opts: FleetOptions) {
    this.now = opts.now ?? Date.now;
  }

  private client(peer: PeerConfig): PeerCaller {
    return (this.opts.client ?? httpPeer)(peer);
  }

  /** One refresh at a time; each peer's state updates as soon as its own call ends, so a slow peer hides no one. */
  refresh(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    let peers: PeerConfig[];
    try {
      peers = await this.opts.peers();
      this.lastGoodPeers = peers;
    } catch (err) {
      // A bad fleet file keeps the workers last read from a good one (none at startup).
      peers = this.lastGoodPeers;
      log.warn("fleet file unreadable; keeping the last good fleet", { error: (err as Error).message.split("\n")[0].slice(0, 300), peers: peers.length });
    }
    const names = new Set(peers.map((p) => p.name));
    for (const name of [...this.states.keys()]) if (!names.has(name)) this.states.delete(name);
    await Promise.all(
      peers.map(async (peer) => {
        const state: PeerState = { ...this.states.get(peer.name), peer };
        if (!this.states.has(peer.name)) this.states.set(peer.name, state);
        try {
          const timeout = this.opts.statusTimeoutMs ?? STATUS_TIMEOUT_MS;
          const r = await withTimeout(this.client(peer).call("switchboard_providers", {}, AbortSignal.timeout(timeout)), timeout, peer.name);
          if (r.isError) throw new Error(JSON.stringify(r.body).slice(0, 200));
          state.status = parseStatus(r.body, peer.name);
          state.checkedAt = this.now();
          state.error = undefined;
        } catch (err) {
          state.status = undefined;
          state.error = (err as Error).message.split("\n")[0].slice(0, 300);
          log.warn("fleet peer unreachable", { peer: peer.name, error: state.error });
        }
        if (names.has(peer.name)) this.states.set(peer.name, state);
      }),
    );
  }

  /** Hub capacity to add for the fleet: the task limits of the peers that can take work now. */
  capacity(): number {
    let total = 0;
    for (const s of this.states.values()) if (this.live(s)) total += Math.max(0, s.status!.machine.capacity.max);
    return total;
  }

  private live(s: PeerState): RemoteStatus | undefined {
    if (!s.status || s.checkedAt === undefined) return undefined;
    if (this.now() - s.checkedAt > (this.opts.staleMs ?? STALE_MS)) return undefined;
    const { running, max } = s.status.machine.capacity;
    return running < max ? s.status : undefined;
  }

  lanes(): Lane[] {
    const out: Lane[] = [];
    const local = this.opts.localProviders?.() ?? new Set<string>();
    for (const s of this.states.values()) {
      const status = this.live(s);
      if (!status) continue;
      const allowed = new Set(status.machine.browsers ?? []);
      for (const p of status.providers) {
        if (!p.installed || !p.readyNow) continue;
        const spec = remoteSpec(p, s.peer.name, allowed);
        const models = p.lanes.filter((l) => l.readyForAsk && l.lane.startsWith(`${p.id}:`)).map((l) => ({ model: l.lane.slice(p.id.length + 1), quality: clampScores(l.quality) }));
        const targets = models.length || !p.lanes.length ? models : null;
        if (targets === null) continue;
        spec.modelQuality = Object.fromEntries(models.map((m) => [m.model, m.quality]));
        for (const t of targets.length ? targets : [{ model: undefined }]) {
          const lane = laneFor(spec, t.model);
          const shared = p.quotaScope === "lane" && t.model ? `${p.id}:${t.model}` : p.id;
          const perMachine = p.tier === "local" || s.peer.separateAccounts || !local.has(p.id);
          out.push({ ...lane, peer: s.peer.name, quotaKey: perMachine ? `${shared}@${s.peer.name}` : shared });
        }
      }
    }
    return out;
  }

  /** Peer health for switchboard_providers; never includes tokens. */
  statuses() {
    return [...this.states.values()].map((s) => ({
      name: s.peer.name,
      url: s.peer.url,
      online: !!s.status,
      usable: !!this.live(s),
      checkedAt: s.checkedAt ? new Date(s.checkedAt).toISOString() : undefined,
      version: s.status?.machine.version,
      capacity: s.status?.machine.capacity,
      providers: s.status?.providers.filter((p) => p.installed).map((p) => `${p.id}@${s.peer.name}`),
      separateAccounts: !!s.peer.separateAccounts,
      update: this.updateView?.(s.peer.name),
      error: s.error,
    }));
  }

  /** Workers that answered the last refresh, with a way to call their tools (update nudges). */
  onlinePeers(): NudgePeer[] {
    return [...this.states.values()].flatMap((s) =>
      s.status ? [{ name: s.peer.name, version: s.status.machine.version, capacity: s.status.machine.capacity, call: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => this.client(s.peer).call(tool, args, signal) }] : [],
    );
  }

  async projects() {
    return Promise.all(
      [...this.states.values()].filter((s) => s.status).map(async (s) => {
        try {
          const r = await this.client(s.peer).call("list_projects", { local_only: true });
          // The fleet's name for the worker wins over the worker's own; a worker's own fleet is never nested.
          const { fleet: _nested, machine: _own, ...rest } = (r.body ?? {}) as Record<string, unknown>;
          return { ...rest, machine: s.peer.name };
        } catch (err) {
          return { machine: s.peer.name, error: (err as Error).message.split("\n")[0] };
        }
      }),
    );
  }

  async invoke(lane: Lane, req: RouteRequest, signal: AbortSignal): Promise<AttemptResult> {
    const state = lane.peer ? this.states.get(lane.peer) : undefined;
    if (!state) return { ok: false, failure: "unavailable", error: `${lane.peer} is not in the fleet` };
    const caller = this.client(state.peer);
    const wait = this.opts.pollWaitSeconds ?? POLL_WAIT_SECONDS;
    const provider = lane.provider.id.slice(0, lane.provider.id.lastIndexOf("@"));
    const args: Record<string, unknown> = { prompt: req.prompt, provider };
    if (lane.model) args.model = lane.model;
    if (req.mode !== "ask") {
      args.mode = req.mode;
      if (req.remoteCwd) args.cwd = req.remoteCwd;
      if (req.sessionId) args.session_id = req.sessionId;
    }
    if (req.browser) args.browser = req.browser;
    // The first call returns the task id at once, so a cancel can always reach the worker; then poll.
    args.wait_seconds = 0;
    let taskId: string | undefined;
    const handle = Symbol("remote-task");
    try {
      let r = await caller.call(req.mode === "ask" ? "ask" : "delegate", args, signal);
      // Refused before any task started: the worker's tree is as it was.
      if (r.isError) return { ...refused(state.peer.name, r.body), treeUntouched: true };
      let view = r.body as TaskLike;
      taskId = view.task_id ?? view.id;
      if (taskId) {
        this.remoteTasks.set(handle, { caller, taskId, peer: state.peer.name });
        await this.saveJournal();
        req.hooks?.remoteTask?.({ peer: state.peer.name, taskId });
      }
      req.hooks?.remoteView?.(view);
      while (!view.outcome) {
        if (signal.aborted) throw new Error("aborted");
        if (!taskId) return { ok: false, failure: "error", error: `${state.peer.name} returned no task id` };
        const asked = Date.now();
        r = await this.pollTask(caller, taskId, wait, signal);
        if (r.isError) return refused(state.peer.name, r.body);
        view = r.body as TaskLike;
        req.hooks?.remoteView?.(view);
        if (signal.aborted) throw new Error("aborted");
        if (view.outcome) break;
        const gap = (this.opts.minPollMs ?? 1000) - (Date.now() - asked);
        if (gap > 0) await sleep(gap, signal);
      }
      return fromOutcome(state.peer.name, view.outcome);
    } catch (err) {
      if (taskId) await caller.call("cancel_task", { task_id: taskId }).catch(() => undefined);
      if (signal.aborted) return { ok: false, failure: "aborted", error: `${state.peer.name}: canceled` };
      const message = `${state.peer.name}: ${(err as Error).message.split("\n")[0]}`;
      // Once the task started, the worker may still be working: an error (no failover in write mode), not unavailable.
      // In write mode the worker may have started even if no task id came back: never fail over then.
      return { ok: false, failure: taskId || req.mode !== "ask" ? "error" : "unavailable", error: message };
    } finally {
      if (taskId) req.hooks?.remoteTask?.(undefined);
      if (this.remoteTasks.delete(handle)) await this.saveJournal();
    }
  }

  /** Forwards a send_message to a task running on a worker; the worker runs the follow-up turns itself. */
  async sendMessage(peer: string, taskId: string, text: string, mode: string): Promise<{ ok: true; messageId?: string; state?: string } | { ok: false; error: string }> {
    const state = this.states.get(peer);
    if (!state) return { ok: false, error: `${peer} is not in the fleet` };
    let r: { isError: boolean; body: unknown };
    try {
      r = await this.client(state.peer).call("send_message", { task_id: taskId, text, mode });
    } catch (err) {
      const message = (err as Error).message.split("\n")[0];
      return { ok: false, error: OLDER_WORKER.test(message) ? `${peer} runs an older switchboard that can't take messages; update it` : `${peer}: ${message}` };
    }
    const body = (r.body ?? {}) as { error?: unknown; message_id?: unknown; state?: unknown };
    if (r.isError) {
      const error = typeof body.error === "string" ? body.error : JSON.stringify(r.body).slice(0, 300);
      return { ok: false, error: OLDER_WORKER.test(error) ? `${peer} runs an older switchboard that can't take messages; update it` : `${peer}: ${error.slice(0, 1000)}` };
    }
    return {
      ok: true,
      ...(typeof body.message_id === "string" ? { messageId: body.message_id.slice(0, 20) } : {}),
      ...(typeof body.state === "string" ? { state: body.state } : {}),
    };
  }

  /** get_task is safe to repeat: a dropped connection is retried with backoff for about 2 minutes. */
  private async pollTask(caller: PeerCaller, taskId: string, wait: number, signal: AbortSignal) {
    const base = this.opts.pollRetryMs ?? POLL_RETRY_MS;
    const deadline = Date.now() + Math.max(POLL_RETRY_TOTAL_MS * (base / POLL_RETRY_MS), base * 4);
    for (let delay = base; ; delay = Math.min(delay * 2, base * 30)) {
      try {
        return await caller.call("get_task", { task_id: taskId, wait_seconds: wait }, signal);
      } catch (err) {
        if (signal.aborted || Date.now() + delay > deadline) throw err;
        log.warn("fleet poll failed; retrying", { error: (err as Error).message.split("\n")[0] });
        await sleep(delay, signal);
      }
    }
  }

  private saveJournal(): Promise<void> {
    const file = this.opts.journalFile;
    if (!file) return Promise.resolve();
    const entries = [...this.remoteTasks.values()].map(({ peer, taskId }) => ({ peer, taskId }));
    this.journalWrite = this.journalWrite.then(async () => {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(entries), { mode: 0o600 });
      await rename(tmp, file);
    }).catch((err) => log.warn("fleet journal write failed", { error: String(err) }));
    return this.journalWrite;
  }

  /** After a crash: cancel remote tasks the last run was still waiting on. Call after the first refresh. */
  async recoverOrphans(): Promise<void> {
    const file = this.opts.journalFile;
    if (!file) return;
    let entries: { peer?: unknown; taskId?: unknown }[] = [];
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (Array.isArray(parsed)) entries = parsed.filter((e): e is { peer?: unknown; taskId?: unknown } => !!e && typeof e === "object" && !Array.isArray(e));
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (e) => {
        const state = typeof e.peer === "string" ? this.states.get(e.peer) : undefined;
        if (!state || typeof e.taskId !== "string") return;
        await this.client(state.peer).call("cancel_task", { task_id: e.taskId }).catch(() => undefined);
        log.info("canceled a remote task left by a crash", { peer: state.peer.name });
      }),
    );
    await this.saveJournal();
  }

  /** On shutdown: cancel every remote task this hub is waiting on, giving up after about 3 seconds. */
  async cancelAll(capMs = CANCEL_ALL_CAP_MS): Promise<void> {
    const pending = [...this.remoteTasks.values()].map(({ caller, taskId }) => caller.call("cancel_task", { task_id: taskId }).catch(() => undefined));
    if (!pending.length) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(pending), new Promise<void>((r) => (timer = setTimeout(r, capMs)))]);
    clearTimeout(timer);
  }
}

interface TaskLike {
  task_id?: string;
  id?: string;
  status?: string;
  /** Follow-up messages on the worker (send_message), mirrored onto the hub's task. */
  messages?: unknown;
  outcome?: { ok: boolean; text?: string; error?: string; sessionId?: string; retryAfterMs?: number; attempts?: { outcome: string }[] };
}

function remoteSpec(p: RemoteProvider, peer: string, allowedBrowsers: Set<Browser>): ProviderSpec {
  const modes: ProviderSpec["modes"] = {};
  for (const m of p.modes) if (m !== "write" || p.canWrite) modes[m] = [];
  const browser: NonNullable<ProviderSpec["browser"]> = {};
  for (const [b, ms] of Object.entries(p.browsers ?? {}) as [Browser, Mode[]][]) {
    if (!allowedBrowsers.has(b)) continue;
    browser[b] = Object.fromEntries(ms.filter((m) => m !== "write" || p.canWrite).map((m) => [m, []]));
  }
  return {
    id: `${p.id}@${peer}`,
    label: `${p.id} on ${peer}`,
    bin: "",
    baseArgs: [],
    tier: p.tier,
    priority: clamp(p.priority, 0, 100),
    enabled: true,
    promptVia: "stdin",
    parser: "text",
    modes,
    browser: Object.keys(browser).length ? browser : undefined,
    quotaScope: p.quotaScope,
    cooldownSeconds: 600,
    quality: clampScores(p.quality),
    login: "",
    install: "",
  };
}

function refused(peer: string, body: unknown): AttemptResult {
  const error = (body as { error?: string })?.error ?? JSON.stringify(body).slice(0, 300);
  // A refused request says nothing about the lane's health: no cooldown.
  return { ok: false, failure: "error", error: `${peer}: ${error}` };
}

function fromOutcome(peer: string, o: NonNullable<TaskLike["outcome"]>): AttemptResult {
  // A worker's session id goes back to Muse and into delegate args: only plain ids pass.
  const sessionId = typeof o.sessionId === "string" && SESSION_ID.test(o.sessionId) ? o.sessionId : undefined;
  if (o.ok) return { ok: true, text: o.text === undefined ? undefined : capText(String(o.text)), ...(sessionId ? { sessionId } : {}) };
  const last = o.attempts?.at(-1)?.outcome;
  const failure = (last && FAILURES.has(last) ? last : "error") as AttemptFailure;
  const retry = typeof o.retryAfterMs === "number" && Number.isFinite(o.retryAfterMs) && o.retryAfterMs > 0 ? Math.min(o.retryAfterMs, 7 * 24 * 3_600_000) : undefined;
  return { ok: false, failure, error: capText(`${peer}: ${o.error ?? "failed"}`, 20_000), ...(retry ? { retryAfterMs: retry } : {}) };
}

/** One MCP request per call: workers run stateless servers, like the hub. */
function httpPeer(peer: PeerConfig): PeerCaller {
  return {
    async call(name, args, signal) {
      const client = new Client({ name: "muse-switchboard-hub", version: VERSION });
      const transport = new StreamableHTTPClientTransport(new URL(peer.url), {
        requestInit: { headers: { authorization: `Bearer ${peer.token}`, [HOP_HEADER]: "1" } },
        fetch: cappedFetch(MAX_PEER_RESPONSE_BYTES),
      });
      await client.connect(transport);
      try {
        const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000, signal });
        const text = (res.content as { type: string; text: string }[])[0]?.text ?? "{}";
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          body = { error: text };
        }
        return { isError: !!res.isError, body };
      } finally {
        await client.close().catch(() => undefined);
      }
    },
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, peer: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${peer}: status call timed out after ${Math.round(ms / 1000)}s`)), ms)));
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** fetch that fails a response body larger than `maxBytes`, so a hostile or broken peer can't exhaust the hub's memory. */
export function cappedFetch(maxBytes: number): typeof fetch {
  return async (input, init) => {
    const res = await fetch(input, init);
    if (!res.body) return res;
    let seen = 0;
    const limited = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          seen += chunk.byteLength;
          if (seen > maxBytes) ctl.error(new Error(`peer response larger than ${maxBytes} bytes`));
          else ctl.enqueue(chunk);
        },
      }),
    );
    return new Response(limited, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}
