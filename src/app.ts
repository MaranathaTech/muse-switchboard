import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "./config.js";
import { Ledger } from "./ledger/ledger.js";
import { MemoryIndex } from "./memories/memories.js";
import { Fleet } from "./fleet/fleet.js";
import { readFleet } from "./fleet/store.js";
import { FleetUpdates } from "./fleet/updates.js";
import { Catalog } from "./providers/catalog.js";
import { scrubCapped, Semaphore } from "./shared/limits.js";
import { looseTokens, scrub } from "./shared/redact.js";
import { treeFingerprint } from "./shared/tree.js";
import { buildCommand, childEnv, interpretProcess, resumable, runProcess, type AttemptResult } from "./providers/command.js";
import { Router, type Invoke } from "./router/router.js";
import { Switchboard } from "./service.js";
import { SettingsStore } from "./settings.js";
import { TaskStore } from "./tasks/taskStore.js";
import { Updater } from "./update/update.js";
import { VERSION } from "./shared/version.js";

/** Providers that drive the mtcode kit, which must always run headless. */
const KIT_PROVIDERS: ReadonlySet<string> = new Set(["mtcode", "openrouter"]);

/** Runs provider CLIs for real. `{stateDir}` in a provider's `env` expands to the switchboard's state directory. */
export function createCliInvoker(stateDir: string): Invoke {
  return async (lane, req, signal): Promise<AttemptResult> => {
    let cmd;
    // A conversation task needs the session id before the turn ends, so an interrupt can resume it.
    const onSession = req.hooks?.session;
    const picked = onSession && !req.sessionId && lane.provider.sessionIdArgs && resumable(lane.provider, req.mode, req.browser) ? randomUUID() : undefined;
    try {
      cmd = buildCommand({ spec: lane.provider, mode: req.mode, prompt: req.prompt, model: lane.model, sessionId: req.sessionId, newSessionId: picked, browser: req.browser });
    } catch (err) {
      return { ok: false, failure: "error", error: (err as Error).message };
    }
    if (picked) onSession!(picked);
    const onStdout = onSession && !picked && lane.provider.parser === "opencode-jsonl" ? sessionSniffer(onSession) : undefined;
    const expand = (vars: Record<string, string> = {}) =>
      Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v.replaceAll("{stateDir}", stateDir)]));
    const merged: NodeJS.ProcessEnv = { ...process.env, ...expand(lane.provider.env) };
    // A browser opt-in reaches the child only for a request that asked for that browser, never from the
    // service's own environment or a provider's plain env.
    for (const vars of Object.values(lane.provider.browserEnv ?? {})) for (const key of Object.keys(vars ?? {})) delete merged[key];
    if (req.browser) Object.assign(merged, expand(lane.provider.browserEnv?.[req.browser]));
    // The mtcode kit's MCP access is safe only headless; no config can turn that off.
    if (KIT_PROVIDERS.has(lane.provider.id)) merged.MTCODE_HEADLESS = "1";
    // Secrets are stripped after merging, so provider env can never reintroduce an API key.
    const env = childEnv(merged);
    const proc = await runProcess(cmd, { cwd: req.cwd, env, signal, onStdout });
    return interpretProcess(lane.provider, proc, req.mode);
  };
}

const STREAMED_SESSION = /"sessionID"\s*:\s*"((?!-)[A-Za-z0-9_-]{1,100})"/;

/** opencode's JSON events carry the session id from the first line: report the first one seen. */
function sessionSniffer(report: (id: string) => void): (chunk: string) => void {
  let tail = "";
  let found = false;
  return (chunk) => {
    if (found) return;
    const text = tail + chunk;
    const m = STREAMED_SESSION.exec(text);
    if (m) {
      found = true;
      report(m[1]);
    } else tail = text.slice(-200);
  };
}

export interface App {
  switchboard: Switchboard;
  catalog: Catalog;
  ledger: Ledger;
  router: Router;
  fleet: Fleet;
  updater: Updater;
  fleetUpdates: FleetUpdates;
  tasks: TaskStore;
}

export async function buildApp(config: AppConfig, invoke: Invoke = createCliInvoker(config.stateDir)): Promise<App> {
  await privateDir(config.stateDir);
  await privateDir(path.join(config.stateDir, "isolated-config"));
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
        text: r.text === undefined ? undefined : scrubCapped(r.text, (t) => scrub(t, known)),
        error: r.error === undefined ? undefined : scrubCapped(r.error, (t) => scrub(t, known), 20_000),
      };
    },
    treeFingerprint,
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
  const updater = new Updater({ appDir: config.appDir, stateDir: config.stateDir, enabled: config.selfUpdate, auto: config.autoUpdate, followsHub: !!config.hub });
  const fleetUpdates = new FleetUpdates({
    // Workers follow the hub's version however the hub got it: by itself or with the user's yes.
    enabled: config.fleetUpdate !== false,
    file: path.join(config.stateDir, "fleet-update.json"),
    hubVersion: VERSION,
    hubCommit: () => updater.headCommit(),
    peers: () => fleet.onlinePeers(),
  });
  await fleetUpdates.load();
  fleet.updateView = (name) => fleetUpdates.view(name);
  const memories = new MemoryIndex({ home: config.home, roots: config.roots, sources: config.memorySources, knownSecrets });
  const switchboard = new Switchboard({ ...config, scratchDir }, catalog, ledger, router, settings, tasks, memories, updater, fleet);
  return { switchboard, catalog, ledger, router, fleet, updater, fleetUpdates, tasks };
}

/** The state dir holds tasks, memories' digests and provider config: only this user may list or read it. */
async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}
