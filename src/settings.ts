import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { STRATEGIES, type Strategy } from "./router/router.js";
import { log } from "./shared/logger.js";

export const MAX_TASK_PRIORITIES = 50;
export const MAX_PRIORITY_PROVIDERS = 20;
/** The task tags and provider ids set_routing accepts; a loaded file is held to the same rules. */
export const TASK_TAG = /^[a-z0-9-]{1,40}$/;
export const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,31}(@[a-z0-9][a-z0-9-]{0,39})?$/;

export interface RoutingSettings {
  strategy: Strategy;
  /** Task tag -> provider ids to try first, in order. */
  taskPriority: Record<string, string[]>;
  updatedAt?: string;
}

/** Only what set_routing could have saved: valid tags and ids, at most 20 providers each and 50 tasks. */
function cleanPriority(v: unknown): { priority: Record<string, string[]>; dropped: number } {
  const priority: Record<string, string[]> = {};
  let dropped = 0;
  if (!v || typeof v !== "object" || Array.isArray(v)) return { priority, dropped };
  for (const [task, list] of Object.entries(v)) {
    const ids = Array.isArray(list) ? [...new Set(list.filter((x): x is string => typeof x === "string" && PROVIDER_ID.test(x)))].slice(0, MAX_PRIORITY_PROVIDERS) : [];
    if (!TASK_TAG.test(task) || !ids.length || Object.keys(priority).length >= MAX_TASK_PRIORITIES) {
      dropped++;
      continue;
    }
    if (!Array.isArray(list) || ids.length !== list.length) dropped++;
    priority[task] = ids;
  }
  return { priority, dropped };
}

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
      const raw: unknown = JSON.parse(await readFile(this.file, "utf8"));
      const saved = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Partial<Record<keyof RoutingSettings, unknown>>;
      if (typeof saved.strategy === "string" && (STRATEGIES as readonly string[]).includes(saved.strategy)) this.current.strategy = saved.strategy as Strategy;
      if (saved.taskPriority !== undefined) {
        const { priority, dropped } = cleanPriority(saved.taskPriority);
        this.current.taskPriority = priority;
        if (dropped) log.warn("settings: dropped task priority entries set_routing would not accept", { file: this.file, dropped });
      }
      if (typeof saved.updatedAt === "string") this.current.updatedAt = saved.updatedAt;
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
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${++this.tmpCounter}.tmp`;
      await writeFile(tmp, JSON.stringify(this.current), { mode: 0o600 });
      await rename(tmp, this.file);
      return this.get();
    });
    this.saving = next.catch(() => undefined);
    return next;
  }
}
