import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { laneFor, type Lane } from "../providers/catalog.js";
import type { AttemptFailure, AttemptResult } from "../providers/command.js";
import type { Browser, Mode, ProviderSpec, Tier } from "../providers/types.js";
import type { RouteRequest } from "../router/router.js";
import { log } from "../shared/logger.js";
import { VERSION } from "../shared/version.js";
import type { PeerConfig } from "./store.js";

export interface PeerCaller {
  call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: unknown }>;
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
}

const STALE_MS = 3 * 60_000;
const POLL_WAIT_SECONDS = 50;
const FAILURES: ReadonlySet<string> = new Set(["quota", "auth", "unsupported", "error", "unavailable", "timeout", "aborted"]);

/** Other switchboards this hub can send work to, seen through their own MCP tools. */
export class Fleet {
  private states = new Map<string, PeerState>();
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
          state.status = r.body as RemoteStatus;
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
    for (const s of this.states.values()) {
      const status = this.live(s);
      if (!status) continue;
      const allowed = new Set(status.machine.browsers ?? []);
      for (const p of status.providers) {
        if (!p.installed || !p.readyNow) continue;
        const spec = remoteSpec(p, s.peer.name, allowed);
        const models = p.lanes.filter((l) => l.readyForAsk).map((l) => ({ model: l.lane.slice(p.id.length + 1), quality: l.quality }));
        const targets = models.length || !p.lanes.length ? models : null;
        if (targets === null) continue;
        spec.modelQuality = Object.fromEntries(models.map((m) => [m.model, m.quality]));
        for (const t of targets.length ? targets : [{ model: undefined }]) {
          const lane = laneFor(spec, t.model);
          const shared = p.quotaScope === "lane" && t.model ? `${p.id}:${t.model}` : p.id;
          const perMachine = p.tier === "local" || s.peer.separateAccounts;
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
    args.wait_seconds = wait;
    let taskId: string | undefined;
    try {
      let r = await caller.call(req.mode === "ask" ? "ask" : "delegate", args);
      if (r.isError) return refused(state.peer.name, r.body);
      let view = r.body as TaskLike;
      taskId = view.task_id ?? view.id;
      while (!view.outcome) {
        if (signal.aborted) throw new Error("aborted");
        if (!taskId) return { ok: false, failure: "error", error: `${state.peer.name} returned no task id` };
        r = await caller.call("get_task", { task_id: taskId, wait_seconds: wait });
        if (r.isError) return refused(state.peer.name, r.body);
        view = r.body as TaskLike;
        if (signal.aborted) throw new Error("aborted");
      }
      return fromOutcome(state.peer.name, view.outcome);
    } catch (err) {
      if (signal.aborted) {
        if (taskId) await caller.call("cancel_task", { task_id: taskId }).catch(() => undefined);
        return { ok: false, failure: "aborted", error: `${state.peer.name}: canceled` };
      }
      return { ok: false, failure: "unavailable", error: `${state.peer.name}: ${(err as Error).message.split("\n")[0]}` };
    }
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
    priority: p.priority,
    enabled: true,
    promptVia: "stdin",
    parser: "text",
    modes,
    browser: Object.keys(browser).length ? browser : undefined,
    quotaScope: p.quotaScope,
    cooldownSeconds: 600,
    quality: p.quality,
    login: "",
    install: "",
  };
}

function refused(peer: string, body: unknown): AttemptResult {
  const error = (body as { error?: string })?.error ?? JSON.stringify(body).slice(0, 300);
  return { ok: false, failure: "unsupported", error: `${peer}: ${error}` };
}

function fromOutcome(peer: string, o: NonNullable<TaskLike["outcome"]>): AttemptResult {
  if (o.ok) return { ok: true, text: o.text, ...(o.sessionId ? { sessionId: o.sessionId } : {}) };
  const last = o.attempts?.at(-1)?.outcome;
  const failure = (last && FAILURES.has(last) ? last : "error") as AttemptFailure;
  return { ok: false, failure, error: `${peer}: ${o.error ?? "failed"}` };
}

/** One MCP request per call: workers run stateless servers, like the hub. */
function httpPeer(peer: PeerConfig): PeerCaller {
  return {
    async call(name, args) {
      const client = new Client({ name: "muse-switchboard-hub", version: VERSION });
      const transport = new StreamableHTTPClientTransport(new URL(peer.url), {
        requestInit: { headers: { authorization: `Bearer ${peer.token}` } },
      });
      await client.connect(transport);
      try {
        const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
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
