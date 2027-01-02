import type { AppConfig } from "./config.js";
import type { Ledger } from "./ledger/ledger.js";
import { MEMORY_SOURCES, type MemoryIndex, type MemorySource } from "./memories/memories.js";
import type { Catalog } from "./providers/catalog.js";
import type { Browser, Mode } from "./providers/types.js";
import { laneQuality } from "./router/quality.js";
import type { RouteRequest, Router, Strategy } from "./router/router.js";
import { MAX_TASK_PRIORITIES, type SettingsStore } from "./settings.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { listProjects, resolveWorkdir } from "./shared/paths.js";
import { APP_DIR, VERSION } from "./shared/version.js";
import { MessageError, QueueFullError, type MessageMode, type TaskStore, type TaskView } from "./tasks/taskStore.js";
import { conversation } from "./conversation.js";
import type { Updater } from "./update/update.js";
import type { Fleet } from "./fleet/fleet.js";

export class RequestError extends Error {}


export interface AskInput {
  prompt: string;
  provider?: string;
  model?: string;
  task?: string[];
  strategy?: Strategy;
  exclude?: string[];
  browser?: Browser;
  /** Fleet machine to run on (see list_projects); unset: any machine for ask, this hub for delegate. */
  machine?: string;
}

export interface DelegateInput extends AskInput {
  cwd?: string;
  /** Unset: write where this switchboard allows it, else the read-only agent mode. */
  mode?: Exclude<Mode, "ask">;
  sessionId?: string;
}

export interface FanoutInput {
  prompt: string;
  count: number;
  providers?: string[];
  task?: string[];
  strategy?: Strategy;
}

type SwitchboardConfig = Pick<AppConfig, "roots" | "writeProviders" | "memorySources" | "browsers" | "machineName" | "maxConcurrent" | "askTimeoutMs" | "taskTimeoutMs"> & {
  /** Empty directory that ask/fanout run in, so tool-capable CLIs see no project files. */
  scratchDir: string;
};

export class Switchboard {
  constructor(
    private readonly config: SwitchboardConfig,
    private readonly catalog: Catalog,
    private readonly ledger: Ledger,
    private readonly router: Router,
    private readonly settings: SettingsStore,
    readonly tasks: TaskStore,
    private readonly memoryIndex: MemoryIndex,
    private readonly updater: Updater,
    private readonly fleet: Fleet,
  ) {}

  routing() {
    const { strategy, taskPriority, updatedAt } = this.settings.get();
    return {
      strategy,
      taskPriority,
      updatedAt,
      meaning:
        strategy === "best_fit"
          ? "Best model for the task first (cheaper tier wins ties); on quota exhaustion, fail over to the next best fit."
          : "Free tiers first, then subscriptions, then local; best fit for the task within each tier.",
    };
  }

  async setRouting(change: { strategy?: Strategy; taskPriority?: { task: string; providers: string[] } }) {
    if (!change.strategy && !change.taskPriority) throw new RequestError("Pass strategy, task_priority, or both");
    if (change.taskPriority) {
      const unknown = change.taskPriority.providers.filter((id) => !this.catalog.spec(id));
      if (unknown.length) throw new RequestError(`unknown provider: ${unknown.join(", ")} (see switchboard_providers)`);
      const current = this.settings.get().taskPriority;
      if (change.taskPriority.providers.length && !Object.hasOwn(current, change.taskPriority.task) && Object.keys(current).length >= MAX_TASK_PRIORITIES) {
        throw new RequestError(`At most ${MAX_TASK_PRIORITIES} task priorities; clear one first`);
      }
    }
    if (change.strategy) await this.settings.setStrategy(change.strategy);
    if (change.taskPriority) await this.settings.setTaskPriority(change.taskPriority.task, change.taskPriority.providers);
    return this.routing();
  }

  providers() {
    const lanes = this.catalog.lanes();
    const ready = new Set(this.router.plan({ mode: "ask", prompt: "", cwd: "" }).lanes.map((l) => l.key));
    const readyAny = (provider: string) =>
      (["ask", "agent", "write"] as Mode[]).some((mode) =>
        this.router.plan({ mode, prompt: "", cwd: "", provider }).lanes.length > 0,
      );
    return {
      machine: { name: this.config.machineName, version: VERSION, capacity: { ...this.tasks.stats(), max: this.config.maxConcurrent }, browsers: this.config.browsers },
      fleet: this.fleet.statuses(),
      routing: this.routing(),
      providers: this.catalog.statuses().map((status) => {
        const spec = this.catalog.spec(status.id)!;
        return {
          ...status,
          priority: spec.priority,
          quotaScope: spec.quotaScope,
          browsers: Object.fromEntries(Object.entries(spec.browser ?? {}).map(([b, modes]) => [b, Object.keys(modes ?? {})])),
          readyNow: status.installed && readyAny(status.id),
          canWrite: !!spec.modes.write && (this.config.writeProviders === "all" || this.config.writeProviders.includes(status.id)),
          quality: spec.quality,
          limits: spec.limits,
          provider: this.ledger.snapshot(status.id),
          lanes: lanes
            .filter((l) => l.provider.id === status.id && l.key !== status.id)
            .map((l) => ({ lane: l.key, readyForAsk: ready.has(l.key), quality: laneQuality(l.provider, l.model), ...this.ledger.snapshot(l.key) })),
        };
      }),
    };
  }

  private memorySources(): MemorySource[] {
    const on = MEMORY_SOURCES.filter((s) => this.memoryIndex.enabled(s));
    if (!on.length) throw new RequestError("Memory sharing is off on this switchboard (set SWITCHBOARD_MEMORIES=all, or to a list of sources, to turn it on)");
    return on;
  }

  async memories(q: { source?: MemorySource; query?: string; limit?: number; offset?: number }) {
    const sources = this.memorySources();
    if (q.source && !sources.includes(q.source)) throw new RequestError(`Memory source ${q.source} is not shared; shared: ${sources.join(", ")}`);
    return { sources, ...(await this.memoryIndex.list(q)) };
  }

  async memory(id: string) {
    this.memorySources();
    try {
      return await this.memoryIndex.read(id);
    } catch (err) {
      throw new RequestError((err as Error).message);
    }
  }

  /** The orchestration brief, read fresh so a pulled update reaches Muse without a restart. */
  async instructions() {
    const doc = await readFile(path.join(APP_DIR, "docs", "muse-instructions.md"), "utf8");
    const body = doc.includes("\n---\n") ? doc.slice(doc.indexOf("\n---\n") + 5) : doc;
    return { version: VERSION, instructions: body.trim() };
  }

  /** `commit`: a fleet hub's version, checked against this machine's upstream branch. */
  checkUpdate(commit?: string) {
    return this.updater.check(commit);
  }

  async update(commit?: string) {
    try {
      return {
        ...(await this.updater.start(commit)),
        hint: "The switchboard restarts during the update. Call check_update in a minute or two for the result.",
      };
    } catch (err) {
      throw new RequestError((err as Error).message);
    }
  }

  /** Tasks changed since a cursor, with short outcome digests; full results stay in get_task. */
  async taskUpdates(q: { since?: number; waitSeconds?: number; limit?: number }) {
    const { cursor, tasks, reset } = await this.tasks.waitForChange(q.since, (q.waitSeconds ?? 0) * 1000, q.limit ?? 50);
    return { cursor, ...(reset ? { reset } : {}), ...this.tasks.stats(), tasks: tasks.map(digestTask) };
  }

  async projects(localOnly = false) {
    const local = { machine: this.config.machineName, roots: this.config.roots, projects: await listProjects(this.config.roots) };
    return localOnly ? local : { ...local, fleet: await this.fleet.projects() };
  }

  private checkBrowser(browser: Browser | undefined, mode: Mode): void {
    if (!browser) return;
    const allowed = this.config.browsers;
    if (!allowed.length) throw new RequestError("Browser access is off on this switchboard (set SWITCHBOARD_BROWSER=headless, chrome or all to turn it on)");
    if (!allowed.includes(browser)) throw new RequestError(`The ${browser} browser is not allowed on this switchboard; allowed: ${allowed.join(", ")}`);
    if (mode === "agent") throw new RequestError("Browsing is not available to read-only agents; use ask, or delegate with mode write");
    // Browsing runs a coding agent with a shell (the kit's auto-build) or Chrome actions, so it needs write access.
    if (!this.config.writeProviders.length) {
      throw new RequestError("Browsing runs a coding agent, so it needs write access: set SWITCHBOARD_ALLOW_WRITE=1, or to the providers allowed to browse");
    }
  }

  private newTask(spec: Parameters<TaskStore["create"]>[0]): TaskView {
    try {
      return this.tasks.create(spec);
    } catch (err) {
      if (err instanceof QueueFullError) throw new RequestError(err.message);
      throw err;
    }
  }

  /** The fleet peer a request names, or undefined for this hub. */
  private remoteMachine(machine: string | undefined): string | undefined {
    if (!machine || machine === this.config.machineName || machine === "local") return undefined;
    if (!this.fleet.statuses().some((p) => p.name === machine)) {
      throw new RequestError(`Unknown machine ${machine}; known: ${[this.config.machineName, ...this.fleet.statuses().map((p) => p.name)].join(", ")}`);
    }
    return machine;
  }

  ask(input: AskInput): TaskView {
    this.checkBrowser(input.browser, "ask");
    const machine = input.machine === undefined ? undefined : (this.remoteMachine(input.machine) ?? "");
    const writers = this.config.writeProviders;
    const req: RouteRequest = {
      ...input,
      mode: "ask",
      cwd: this.config.scratchDir,
      machine,
      onlyProviders: input.browser && writers !== "all" ? writers : undefined,
    };
    return this.newTask({
      kind: "ask",
      summary: input.prompt,
      timeoutMs: this.config.askTimeoutMs,
      ...this.conversation(req),
    });
  }

  /** A task that runs turns: its request first, then one per follow-up message (send_message). */
  private conversation(req: RouteRequest) {
    return conversation(req, { router: this.router, catalog: this.catalog, fleet: this.fleet, writeProviders: this.config.writeProviders });
  }

  async sendMessage(taskId: string, text: string, mode: MessageMode) {
    try {
      return await this.tasks.post(taskId, { text, mode });
    } catch (err) {
      if (err instanceof MessageError) throw new RequestError(err.message);
      throw err;
    }
  }

  async delegate(request: DelegateInput): Promise<TaskView> {
    const writers = this.config.writeProviders;
    const mayWrite = writers === "all" || (request.provider ? writers.includes(request.provider.split("@")[0]) : writers.length > 0);
    // Delegated work is coding work: it may edit unless the caller asks for read-only or writes are off.
    const input = { ...request, mode: request.mode ?? (mayWrite ? ("write" as const) : ("agent" as const)) };
    if (input.mode === "write" && writers !== "all") {
      if (!writers.length) throw new RequestError("write mode is disabled on this switchboard (set SWITCHBOARD_ALLOW_WRITE=1, or to a list of providers, to enable it)");
      if (input.provider && !writers.includes(input.provider.split("@")[0])) {
        throw new RequestError(`${input.provider} may not write on this switchboard; write mode is allowed for: ${writers.join(", ")}`);
      }
    }
    this.checkBrowser(input.browser, input.mode);
    if (input.sessionId && !input.provider) throw new RequestError("session_id requires provider (sessions belong to one CLI)");
    const remote = this.remoteMachine(input.machine);
    let cwd: string;
    if (remote) {
      cwd = this.config.scratchDir;
    } else {
      try {
        cwd = await resolveWorkdir(input.cwd, this.config.roots);
      } catch (err) {
        throw new RequestError((err as Error).message);
      }
    }
    // Agents inside a project are doing code work unless told otherwise.
    const req: RouteRequest = {
      ...input,
      task: input.task?.length ? input.task : ["code"],
      cwd,
      machine: remote ?? "",
      remoteCwd: remote ? input.cwd : undefined,
      onlyProviders: (input.mode === "write" || input.browser) && writers !== "all" ? writers : undefined,
    };
    return this.newTask({
      kind: `delegate:${input.mode}`,
      summary: `[${remote ? `${remote}:${input.cwd ?? ""}` : cwd}] ${input.prompt}`,
      timeoutMs: this.config.taskTimeoutMs,
      ...this.conversation(req),
    });
  }

  fanout(input: FanoutInput): TaskView {
    const base: RouteRequest = { mode: "ask", prompt: input.prompt, cwd: this.config.scratchDir, task: input.task, strategy: input.strategy };
    let providers = input.providers?.length ? [...new Set(input.providers)] : [];
    if (!providers.length) {
      for (const lane of this.router.plan(base).lanes) {
        if (!providers.includes(lane.provider.id)) providers.push(lane.provider.id);
      }
    }
    providers = providers.slice(0, input.count);
    if (providers.length === 0) throw new RequestError("No provider is available to answer right now");

    return this.newTask({
      kind: "fanout",
      summary: `[${providers.join(", ")}] ${input.prompt}`,
      timeoutMs: this.config.askTimeoutMs,
      run: async (signal, report) => {
        const done: string[] = [];
        const startedAt = new Date().toISOString();
        const progress = () => report({ step: "fanout", done: [...done], pending: providers.filter((p) => !done.includes(p)), startedAt });
        progress();
        const results = await Promise.all(
          providers.map((provider) =>
            this.router.run({ ...base, provider }, signal).then((r) => {
              done.push(provider);
              progress();
              return r;
            }),
          ),
        );
        const answers = results.map((r, i) => ({
          provider: providers[i],
          model: r.model,
          ok: r.ok,
          text: r.text,
          error: r.error,
          durationMs: r.durationMs,
        }));
        const ok = answers.some((a) => a.ok);
        return { ok, answers, error: ok ? undefined : "Every provider in the fan-out failed" };
      },
    });
  }
}

interface AnswerLike {
  provider?: string;
  ok?: boolean;
}

/** A task as task_updates reports it: status, progress, and for finished tasks a short outcome digest. */
function digestTask(t: TaskView) {
  const { outcome, ...rest } = t;
  if (!outcome) return rest;
  const o = outcome as { ok: boolean; error?: string; provider?: string; model?: string; text?: string; answers?: AnswerLike[]; turns?: unknown[] };
  return {
    ...rest,
    outcome: {
      ok: o.ok,
      provider: o.provider,
      model: o.model,
      error: o.error,
      text: typeof o.text === "string" ? o.text.slice(0, 500) : undefined,
      // Earlier turns of a task that took messages; the text above is the last turn's.
      ...(Array.isArray(o.turns) ? { turns: o.turns.length } : {}),
      ...(Array.isArray(o.answers)
        ? { answers: o.answers.length, answeredBy: o.answers.filter((a) => a.ok).map((a) => a.provider) }
        : {}),
    },
  };
}
