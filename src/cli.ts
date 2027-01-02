#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import os from "node:os";
import { createInterface } from "node:readline/promises";
import { Fleet } from "./fleet/fleet.js";
import { announce, findHubs, JoinHub, keepJoined, setRemoved } from "./fleet/join.js";
import { checkPeerAddress, fleetFile, readFleet, writeFleet } from "./fleet/store.js";
import { buildApp, createCliInvoker } from "./app.js";
import { defaultStateDir, loadConfig, loadProviderConfig } from "./config.js";
import { createHttpServer, defaultOrigins } from "./mcp/httpServer.js";
import { Catalog, type Lane } from "./providers/catalog.js";
import { childEnv, type AttemptResult } from "./providers/command.js";
import { formatReadiness, readiness, wantsSignIn, type ProbeOutcome } from "./providers/readiness.js";
import { log } from "./shared/logger.js";
import { tailscaleCli } from "./shared/tailscale.js";
import { VERSION } from "./shared/version.js";

const CATALOG_REFRESH_MS = 30 * 60_000;
const FLEET_REFRESH_MS = 60_000;
const AUTO_UPDATE_FIRST_MS = 10 * 60_000;
const AUTO_UPDATE_EVERY_MS = 6 * 60 * 60_000;
const PROBE_TIMEOUT_MS = 120_000;
const tailscaleStatus = () => tailscaleCli(["status", "--json"]);
const out = (line = ""): void => void process.stdout.write(line + "\n");

async function serve(): Promise<void> {
  const config = await loadConfig();
  if (config.tokenWarning) log.warn(config.tokenWarning);
  const app = await buildApp(config);
  const server = createHttpServer(app.switchboard, {
    token: config.token,
    maxPromptChars: config.maxPromptChars,
    allowedOrigins: config.allowedOrigins ?? defaultOrigins(await tailnetSuffix()),
    worker: !!config.hub,
    join: config.fleetJoin
      ? new JoinHub({
          fleetFile: config.fleetFile,
          status: tailscaleStatus,
          onJoined: () => void app.fleet.refresh().then(() => app.tasks.kick()).catch((err) => log.error("fleet refresh failed", { error: String(err) })),
        })
      : undefined,
  });
  const refresh = setInterval(() => {
    app.catalog.refresh().catch((err) => log.error("catalog refresh failed", { error: String(err) }));
  }, CATALOG_REFRESH_MS);
  refresh.unref();
  // After a crash, cancel the remote tasks the last run was still waiting on.
  app.fleet
    .refresh()
    .then(() => app.fleet.recoverOrphans())
    .then(() => app.tasks.kick())
    .catch((err) => log.error("fleet startup failed", { error: String(err) }));
  // An updater that died mid-run (reboot, OOM) is rolled back as soon as the service is up again.
  app.updater.recoverIfNeeded().catch((err) => log.error("update recovery check failed", { error: String(err) }));
  const fleetRefresh = setInterval(() => {
    app.fleet
      .refresh()
      .then(() => app.tasks.kick())
      .then(() => app.fleetUpdates.tick())
      .catch((err) => log.error("fleet refresh failed", { error: String(err) }));
  }, FLEET_REFRESH_MS);
  fleetRefresh.unref();
  const autoUpdate = () => {
    const { running, queued } = app.tasks.stats();
    app.updater
      .autoUpdate(running === 0 && queued === 0)
      .then((r) => (r.started ? log.info("automatic update started", { to: r.to }) : log.debug("no automatic update", { reason: r.reason })))
      .catch((err) => log.error("automatic update check failed", { error: String(err) }));
  };
  setTimeout(autoUpdate, AUTO_UPDATE_FIRST_MS).unref();
  setInterval(autoUpdate, AUTO_UPDATE_EVERY_MS).unref();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });
  const ready = app.catalog.statuses().filter((s) => s.installed).map((s) => `${s.id}(${s.models.length || 1})`);
  log.info("muse-switchboard listening", {
    version: VERSION,
    url: `http://${config.host}:${config.port}/mcp`,
    providers: ready,
    roots: config.roots,
    writeProviders: config.writeProviders,
  });

  // After listening: the hub calls back to test the token before it adds this machine.
  const leave = config.hub ? keepJoined({ hub: config.hub, name: config.machineName, token: config.token, status: tailscaleStatus }) : undefined;

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { signal });
    leave?.();
    server.close();
    // Stop work on fleet workers first, so a rerun after the restart never runs beside the old task.
    await app.fleet.cancelAll().catch((err) => log.error("canceling fleet tasks failed", { error: String(err) }));
    app.switchboard.tasks.interruptAll();
    await app.switchboard.tasks.flush().catch((err) => log.error("final task save failed", { error: String(err) }));
    await app.ledger.flush().catch((err) => log.error("final ledger flush failed", { error: String(err) }));
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

const KEY_VARS = /(^|_)API_?KEY$|^ANTHROPIC_AUTH_TOKEN$/i;

async function doctor(): Promise<void> {
  const { providers } = await loadProviderConfig();
  const catalog = new Catalog(providers);
  await catalog.refresh();
  out(`muse-switchboard ${VERSION} on ${os.hostname()}\n`);
  for (const s of catalog.statuses()) {
    const mark = !s.enabled ? "off " : s.installed ? " ok " : " -- ";
    const models = s.models.length ? ` models: ${s.models.length}` : "";
    out(`[${mark}] ${s.id.padEnd(9)} ${s.tier.padEnd(12)} ${s.label}${models}`);
    if (s.enabled && !s.installed) out(`         install: ${s.install}`);
    const loginArgs = catalog.spec(s.id)?.loginArgs;
    if (s.enabled && s.installed && loginArgs) out(`         sign in: ${[catalog.spec(s.id)!.bin, ...loginArgs].join(" ")}   -> ${s.login}`);
    else if (s.enabled && s.installed) out(`         ${s.login}`);
    if (s.discoveryError) out(`         model discovery failed: ${s.discoveryError}`);
  }
  const keys = Object.keys(process.env).filter((k) => KEY_VARS.test(k));
  if (keys.length) out(`\nAPI key variables in your environment are stripped from provider CLIs: ${keys.join(", ")}`);

  out("\nTailscale publishing (serve/funnel):");
  try {
    out((await tailscaleCli(["serve", "status"])).trim() || "  (nothing published)");
  } catch (err) {
    out(`  unavailable: ${(err as Error).message.split("\n")[0]}`);
  }
  out("\nRun `muse-switchboard probe` to send a one-word test prompt to each installed provider.");
}

interface ProbeResult {
  lane: Lane;
  result: AttemptResult;
  seconds: string;
}

/** Models that fail for model-specific reasons are skipped until one answers, so a provider is judged on its best lane. */
const MODEL_SPECIFIC: ReadonlySet<string> = new Set(["unsupported", "timeout", "aborted", "error"]);
const MAX_LANES_PER_PROBE = 3;

/** Send a tiny prompt through every installed provider to prove its sign-in works. Uses one request of quota per try. */
async function probeProviders(only: string[]): Promise<{ results: ProbeResult[]; catalog: Catalog }> {
  const { providers } = await loadProviderConfig();
  const catalog = new Catalog(providers);
  await catalog.refresh();
  const byProvider = new Map<string, Lane[]>();
  for (const lane of catalog.lanes()) {
    if (only.length && !only.includes(lane.provider.id)) continue;
    byProvider.set(lane.provider.id, [...(byProvider.get(lane.provider.id) ?? []), lane]);
  }
  const invoke = createCliInvoker(process.env.SWITCHBOARD_STATE_DIR || defaultStateDir());
  const results = await Promise.all(
    [...byProvider.values()].map(async (lanes): Promise<ProbeResult> => {
      let last!: ProbeResult;
      for (const lane of lanes.slice(0, MAX_LANES_PER_PROBE)) {
        const started = Date.now();
        const result = await invoke(
          lane,
          { mode: "ask", prompt: "Reply with exactly the word PONG and nothing else.", cwd: os.tmpdir() },
          AbortSignal.timeout(PROBE_TIMEOUT_MS),
        );
        last = { lane, result, seconds: ((Date.now() - started) / 1000).toFixed(1) };
        if (result.ok || !MODEL_SPECIFIC.has(result.failure ?? "error") || lanes.length === 1) break;
      }
      return last;
    }),
  );
  return { results, catalog };
}

function printProbe({ lane, result, seconds }: ProbeResult): void {
  const detail = result.ok
    ? (result.text ?? "").slice(0, 60).replace(/\s+/g, " ")
    : `${result.failure}: ${result.error?.slice(0, 300)}`;
  out(`${result.ok ? "PASS" : "FAIL"} ${lane.key.padEnd(40)} ${seconds}s  ${detail}`);
}

/** Splits `--new=a,b` (the tools setup installed this run) from the provider ids. */
function probeArgs(args: string[]): { only: string[]; installedNow: Set<string> } {
  const installedNow = new Set<string>();
  const only: string[] = [];
  for (const a of args) {
    if (a.startsWith("--new=")) a.slice(6).split(",").map((x) => x.trim()).filter(Boolean).forEach((x) => installedNow.add(x));
    else only.push(a);
  }
  return { only, installedNow };
}

const outcome = (r: ProbeResult): ProbeOutcome => ({ id: r.lane.provider.id, ok: r.result.ok, failure: r.result.failure, error: r.result.error });

/** The Ready / Needs you table for every installed provider; false when one needs the user. */
function printReadiness(catalog: Catalog, results: ProbeResult[], only: string[]): boolean {
  const statuses = catalog.statuses().filter((s) => !only.length || only.includes(s.id));
  const rows = readiness(statuses, results.map(outcome), (id) => catalog.spec(id));
  out("");
  formatReadiness(rows).forEach((line) => out(line));
  return rows.every((r) => r.ready);
}

async function probe(args: string[]): Promise<void> {
  const { only } = probeArgs(args);
  const { results, catalog } = await probeProviders(only);
  results.forEach(printProbe);
  if (!printReadiness(catalog, results, only)) process.exitCode = 1;
}

function runAttached(bin: string, args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: "inherit", env: childEnv(process.env) });
    child.on("error", () => resolve(null));
    child.on("close", resolve);
  });
}

/**
 * Probe every provider and walk the user through signing in: to each one that reports it is signed out,
 * and to each tool installed this run (`--new=`) that fails for a reason a first sign-in could fix.
 */
async function login(args: string[]): Promise<void> {
  const { only, installedNow } = probeArgs(args);
  const { results, catalog } = await probeProviders(only);
  results.forEach(printProbe);
  const toSignIn = results.filter((r) => wantsSignIn(outcome(r), r.lane.provider, installedNow.has(r.lane.provider.id)));
  let final = results;
  if (toSignIn.length && !process.stdin.isTTY) {
    out("\nSign in to these from a terminal (run `muse-switchboard login` interactively):");
    for (const { lane } of toSignIn) out(`  ${[lane.provider.bin, ...lane.provider.loginArgs!].join(" ")}   ${lane.provider.login}`);
  } else if (toSignIn.length) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answers: ProbeResult[] = [];
    for (const r of toSignIn) {
      const p = r.lane.provider;
      const reply = (await rl.question(`\nSign in to ${p.label} now? [Y/n] `)).trim().toLowerCase();
      if (reply.startsWith("n")) continue;
      rl.pause();
      out(`Starting ${[p.bin, ...p.loginArgs!].join(" ")}. ${p.login}`);
      await runAttached(p.bin, p.loginArgs!);
      rl.resume();
      answers.push(r);
    }
    rl.close();
    if (answers.length) {
      out("\nRe-testing:");
      const retested = new Set(answers.map((r) => r.lane.provider.id));
      const { results: after } = await probeProviders([...retested]);
      after.forEach(printProbe);
      final = [...results.filter((r) => !retested.has(r.lane.provider.id)), ...after];
    }
  }
  if (!printReadiness(catalog, final, only)) process.exitCode = 1;
}

/** Reads a secret from stdin: hidden typing on a terminal, the first line of piped input otherwise. */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let data = "";
    for await (const chunk of stdin) data += chunk;
    return data.split("\n")[0].trim();
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          out();
          return resolve(value.trim());
        }
        if (c === "\u0003") {
          stdin.setRawMode(false);
          return reject(new Error("canceled"));
        }
        if (c === "\u007f") value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on("data", onData);
  });
}

async function fleetCommand([sub, name, url]: string[]): Promise<void> {
  if (sub === "find-hub") {
    for (const h of await findHubs(tailscaleStatus)) out(h);
    return;
  }
  if (sub === "join") {
    const config = await loadConfig();
    if (!config.hub) throw new Error("Set SWITCHBOARD_HUB to your hub's Tailscale machine name first (setup.sh --worker does this)");
    const r = await announce({ hub: config.hub, name: config.machineName, token: config.token, status: tailscaleStatus });
    out(r.joined ? `Joined ${r.hub} as ${r.name}.` : `Not joined yet: ${r.reason}. The service keeps trying every minute.`);
    if (!r.joined) process.exitCode = 1;
    return;
  }
  const file = fleetFile();
  const peers = await readFleet(file);
  const show = async (list: typeof peers) => {
    const fleet = new Fleet({ peers: async () => list });
    await fleet.refresh();
    for (const s of fleet.statuses()) {
      out(`${s.name.padEnd(16)} ${s.online ? "online " : "offline"} ${s.version ?? "-"}  ${s.url}`);
      if (s.online) out(`                 providers: ${(s.providers ?? []).join(", ") || "none"}; busy ${s.capacity?.running}/${s.capacity?.max}`);
      else out(`                 ${s.error}`);
    }
    return fleet.statuses();
  };
  if (sub === "list") {
    if (!peers.length) out("No workers yet. On a spare machine run scripts/setup.sh --worker, then: muse-switchboard fleet add <name> <url>");
    else await show(peers);
    return;
  }
  if (sub === "remove" && name) {
    const gone = peers.find((p) => p.name === name);
    if (!gone) throw new Error(`No worker named ${name}`);
    // First, so the worker cannot rejoin between the two writes.
    await setRemoved(file, gone.url, true);
    await writeFleet(file, peers.filter((p) => p.name !== name));
    out(`Removed ${name}. The hub stops using it within a minute.`);
    return;
  }
  if (sub === "add" && name && url) {
    checkPeerAddress(name, url);
    const token = await readSecret(`SWITCHBOARD_TOKEN of ${name} (from its ~/.config/muse-switchboard/env; input hidden): `);
    const peer = { name, url, token };
    const [status] = await show([peer]);
    if (!status.online) {
      process.exitCode = 1;
      process.stderr.write(`Not saved: could not reach ${name} with that token (${status.error}).\n`);
      return;
    }
    await writeFleet(file, [...peers.filter((p) => p.name !== name), peer]);
    await setRemoved(file, url, false);
    out(`Saved ${name} (version ${status.version}) in ${file}. The hub starts using it within a minute.`);
    return;
  }
  throw new Error("Usage: muse-switchboard fleet list | fleet add <name> <url> | fleet remove <name> | fleet find-hub | fleet join");
}

async function main(): Promise<void> {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "serve":
      return serve();
    case "doctor":
      return doctor();
    case "probe":
      return probe(rest);
    case "login":
      return login(rest);
    case "fleet":
      return fleetCommand(rest);
    case "token":
      return out(randomBytes(32).toString("hex"));
    case "--version":
    case "-v":
      return out(VERSION);
    default:
      out(`muse-switchboard ${VERSION}

Usage:
  muse-switchboard serve            start the MCP server (configure with env vars, see README)
  muse-switchboard doctor           show which AI CLIs are installed and how to sign in
  muse-switchboard probe [ids...]   send a test prompt to each installed provider
  muse-switchboard login [ids...] [--new=ids]
                                    sign in to every provider that reports it is signed out (--new: tools
                                    just installed, offered sign-in on any failure); ends with what is ready
  muse-switchboard fleet list       show the worker machines this hub can use
  muse-switchboard fleet add <name> <url>   add a worker (asks for its token, tests it first)
  muse-switchboard fleet remove <name>      stop using a worker (it cannot rejoin by itself)
  muse-switchboard fleet find-hub   list your own Tailscale machines that run a hub
  muse-switchboard fleet join       on a worker: join SWITCHBOARD_HUB now
  muse-switchboard token            print a new random SWITCHBOARD_TOKEN`);
      if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2;
  }
}

main().catch((err) => {
  log.error("fatal", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});

/** This machine's MagicDNS suffix (tailxxxx.ts.net), or undefined when Tailscale is missing, slow or prints something else. */
async function tailnetSuffix(): Promise<string | undefined> {
  const status = tailscaleCli(["status", "--json"])
    .then((out) => {
      const s = (JSON.parse(out) as { MagicDNSSuffix?: unknown }).MagicDNSSuffix;
      return typeof s === "string" && s ? s : undefined;
    })
    // After the parse, so it also covers the macOS app's CLI exiting 0 with an error in plain text.
    .catch(() => undefined);
  return Promise.race([status, new Promise<undefined>((r) => setTimeout(() => r(undefined), 3000).unref())]);
}
