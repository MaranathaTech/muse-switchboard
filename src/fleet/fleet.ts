import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { laneFor, type Lane } from "../providers/catalog.js";
import type { AttemptFailure, AttemptResult } from "../providers/command.js";
import type { Browser, Mode, ProviderSpec, Tier } from "../providers/types.js";
import type { RouteRequest } from "../router/router.js";
import { z } from "zod";
import { capText } from "../shared/limits.js";
import { log } from "../shared/logger.js";
import { VERSION } from "../shared/version.js";
import type { PeerConfig } from "./store.js";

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
const scores = z.record(z.string(), z.number());
/** What a worker's switchboard_providers must look like; anything else drops the worker, never the hub. */
const statusSchema = z.object({
  machine: z.object({
    name: z.string(),
    version: z.string(),
    capacity: z.object({ running: z.number(), queued: z.number(), max: z.number() }),
    browsers: z.array(z.enum(["headless", "chrome"])).optional(),
  }),
  providers: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
      tier: z.enum(["free", "subscription", "local"]),
      installed: z.boolean(),
      readyNow: z.boolean(),
      canWrite: z.boolean(),
      modes: z.array(z.enum(MODES)),
      browsers: z.record(z.string(), z.array(z.enum(MODES))).default({}),
      priority: z.number(),
      quotaScope: z.enum(["provider", "lane"]),
      quality: scores,
      lanes: z.array(z.object({ lane: z.string(), readyForAsk: z.boolean(), quality: scores })).default([]),
    }),
  ),
});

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
}

const STALE_MS = 3 * 60_000;
const CANCEL_ALL_CAP_MS = 3_000;
const SESSION_ID = /^(?!-)[A-Za-z0-9_-]{1,100}$/;
const POLL_WAIT_SECONDS = 50;
const FAILURES: ReadonlySet<string> = new Set(["quota", "auth", "unsupported", "error", "unavailable", "timeout", "aborted"]);

/** Other switchboards this hub can send work to, seen through their own MCP tools. */
export class Fleet {
  private states = new Map<string, PeerState>();
  /** Remote tasks this hub is waiting on, so shutdown can cancel them. */
  private readonly remoteTasks = new Map<symbol, { caller: PeerCaller; taskId: string }>();
  private readonly now: () => number;

  constructor(private readonly opts: FleetOptions) {
    this.now = opts.now ?? Date.now;
  }

  private client(peer: PeerConfig): PeerCaller {
    return (this.opts.client ?? httpPeer)(peer);
  }

  async refresh(): Promise<void> {
    const peers = await this.opts.peers();
    const next = new Map<string, PeerState>();
    await Promise.all(
      peers.map(async (peer) => {
        const state: PeerState = { peer, ...this.states.get(peer.name), };
        state.peer = peer;
        try {
          const r = await this.client(peer).call("switchboard_providers", {});
          if (r.isError) throw new Error(JSON.stringify(r.body).slice(0, 200));
          const parsed = statusSchema.safeParse(r.body);
          if (!parsed.success) throw new Error(`invalid status from ${peer.name}: ${parsed.error.issues[0]?.message ?? "bad shape"}`);
          state.status = parsed.data as RemoteStatus;
          state.checkedAt = this.now();
          state.error = undefined;
        } catch (err) {
          state.status = undefined;
          state.error = (err as Error).message.split("\n")[0].slice(0, 300);
          log.warn("fleet peer unreachable", { peer: peer.name, error: state.error });
        }
        next.set(peer.name, state);
      }),
    );
    this.states = next;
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
      error: s.error,
    }));
  }

  async projects() {
    return Promise.all(
      [...this.states.values()].filter((s) => s.status).map(async (s) => {
        try {
          const r = await this.client(s.peer).call("list_projects", {});
          return { machine: s.peer.name, ...(r.body as object) };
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
      if (r.isError) return refused(state.peer.name, r.body);
      let view = r.body as TaskLike;
      taskId = view.task_id ?? view.id;
      if (taskId) this.remoteTasks.set(handle, { caller, taskId });
      while (!view.outcome) {
        if (signal.aborted) throw new Error("aborted");
        if (!taskId) return { ok: false, failure: "error", error: `${state.peer.name} returned no task id` };
        const asked = Date.now();
        r = await caller.call("get_task", { task_id: taskId, wait_seconds: wait }, signal);
        const gap = (this.opts.minPollMs ?? 1000) - (Date.now() - asked);
        if (gap > 0) await sleep(gap, signal);
        if (r.isError) return refused(state.peer.name, r.body);
        view = r.body as TaskLike;
        if (signal.aborted) throw new Error("aborted");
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
      this.remoteTasks.delete(handle);
    }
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
  outcome?: { ok: boolean; text?: string; error?: string; sessionId?: string; attempts?: { outcome: string }[] };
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
  return { ok: false, failure, error: capText(`${peer}: ${o.error ?? "failed"}`, 20_000) };
}

/** One MCP request per call: workers run stateless servers, like the hub. */
function httpPeer(peer: PeerConfig): PeerCaller {
  return {
    async call(name, args, signal) {
      const client = new Client({ name: "muse-switchboard-hub", version: VERSION });
      const transport = new StreamableHTTPClientTransport(new URL(peer.url), {
        requestInit: { headers: { authorization: `Bearer ${peer.token}` } },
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
