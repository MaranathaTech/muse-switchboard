import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "./config.js";
import { Ledger } from "./ledger/ledger.js";
import { MemoryIndex } from "./memories/memories.js";
import { Fleet } from "./fleet/fleet.js";
import { readFleet } from "./fleet/store.js";
import { Catalog } from "./providers/catalog.js";
import { capText, Semaphore } from "./shared/limits.js";
import { looseTokens, scrub } from "./shared/redact.js";
import { buildCommand, childEnv, interpretProcess, runProcess, type AttemptResult } from "./providers/command.js";
import { Router, type Invoke } from "./router/router.js";
import { Switchboard } from "./service.js";
import { SettingsStore } from "./settings.js";
import { TaskStore } from "./tasks/taskStore.js";
import { Updater } from "./update/update.js";

/** Runs provider CLIs for real. `{stateDir}` in a provider's `env` expands to the switchboard's state directory. */
export function createCliInvoker(stateDir: string): Invoke {
  return async (lane, req, signal): Promise<AttemptResult> => {
    let cmd;
    try {
      cmd = buildCommand({ spec: lane.provider, mode: req.mode, prompt: req.prompt, model: lane.model, sessionId: req.sessionId, browser: req.browser });
    } catch (err) {
      return { ok: false, failure: "error", error: (err as Error).message };
    }
    const browserExtra = req.browser ? (lane.provider.browserEnv?.[req.browser] ?? {}) : {};
    const extra = Object.fromEntries(
      Object.entries({ ...(lane.provider.env ?? {}), ...browserExtra }).map(([k, v]) => [k, v.replaceAll("{stateDir}", stateDir)]),
    );
    // Secrets are stripped after merging, so provider env can never reintroduce an API key.
    const env = childEnv({ ...process.env, ...extra });
    const proc = await runProcess(cmd, { cwd: req.cwd, env, signal });
    return interpretProcess(lane.provider, proc);
  };
}

export interface App {
  switchboard: Switchboard;
  catalog: Catalog;
  ledger: Ledger;
  router: Router;
  fleet: Fleet;
  updater: Updater;
  tasks: TaskStore;
}

export async function buildApp(config: AppConfig, invoke: Invoke = createCliInvoker(config.stateDir)): Promise<App> {
  const ledger = new Ledger({ file: path.join(config.stateDir, "ledger.json") });
  await ledger.load();
  const settings = new SettingsStore(path.join(config.stateDir, "settings.json"), { strategy: config.strategy, taskPriority: config.taskPriority });
  await settings.load();
  // Secrets known verbatim: the hub token and every fleet token, even when fleet.json won't validate.
  let knownCache: string[] = [config.token];
  const knownSecrets = async (): Promise<string[]> => {
    let tokens: string[];
    try {
      tokens = (await readFleet(config.fleetFile)).map((p) => p.token);
    } catch {
      tokens = looseTokens(await readFile(config.fleetFile, "utf8").catch(() => ""));
    }
    knownCache = [config.token, ...tokens];
    return knownCache;
  };
  await knownSecrets();
  const catalog = new Catalog(config.providers, process.env, (text) => scrub(text, knownCache));
  await catalog.refresh();
  const fleet = new Fleet({
    peers: () => readFleet(config.fleetFile),
    journalFile: path.join(config.stateDir, "fleet-remote-tasks.json"),
    localProviders: () => new Set(catalog.statuses().filter((s) => s.installed).map((s) => s.id)),
  });
  const router = new Router({
    lanes: () => [...catalog.lanes(), ...fleet.lanes()],
    ledger,
    invoke: async (lane, req, signal) => {
      const r = await (lane.peer ? fleet.invoke(lane, req, signal) : invoke(lane, req, signal));
      // An agent can read the env file or fleet.json; its answer must never carry those tokens to Muse.
      const known = await knownSecrets();
      return {
        ...r,
        text: r.text === undefined ? undefined : capText(scrub(r.text, known)),
        error: r.error === undefined ? undefined : capText(scrub(r.error, known), 20_000),
      };
    },
    tierOrder: config.tierOrder,
    maxAttempts: config.maxAttempts,
    strategy: () => settings.get().strategy,
    taskPriority: () => settings.get().taskPriority,
    slots: new Semaphore(config.maxConcurrent),
    attemptTimeoutMs: { ask: config.attemptTimeoutMs },
  });
  // Remote work runs on the workers: the hub takes its own limit plus what usable workers can run.
  const tasks = new TaskStore({ maxConcurrent: () => config.maxConcurrent + fleet.capacity(), maxHistory: 200, file: path.join(config.stateDir, "tasks.json") });
  await tasks.load();
  const scratchDir = path.join(config.stateDir, "ask-scratch");
  await mkdir(scratchDir, { recursive: true, mode: 0o700 });
  const updater = new Updater({ appDir: config.appDir, stateDir: config.stateDir, enabled: config.selfUpdate, auto: config.autoUpdate });
  const memories = new MemoryIndex({ home: config.home, roots: config.roots, sources: config.memorySources, knownSecrets });
  const switchboard = new Switchboard({ ...config, scratchDir }, catalog, ledger, router, settings, tasks, memories, updater, fleet);
  return { switchboard, catalog, ledger, router, fleet, updater, tasks };
}
