import type { Ledger } from "../ledger/ledger.js";
import { log } from "../shared/logger.js";
import { laneFor, type Lane } from "../providers/catalog.js";
import type { AttemptFailure, AttemptResult } from "../providers/command.js";
import type { Browser, Mode, Tier } from "../providers/types.js";
import { laneQuality } from "./quality.js";
import type { Semaphore } from "../shared/limits.js";

/** best_fit: strongest model for the task first, cheaper tier on ties. free_first: cheapest tier first, fit within a tier. */
export type Strategy = "best_fit" | "free_first";
export const STRATEGIES: readonly Strategy[] = ["best_fit", "free_first"];

const NEUTRAL_FIT = 5;

/** "claude@mac" -> "claude": a fleet lane counts as its provider for write permissions. */
const baseId = (id: string) => (id.includes("@") ? id.slice(0, id.lastIndexOf("@")) : id);

/** How well a provider suits the task: mean of its per-tag scores, falling back to its default score. */
export function fitScore(quality: Record<string, number>, task: string[] | undefined): number {
  const fallback = quality.default ?? NEUTRAL_FIT;
  if (!task?.length) return fallback;
  return task.reduce((sum, tag) => sum + (quality[tag] ?? fallback), 0) / task.length;
}

export interface RouteRequest {
  mode: Mode;
  prompt: string;
  cwd: string;
  provider?: string;
  model?: string;
  /** Task tags used to score fit, e.g. ["code"] or ["research", "long-context"]. */
  task?: string[];
  /** Overrides the switchboard's current default strategy for this request. */
  strategy?: Strategy;
  exclude?: string[];
  /** Fleet: run only on this machine ("" = this hub). Unset: anywhere. */
  machine?: string;
  /** The cwd to send to a fleet peer for delegate (the peer resolves it against its own roots). */
  remoteCwd?: string;
  /** Drive a browser: only providers with browser args for this mode qualify. */
  browser?: Browser;
  /** When set, only these providers may take the request. */
  onlyProviders?: string[];
  sessionId?: string;
  /** What a conversation task needs to know while an attempt runs, to take follow-up messages. */
  hooks?: TurnHooks;
}

export interface TurnHooks {
  /** The running attempt's session id, as soon as it is known (picked up front or streamed). */
  session?(id: string): void;
  /** A fleet attempt's task on its worker; undefined once the attempt ends. */
  remoteTask?(task: { peer: string; taskId: string } | undefined): void;
  /** Every view of that remote task, to mirror forwarded messages. */
  remoteView?(view: { messages?: unknown }): void;
}

/** What a running route reports: each attempt start, each failover, and waits for a process slot. */
export interface RouteProgress {
  step: "trying" | "failed-over" | "waiting-for-slot";
  lane: string;
  attempt: number;
  attempts: { lane: string; outcome: AttemptLog["outcome"] }[];
  startedAt: string;
}

export interface AttemptLog {
  lane: string;
  outcome: "ok" | AttemptFailure;
  error?: string;
}

export interface RouteResult {
  ok: boolean;
  text?: string;
  provider?: string;
  model?: string;
  sessionId?: string;
  costUsd?: number;
  durationMs: number;
  attempts: AttemptLog[];
  error?: string;
  /** The last failed attempt's retry hint, so a hub in front of this switchboard cools the right time. */
  retryAfterMs?: number;
}

export type Invoke = (lane: Lane, req: RouteRequest, signal: AbortSignal) => Promise<AttemptResult>;

export interface RouterOptions {
  lanes: () => Lane[];
  ledger: Ledger;
  invoke: Invoke;
  tierOrder: Tier[];
  maxAttempts: number;
  /** Current default strategy; a function so it can be changed at runtime. */
  strategy: () => Strategy;
  /** Per-task ordered provider lists (task tag -> provider ids) that rank ahead of everything else. */
  taskPriority?: () => Record<string, string[]>;
  /** Per-attempt limit so one hung lane cannot eat the whole task budget. Modes without a value have none. */
  attemptTimeoutMs?: Partial<Record<Mode, number>>;
  /** Limits local CLI processes across all tasks (fanout included); fleet lanes run on their worker. */
  slots?: Semaphore;
  /** A write attempt's working tree before and after; equal means the agent changed nothing. */
  treeFingerprint?: (cwd: string) => Promise<string | undefined>;
  now?: () => number;
}

const AUTH_COOLDOWN_MS = 60 * 60_000;
const UNAVAILABLE_COOLDOWN_MS = 10 * 60_000;
const TIMEOUT_COOLDOWN_MS = 30 * 60_000;
const UNSUPPORTED_COOLDOWN_MS = 24 * 60 * 60_000;
const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

function formatMs(ms: number): string {
  const min = Math.ceil(ms / 60_000);
  return min >= 120 ? `${Math.round(min / 60)}h` : `${min}m`;
}

export class Router {
  private readonly now: () => number;

  constructor(private readonly opts: RouterOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Why a lane cannot take a request right now, or undefined if it can. */
  private blocked(lane: Lane): string | undefined {
    const { ledger } = this.opts;
    const cooling = Math.max(ledger.cooldownRemainingMs(lane.quotaKey), ledger.cooldownRemainingMs(lane.provider.id));
    if (cooling > 0) return `cooling down for ${formatMs(cooling)}`;
    const limit = ledger.limitHit(lane.quotaKey, lane.provider.limits);
    return limit ? `${limit} limit reached` : undefined;
  }

  plan(req: RouteRequest): { lanes: Lane[]; skipped: { lane: string; reason: string }[] } {
    const skipped: { lane: string; reason: string }[] = [];
    const candidates: Lane[] = [];
    for (let lane of this.opts.lanes()) {
      const p = lane.provider;
      if (req.browser ? !p.browser?.[req.browser]?.[req.mode] : !p.modes[req.mode]) continue;
      // With a machine pinned, "claude" means that machine's claude lane ("claude@<machine>").
      if (req.provider && p.id !== req.provider && !(req.machine && !req.provider.includes("@") && baseId(p.id) === req.provider)) continue;
      if (req.exclude?.includes(p.id)) continue;
      if (req.onlyProviders && !req.onlyProviders.includes(baseId(p.id))) continue;
      if (req.machine !== undefined && (lane.peer ?? "") !== req.machine) continue;
      if (req.sessionId && !p.resumeArgs) continue;
      if (req.model) {
        if (lane.model && lane.model !== req.model) continue;
        if (!lane.model) lane = laneFor(p, req.model);
      }
      const reason = this.blocked(lane);
      if (reason) skipped.push({ lane: lane.key, reason });
      else candidates.push(lane);
    }

    const tierRank = (l: Lane) => {
      const i = this.opts.tierOrder.indexOf(l.provider.tier);
      return i === -1 ? this.opts.tierOrder.length : i;
    };
    const fit = (l: Lane) => fitScore(laneQuality(l.provider, l.model), req.task);
    const tp = this.opts.taskPriority?.() ?? {};
    const listed = (req.task ?? []).map((t) => (Object.hasOwn(tp, t) ? tp[t] : undefined)).find((l) => Array.isArray(l) && l.length);
    const healthPenalty = (l: Lane) => (this.opts.ledger.lastFailed(l.key) ? 1 : 0);
    // A listed provider whose last attempt failed drops behind every healthy one, so a saved order can
    // never pin all work to a broken provider.
    const listRank = (l: Lane) => {
      if (!listed) return 0;
      const i = listed.indexOf(l.provider.id);
      if (i === -1) return listed.length;
      return healthPenalty(l) ? listed.length + 1 : i;
    };
    const byTier = (x: Lane, y: Lane) => tierRank(x) - tierRank(y);
    const byFit = (x: Lane, y: Lane) => fit(y) - fit(x);
    const [first, second] = (req.strategy ?? this.opts.strategy()) === "best_fit" ? [byFit, byTier] : [byTier, byFit];
    candidates.sort(
      (x, y) =>
        listRank(x) - listRank(y) ||
        first(x, y) ||
        second(x, y) ||
        x.provider.priority - y.provider.priority ||
        healthPenalty(x) - healthPenalty(y) ||
        this.opts.ledger.lastUsedAt(x.key) - this.opts.ledger.lastUsedAt(y.key),
    );
    return { lanes: candidates, skipped };
  }

  async run(req: RouteRequest, signal: AbortSignal, onProgress?: (p: RouteProgress) => void): Promise<RouteResult> {
    const started = this.now();
    const { ledger, maxAttempts } = this.opts;
    const { lanes, skipped } = this.plan(req);
    const attempts: AttemptLog[] = [];
    const done = (r: Omit<RouteResult, "durationMs" | "attempts">): RouteResult => ({
      ...r,
      durationMs: this.now() - started,
      attempts,
    });

    if (lanes.length === 0) {
      const why = skipped.map((s) => `${s.lane}: ${s.reason}`).join("; ");
      return done({ ok: false, error: `No provider is available for ${req.mode} mode${why ? ` (${why})` : ""}` });
    }

    let last: AttemptResult | undefined;
    const report = (step: RouteProgress["step"], lane: Lane) =>
      onProgress?.({
        step,
        lane: lane.key,
        attempt: step === "failed-over" ? attempts.length : attempts.length + 1,
        attempts: attempts.map(({ lane: l, outcome }) => ({ lane: l, outcome })),
        startedAt: new Date(this.now()).toISOString(),
      });
    for (const [index, lane] of lanes.entries()) {
      if (attempts.length >= maxAttempts) break;
      // An earlier failure in this run may have cooled down a bucket this lane shares.
      if (this.blocked(lane)) continue;
      report("trying", lane);

      ledger.recordStart(lane.key);
      if (lane.quotaKey !== lane.key) ledger.recordStart(lane.quotaKey);
      const before = req.mode === "write" && !lane.peer ? await this.fingerprint(req.cwd) : undefined;
      const result = await this.attempt(lane, req, signal, () => report("waiting-for-slot", lane), () => report("trying", lane));
      last = result;

      if (result.ok) {
        ledger.recordSuccess(lane.key);
        attempts.push({ lane: lane.key, outcome: "ok" });
        return done({
          ok: true,
          text: result.text,
          provider: lane.provider.id,
          model: lane.model,
          sessionId: result.sessionId,
          costUsd: result.costUsd,
        });
      }

      const failure = result.failure ?? "error";
      attempts.push({ lane: lane.key, outcome: failure, error: result.error });
      log.warn("provider attempt failed", { lane: lane.key, failure, error: result.error?.slice(0, 300) });
      this.penalize(lane, failure, result);

      if (failure === "aborted") break;
      // A write attempt may already have changed files: never hand the same tree to a second agent unless
      // the first one never started, or the tree is exactly as it was (a 429 before any edit). The cooldown
      // above still routes new tasks elsewhere. An untouched tree fails over like read-only agent mode.
      const untouched = req.mode === "write" && failure !== "unavailable" &&
        (result.treeUntouched === true || (before !== undefined && before === (await this.fingerprint(req.cwd))));
      if (req.mode === "write" && failure !== "unavailable" && !untouched) {
        return done({
          ok: false,
          sessionId: result.sessionId,
          ...(result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : {}),
          error: `${lane.key} failed (${failure}): ${result.error ?? failure}. The working tree may be partly edited by ${lane.provider.id}; check it before delegating again.`,
        });
      }
      if (failure === "error" && req.mode !== "ask") break;
      if (signal.aborted) break;
      if (index < lanes.length - 1 && attempts.length < maxAttempts) report("failed-over", lane);
    }

    if (last?.failure === "aborted" || (last?.failure === "error" && req.mode !== "ask")) {
      return done({ ok: false, error: last.error, sessionId: last.sessionId });
    }
    return done({
      ok: false,
      ...(last?.retryAfterMs ? { retryAfterMs: last.retryAfterMs } : {}),
      error: `All ${attempts.length} attempts failed: ${attempts.map((a) => `${a.lane} (${a.outcome})`).join(", ")}`,
    });
  }

  private async fingerprint(cwd: string): Promise<string | undefined> {
    try {
      return await this.opts.treeFingerprint?.(cwd);
    } catch {
      return undefined;
    }
  }

  private async attempt(lane: Lane, req: RouteRequest, signal: AbortSignal, onWait: () => void, onStart: () => void): Promise<AttemptResult> {
    // Wait for a process slot before the per-attempt timer starts, so queueing never counts as a timeout.
    const slots = lane.peer ? undefined : this.opts.slots;
    const waits = !!slots?.busy;
    if (waits) onWait();
    const release = slots ? await slots.acquire(signal) : () => {};
    if (waits && release) onStart();
    if (!release) return { ok: false, failure: "aborted", error: "canceled while waiting for a free slot" };
    try {
      return await this.timedAttempt(lane, req, signal);
    } finally {
      release();
    }
  }

  private async timedAttempt(lane: Lane, req: RouteRequest, signal: AbortSignal): Promise<AttemptResult> {
    // Browsing takes longer than a plain answer; the task's own timeout still applies.
    // A fleet worker may be queueing the task behind its own work: the hub never times a remote attempt
    // out (that would bench the lane for 30 minutes); the task's own timeout still applies.
    const limit = req.browser || lane.peer ? undefined : this.opts.attemptTimeoutMs?.[req.mode];
    if (!limit) return this.opts.invoke(lane, req, signal);
    const result = await this.opts.invoke(lane, req, AbortSignal.any([signal, AbortSignal.timeout(limit)]));
    if (!result.ok && result.failure === "aborted" && !signal.aborted) {
      return { ok: false, failure: "timeout", error: `${lane.key} gave no answer within ${Math.round(limit / 1000)}s` };
    }
    return result;
  }

  private penalize(lane: Lane, failure: AttemptFailure, result: AttemptResult): void {
    const { ledger } = this.opts;
    const error = result.error ?? failure;
    switch (failure) {
      case "quota": {
        const ms = Math.min(result.retryAfterMs ?? lane.provider.cooldownSeconds * 1000, MAX_COOLDOWN_MS);
        ledger.recordFailure(lane.quotaKey, "quota", error, ms);
        if (lane.quotaKey !== lane.key) ledger.recordFailure(lane.key, "quota", error);
        return;
      }
      case "auth":
        ledger.recordFailure(lane.provider.id, "auth", error, AUTH_COOLDOWN_MS);
        return;
      case "unavailable":
        ledger.recordFailure(lane.provider.id, "error", error, UNAVAILABLE_COOLDOWN_MS);
        return;
      case "unsupported":
        ledger.recordFailure(lane.key, "unsupported", error, UNSUPPORTED_COOLDOWN_MS);
        return;
      case "timeout":
        ledger.recordFailure(lane.key, "error", error, TIMEOUT_COOLDOWN_MS);
        return;
      case "error":
        ledger.recordFailure(lane.key, "error", error);
        return;
      case "aborted":
        return;
    }
  }
}
