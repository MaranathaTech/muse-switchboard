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

export class QueueFullError extends Error {}

export class TaskStore {
  private readonly tasks = new Map<string, Task>();
  private readonly queue: string[] = [];
  private running = 0;
  private readonly events = new EventEmitter();

  constructor(private readonly opts: { maxConcurrent: number; maxHistory: number; maxQueued?: number }) {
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
    let outcome: TaskOutcome;
    try {
      outcome = await task.spec.run(task.controller.signal);
    } catch (err) {
      outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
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
