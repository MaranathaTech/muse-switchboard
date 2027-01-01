import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { STRATEGIES, type Strategy } from "./router/router.js";
import { log } from "./shared/logger.js";

export const MAX_TASK_PRIORITIES = 50;

export interface RoutingSettings {
  strategy: Strategy;
  /** Task tag -> provider ids to try first, in order. */
  taskPriority: Record<string, string[]>;
  updatedAt?: string;
}

const isPriority = (v: unknown): v is Record<string, string[]> =>
  !!v && typeof v === "object" && !Array.isArray(v) &&
  Object.values(v).every((l) => Array.isArray(l) && l.every((x) => typeof x === "string"));

/** Routing settings Muse can change at runtime; persisted so they survive restarts. */
export class SettingsStore {
  private current: RoutingSettings;
  private saving: Promise<unknown> = Promise.resolve();
  private tmpCounter = 0;

  constructor(
    private readonly file: string,
    defaults: RoutingSettings,
  ) {
    this.current = { ...defaults, taskPriority: { ...defaults.taskPriority } };
  }

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, "utf8")) as Partial<RoutingSettings>;
      if (saved.strategy && STRATEGIES.includes(saved.strategy)) this.current.strategy = saved.strategy;
      if (isPriority(saved.taskPriority)) this.current.taskPriority = saved.taskPriority;
      this.current.updatedAt = saved.updatedAt;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn("settings unreadable; using defaults", { file: this.file, error: String(err) });
      }
    }
  }

  get(): RoutingSettings {
    return { ...this.current, taskPriority: { ...this.current.taskPriority } };
  }

  async setStrategy(strategy: Strategy): Promise<RoutingSettings> {
    this.current.strategy = strategy;
    log.info("routing strategy changed", { strategy });
    return this.save();
  }

  /** An empty list removes the task's priority. */
  async setTaskPriority(task: string, providers: string[]): Promise<RoutingSettings> {
    const next = { ...this.current.taskPriority };
    if (providers.length && !Object.hasOwn(next, task) && Object.keys(next).length >= MAX_TASK_PRIORITIES) {
      throw new Error(`At most ${MAX_TASK_PRIORITIES} task priorities; clear one first`);
    }
    if (providers.length) next[task] = [...new Set(providers)];
    else delete next[task];
    this.current.taskPriority = next;
    log.info("task priority changed", { task, providers });
    return this.save();
  }

  /** Saves are serialized, each through its own temp file, and always write the latest state. */
  private save(): Promise<RoutingSettings> {
    this.current.updatedAt = new Date().toISOString();
    const next = this.saving.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.${++this.tmpCounter}.tmp`;
      await writeFile(tmp, JSON.stringify(this.current), { mode: 0o600 });
      await rename(tmp, this.file);
      return this.get();
    });
    this.saving = next.catch(() => undefined);
    return next;
  }
}
