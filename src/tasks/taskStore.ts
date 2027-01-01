import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

/** Any JSON-serializable result; only `ok` and `error` are interpreted by the store. */
export interface TaskOutcome {
  ok: boolean;
  error?: string;
}

export interface TaskSpec {
  kind: string;
  summary: string;
  timeoutMs: number;
  run: (signal: AbortSignal) => Promise<TaskOutcome>;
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
}

interface Task extends TaskView {
  spec: TaskSpec;
  controller: AbortController;
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["succeeded", "failed", "canceled"]);
export const isTerminal = (s: TaskStatus) => TERMINAL.has(s);

/** In-memory queue with bounded concurrency, timeouts, cancellation and long-poll waits. */
const DEFAULT_MAX_QUEUED = 100;
const ABORT_GRACE_MS = 10_000;

export class QueueFullError extends Error {}

export class TaskStore {
  private readonly tasks = new Map<string, Task>();
  private readonly queue: string[] = [];
  private running = 0;
  private readonly events = new EventEmitter();

  constructor(private readonly opts: { maxConcurrent: number; maxHistory: number; maxQueued?: number; abortGraceMs?: number }) {
    this.events.setMaxListeners(0);
  }

  create(spec: TaskSpec): TaskView {
    const maxQueued = this.opts.maxQueued ?? DEFAULT_MAX_QUEUED;
    if (this.queue.length >= maxQueued) throw new QueueFullError(`The task queue is full (${maxQueued} waiting); try again when some finish`);
    const task: Task = {
      id: randomUUID(),
      kind: spec.kind,
      status: "queued",
      summary: spec.summary.slice(0, 200),
      createdAt: new Date().toISOString(),
      spec,
      controller: new AbortController(),
    };
    this.tasks.set(task.id, task);
    this.queue.push(task.id);
    this.prune();
    this.pump();
    return view(task);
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
      task.controller.abort("canceled");
    }
    return view(task);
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

  private pump(): void {
    while (this.running < this.opts.maxConcurrent && this.queue.length > 0) {
      void this.start(this.tasks.get(this.queue.shift()!)!);
    }
  }

  private async start(task: Task): Promise<void> {
    this.running++;
    task.status = "running";
    task.startedAt = new Date().toISOString();
    const timer = setTimeout(
      () => task.controller.abort(`timed out after ${Math.round(task.spec.timeoutMs / 1000)}s`),
      task.spec.timeoutMs,
    );
    // A run that ignores its abort must not hold a slot forever: after a grace period it is abandoned.
    const signal = task.controller.signal;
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
      run = task.spec.run(signal).catch(failed);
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
    const canceled = task.controller.signal.reason === "canceled";
    this.finish(task, canceled ? "canceled" : outcome.ok ? "succeeded" : "failed", outcome);
    this.pump();
  }

  private finish(task: Task, status: TaskStatus, outcome: TaskOutcome): void {
    task.status = status;
    task.finishedAt = new Date().toISOString();
    task.outcome = outcome;
    this.events.emit(task.id);
  }

  private prune(): void {
    const finished = [...this.tasks.values()].filter((t) => isTerminal(t.status));
    for (const t of finished.slice(0, Math.max(0, finished.length - this.opts.maxHistory))) this.tasks.delete(t.id);
  }
}

function view(task: Task): TaskView {
  const { spec: _spec, controller: _controller, ...rest } = task;
  return { ...rest };
}
