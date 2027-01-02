import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { log } from "../shared/logger.js";
import { redactSecrets } from "../shared/redact.js";

export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

/** Any JSON-serializable result; only `ok` and `error` are interpreted by the store. */
export interface TaskOutcome {
  ok: boolean;
  error?: string;
}

/** The latest thing a running task reported, for example which provider it is trying. */
export type TaskProgress = Record<string, unknown>;

export interface TaskSpec {
  kind: string;
  summary: string;
  timeoutMs: number;
  run: (signal: AbortSignal, report: (progress: TaskProgress) => void) => Promise<TaskOutcome>;
}

export interface TaskView {
  id: string;
  kind: string;
  status: TaskStatus;
  summary: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  outcome?: TaskOutcome;
  /** The latest progress report plus elapsedMs since the task started. */
  progress?: TaskProgress & { elapsedMs: number };
  updatedAt: string;
  /** Bumped on every change; the cursor for task_updates. */
  seq: number;
  /** Reloaded after a restart from a saved digest, so long answers may be cut. Full results do not survive restarts. */
  truncatedOnRestart?: boolean;
}

interface Task extends Omit<TaskView, "progress"> {
  progress?: TaskProgress;
  /** Absent for tasks loaded from disk after a restart. */
  spec?: TaskSpec;
  controller?: AbortController;
}

export const INTERRUPTED_ERROR = "interrupted: the switchboard restarted (update or restart) before this task finished; run it again";

const savedTask = z.object({
  id: z.string().min(1),
  kind: z.string(),
  status: z.enum(["queued", "running", "succeeded", "failed", "canceled"]),
  summary: z.string(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  seq: z.number().int().nonnegative(),
  progress: z.record(z.string(), z.unknown()).optional(),
  outcome: z.object({ ok: z.boolean(), error: z.string().optional() }).passthrough().optional(),
  truncatedOnRestart: z.boolean().optional(),
  digested: z.boolean().optional(),
});

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["succeeded", "failed", "canceled"]);
export const isTerminal = (s: TaskStatus) => TERMINAL.has(s);

/** In-memory queue with bounded concurrency, timeouts, cancellation and long-poll waits. */
const DEFAULT_MAX_QUEUED = 100;
const ABORT_GRACE_MS = 10_000;
/** Each saved answer keeps this much text; full answers stay in memory until a restart. */
const SAVED_TEXT_CHARS = 64 * 1024;
const DEFAULT_MAX_SAVED_BYTES = 20_000_000;

export class QueueFullError extends Error {}

export class TaskStore {
  private readonly tasks = new Map<string, Task>();
  private readonly queue: string[] = [];
  private running = 0;
  private readonly events = new EventEmitter();

  private seq = 0;
  private writing: Promise<void> | undefined;
  private dirty = false;
  private tmpCounter = 0;

  constructor(
    private readonly opts: {
      /** A number, or a function read on every scheduling pass (so fleet capacity can raise it). */
      maxConcurrent: number | (() => number);
      maxHistory: number;
      maxQueued?: number;
      abortGraceMs?: number;
      file?: string;
      /** Cap on the saved file; the oldest tasks lose their answer text first. */
      maxSavedBytes?: number;
      /** Test seam: called after each write of the tasks file. */
      onSaved?: () => void;
    },
  ) {
    this.events.setMaxListeners(0);
  }

  /** Loads tasks saved before a restart; tasks that were still queued or running are reported as interrupted. */
  async load(): Promise<void> {
    if (!this.opts.file) return;
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.opts.file, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log.warn("tasks file unreadable; starting empty", { error: String(err) });
      return;
    }
    const data = (raw && typeof raw === "object" ? raw : {}) as { seq?: unknown; tasks?: unknown };
    const entries = Array.isArray(data.tasks) ? data.tasks : [];
    let dropped = 0;
    const interrupted: Task[] = [];
    for (const entry of entries) {
      const parsed = savedTask.safeParse(entry);
      if (!parsed.success) {
        dropped++;
        continue;
      }
      const { digested, ...saved } = parsed.data;
      const t: Task = { ...saved, updatedAt: saved.updatedAt ?? saved.createdAt } as Task;
      if (digested || saved.truncatedOnRestart) t.truncatedOnRestart = true;
      this.seq = Math.max(this.seq, t.seq);
      if (!isTerminal(t.status)) {
        t.status = "failed";
        t.finishedAt = new Date().toISOString();
        t.outcome = { ok: false, error: INTERRUPTED_ERROR };
        t.progress = undefined;
        interrupted.push(t);
      }
      this.tasks.set(t.id, t);
    }
    if (typeof data.seq === "number" && Number.isFinite(data.seq)) this.seq = Math.max(this.seq, Math.floor(data.seq));
    // Progress bumps are not saved, so a crash can lose the latest seq. Cursors are time-based (see
    // bump): starting one millisecond's worth of seqs above the clock keeps every new seq above any
    // cursor handed out before, even if the restart lands in the same millisecond as the crash.
    this.seq = Math.max(this.seq, clockSeq() + 1000);
    if (dropped) log.warn("dropped malformed entries from the tasks file", { dropped });
    // Newly interrupted tasks get fresh seqs, so task_updates reports them after the restart.
    for (const t of interrupted) this.bump(t, false);
    if (interrupted.length) void this.save();
  }

  /** Resolves once every pending save has been written. */
  async flush(): Promise<void> {
    while (this.writing) await this.writing;
  }

  /** Tasks changed after `since` (all held tasks when omitted), oldest change first. */
  updates(since?: number, limit = 50): { cursor: number; tasks: TaskView[]; reset?: true } {
    // A cursor from the future (another store, a lost tasks file) can never match anything: start over.
    if (since !== undefined && since > this.seq) {
      const held = [...this.tasks.values()].sort((a, b) => a.seq - b.seq).slice(0, Math.max(1, limit));
      return { cursor: this.seq, tasks: held.map(view), reset: true };
    }
    const all = [...this.tasks.values()].filter((t) => since === undefined || t.seq > since).sort((a, b) => a.seq - b.seq);
    const changed = all.slice(0, Math.max(1, limit));
    // A page cut short by the limit resumes after its last task; a complete one jumps to the current seq.
    const cursor = changed.length < all.length ? changed[changed.length - 1].seq : Math.max(since ?? 0, this.seq);
    return { cursor, tasks: changed.map(view) };
  }

  /** Like updates(), but waits up to `ms` for a change when there is none yet. */
  async waitForChange(since: number | undefined, ms: number, limit = 50): Promise<{ cursor: number; tasks: TaskView[]; reset?: true }> {
    const now = this.updates(since, limit);
    if (now.tasks.length || now.reset || ms <= 0 || since === undefined) return now;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.events.off("change", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.events.on("change", done);
    });
    return this.updates(since, limit);
  }

  private bump(task: Task, persist = true): void {
    // Microseconds since the epoch, or one more than the last: monotonic, and above any seq issued
    // before a restart unless more than 1000 changes happened in one millisecond.
    task.seq = this.seq = Math.max(this.seq + 1, clockSeq());
    task.updatedAt = new Date().toISOString();
    this.events.emit("change");
    if (persist) void this.save();
  }

  /** At most one write runs and at most one more is pending; every write saves the latest state. */
  private save(): Promise<void> {
    if (!this.opts.file) return Promise.resolve();
    this.dirty = true;
    if (!this.writing) {
      this.writing = this.writeWhileDirty().finally(() => {
        this.writing = undefined;
      });
    }
    return this.writing;
  }

  private async writeWhileDirty(): Promise<void> {
    while (this.dirty) {
      this.dirty = false;
      try {
        await this.writeOnce();
        this.opts.onSaved?.();
      } catch (err) {
        log.error("saving tasks failed", { error: String(err) });
      }
    }
  }

  /** Saves digests, not full answers, oldest tasks losing their text first when over the byte cap. */
  private async writeOnce(): Promise<void> {
    const file = this.opts.file!;
    const maxBytes = this.opts.maxSavedBytes ?? DEFAULT_MAX_SAVED_BYTES;
    const entries = [...this.tasks.values()]
      .sort((x, y) => x.seq - y.seq)
      .map(({ spec: _s, controller: _c, ...rest }) => {
        if (!rest.outcome) return rest as Record<string, unknown>;
        const capped = capStrings(rest.outcome, SAVED_TEXT_CHARS);
        return { ...rest, outcome: capped.value, ...(capped.changed ? { digested: true } : {}) } as Record<string, unknown>;
      });
    let json = JSON.stringify({ seq: this.seq, tasks: entries });
    for (let i = 0; i < entries.length && Buffer.byteLength(json) > maxBytes; i++) {
      const outcome = entries[i].outcome as Record<string, unknown> | undefined;
      if (!outcome) continue;
      entries[i] = { ...entries[i], outcome: stripText(outcome), digested: true };
      json = JSON.stringify({ seq: this.seq, tasks: entries });
    }
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${++this.tmpCounter}.tmp`;
    await writeFile(tmp, json, { mode: 0o600 });
    await rename(tmp, file);
  }

  create(spec: TaskSpec): TaskView {
    const maxQueued = this.opts.maxQueued ?? DEFAULT_MAX_QUEUED;
    if (this.queue.length >= maxQueued) throw new QueueFullError(`The task queue is full (${maxQueued} waiting); try again when some finish`);
    const task: Task = {
      id: randomUUID(),
      kind: spec.kind,
      status: "queued",
      summary: redactSecrets(spec.summary.slice(0, 400)).slice(0, 200),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      seq: 0,
      spec,
      controller: new AbortController(),
    };
    this.tasks.set(task.id, task);
    this.queue.push(task.id);
    this.bump(task);
    const created = view(task);
    this.prune();
    this.pump();
    return created;
  }

  get(id: string): TaskView | undefined {
    const task = this.tasks.get(id);
    return task && view(task);
  }

  list(): TaskView[] {
    return [...this.tasks.values()].map(view).reverse();
  }

  stats(): { running: number; queued: number } {
    return { running: this.running, queued: this.queue.length };
  }

  cancel(id: string): TaskView | undefined {
    const task = this.tasks.get(id);
    if (!task) return undefined;
    if (task.status === "queued") {
      this.queue.splice(this.queue.indexOf(id), 1);
      this.finish(task, "canceled", { ok: false, error: "canceled" });
    } else if (task.status === "running") {
      task.controller?.abort("canceled");
    }
    return view(task);
  }

  /** On shutdown: every unfinished task is reported as interrupted (then flush() to save it). */
  interruptAll(): void {
    for (const task of this.tasks.values()) {
      if (isTerminal(task.status)) continue;
      if (task.status === "queued") this.queue.splice(this.queue.indexOf(task.id), 1);
      task.controller?.abort("interrupted");
      this.finish(task, "failed", { ok: false, error: INTERRUPTED_ERROR });
    }
  }

  cancelAll(): void {
    for (const task of this.tasks.values()) if (!isTerminal(task.status)) this.cancel(task.id);
  }

  async waitFor(id: string, ms: number): Promise<TaskView | undefined> {
    const task = this.tasks.get(id);
    if (!task) return undefined;
    if (isTerminal(task.status) || ms <= 0) return view(task);
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.events.off(id, done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.events.on(id, done);
    });
    return this.get(id);
  }

  /** Start queued tasks the current limit allows (after fleet capacity changed). */
  kick(): void {
    this.pump();
  }

  private pump(): void {
    const limit = typeof this.opts.maxConcurrent === "function" ? this.opts.maxConcurrent() : this.opts.maxConcurrent;
    while (this.running < limit && this.queue.length > 0) {
      void this.start(this.tasks.get(this.queue.shift()!)!);
    }
  }

  private async start(task: Task): Promise<void> {
    this.running++;
    task.status = "running";
    task.startedAt = new Date().toISOString();
    this.bump(task);
    const spec = task.spec!;
    const controller = task.controller!;
    const report = (progress: TaskProgress) => {
      if (isTerminal(task.status)) return;
      task.progress = progress;
      this.bump(task, false);
    };
    const timer = setTimeout(
      () => controller.abort(`timed out after ${Math.round(spec.timeoutMs / 1000)}s`),
      spec.timeoutMs,
    );
    // A run that ignores its abort must not hold a slot forever: after a grace period it is abandoned.
    const signal = controller.signal;
    const grace = this.opts.abortGraceMs ?? ABORT_GRACE_MS;
    let graceTimer: NodeJS.Timeout | undefined;
    const abandoned = new Promise<TaskOutcome>((resolve) => {
      const onAbort = () => {
        graceTimer = setTimeout(
          () => resolve({ ok: false, error: `${String(signal.reason)}; it did not stop within ${Math.round(grace / 1000)}s, so its slot was freed` }),
          grace,
        );
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    const failed = (err: unknown): TaskOutcome => ({ ok: false, error: err instanceof Error ? err.message : String(err) });
    let run: Promise<TaskOutcome>;
    try {
      // Started synchronously, so a cancel right after create reaches a run that is already listening.
      run = spec.run(signal, report).catch(failed);
    } catch (err) {
      run = Promise.resolve(failed(err));
    }
    let outcome: TaskOutcome;
    try {
      outcome = await Promise.race([run, abandoned]);
    } finally {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      this.running--;
    }
    const canceled = controller.signal.reason === "canceled";
    this.finish(task, canceled ? "canceled" : outcome.ok ? "succeeded" : "failed", outcome);
    this.pump();
  }

  private finish(task: Task, status: TaskStatus, outcome: TaskOutcome): void {
    if (isTerminal(task.status)) return; // already finished, e.g. interrupted on shutdown
    task.status = status;
    task.finishedAt = new Date().toISOString();
    task.outcome = outcome;
    this.bump(task);
    this.events.emit(task.id);
  }

  private prune(): void {
    const finished = [...this.tasks.values()].filter((t) => isTerminal(t.status));
    for (const t of finished.slice(0, Math.max(0, finished.length - this.opts.maxHistory))) this.tasks.delete(t.id);
  }
}

/** Time-based cursor floor: microseconds since the epoch (safe for integers until the year 2255). */
const clockSeq = () => Date.now() * 1000;

/** Deep copy with every string cut to `max` characters; reports whether anything was cut. */
function capStrings(value: unknown, max: number): { value: unknown; changed: boolean } {
  let changed = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v.length <= max) return v;
      changed = true;
      return `${v.slice(0, max)}\n[cut to ${max} characters when saved]`;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value), changed };
}

/** An outcome without its answer text (top-level text and each answer's text). */
function stripText(outcome: Record<string, unknown>): Record<string, unknown> {
  const { text: _t, answers, ...rest } = outcome;
  return Array.isArray(answers)
    ? { ...rest, answers: answers.map((a) => (a && typeof a === "object" ? (({ text: _x, ...r }) => r)(a as Record<string, unknown>) : a)) }
    : rest;
}

function view(task: Task): TaskView {
  const { spec: _spec, controller: _controller, progress, ...rest } = task;
  if (!progress) return { ...rest };
  const since = Date.parse(task.startedAt ?? task.createdAt);
  const end = task.finishedAt ? Date.parse(task.finishedAt) : Date.now();
  return { ...rest, progress: { ...progress, elapsedMs: Math.max(0, end - since) } };
}
