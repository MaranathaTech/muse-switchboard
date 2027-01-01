import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type App } from "../../src/app.js";
import { mergeProviders, type AppConfig } from "../../src/config.js";
import { writeFleet } from "../../src/fleet/store.js";
import { createHttpServer } from "../../src/mcp/httpServer.js";
import { fakeProviders, TOKEN } from "./helpers.js";
import { VERSION } from "../../src/shared/version.js";

const CLI = new URL("../../dist/cli.js", import.meta.url).pathname;
function cli(args: string[], env: Record<string, string>, input = ""): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH!, ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin!.end(input);
  });
}

const PEER_TOKEN = "p".repeat(48);
const servers: Server[] = [];
const apps: App[] = [];

async function machine(name: string, token: string, providers: Parameters<typeof fakeProviders>[0], fleetFile: string) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), `sb-${name}-`)));
  await mkdir(path.join(root, `${name}-proj`));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
  const config: AppConfig = {
    token, host: "127.0.0.1", port: 0, roots: [root], writeProviders: "all", memorySources: [], browsers: [],
    home: root, appDir: root, selfUpdate: false, autoUpdate: false, machineName: name, fleetFile,
    maxConcurrent: 4, askTimeoutMs: 20_000, attemptTimeoutMs: 10_000, taskTimeoutMs: 20_000, maxPromptChars: 1000,
    stateDir: path.join(root, ".state"), tierOrder: ["free", "subscription", "local"], maxAttempts: 4, strategy: "best_fit", taskPriority: {},
    providers: mergeProviders(fakeProviders(providers)),
  };
  const app = await buildApp(config);
  const server = createHttpServer(app.switchboard, { token, maxPromptChars: 1000 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  apps.push(app);
  return { app, root, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
}

async function call(url: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  return { isError: !!res.isError, body: JSON.parse((res.content as { text: string }[])[0].text) };
}

let hub: Awaited<ReturnType<typeof machine>>;
let worker: Awaited<ReturnType<typeof machine>>;

beforeAll(async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-fleet-cfg-")));
  worker = await machine("worker", PEER_TOKEN, { gpu: { behavior: "cwd", tier: "local", priority: 5 }, shared: { behavior: "ok", tier: "subscription", priority: 1 } }, path.join(dir, "worker-fleet.json"));
  const hubFleet = path.join(dir, "hub-fleet.json");
  await writeFleet(hubFleet, [{ name: "worker", url: worker.url, token: PEER_TOKEN }]);
  hub = await machine("hub", TOKEN, { busy: { behavior: "quota", tier: "free", priority: 1 } }, hubFleet);
  await hub.app.fleet.refresh();
});

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe("fleet hub", () => {
  it("shows the worker and its providers, without its token", async () => {
    const { body } = await call(hub.url, TOKEN, "switchboard_providers");
    expect(body.fleet).toMatchObject([{ name: "worker", online: true, usable: true, version: VERSION, providers: expect.arrayContaining(["gpu@worker", "shared@worker"]) }]);
    expect(JSON.stringify(body)).not.toContain(PEER_TOKEN);
  });

  it("fails over from a rate-limited local provider to a worker's", async () => {
    const { body } = await call(hub.url, TOKEN, "ask", { prompt: "hello fleet" });
    expect(body.outcome).toMatchObject({ ok: true, provider: "shared@worker" });
    expect(body.outcome.text).toContain("hello fleet");
    expect(body.outcome.attempts.map((a: { lane: string; outcome: string }) => `${a.lane}=${a.outcome}`)).toEqual(["busy=quota", "shared@worker=ok"]);
  });

  it("runs a delegate on the machine that has the project, in that machine's folder", async () => {
    const { body } = await call(hub.url, TOKEN, "delegate", { prompt: "where am I", machine: "worker", cwd: "worker-proj", provider: "gpu@worker" });
    expect(body.outcome).toMatchObject({ ok: true, provider: "gpu@worker" });
    expect(body.outcome.text).toContain(path.join(worker.root, "worker-proj"));
  });

  it("keeps a delegate without machine on the hub", async () => {
    const local = await call(hub.url, TOKEN, "delegate", { prompt: "x", cwd: "hub-proj", provider: "gpu@worker" });
    expect(local.body.outcome.ok).toBe(false);
  });

  it("lists every machine's projects", async () => {
    const { body } = await call(hub.url, TOKEN, "list_projects");
    expect(body.machine).toBe("hub");
    expect(body.projects.map((p: { name: string }) => p.name)).toEqual(["hub-proj"]);
    expect(body.fleet).toMatchObject([{ machine: "worker", projects: [expect.objectContaining({ name: "worker-proj" })] }]);
  });

  it("adds, lists and removes workers from the command line, testing the token first", async () => {
    const env = { XDG_CONFIG_HOME: await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-cli-fleet-"))), HOME: os.tmpdir() };
    const file = path.join(env.XDG_CONFIG_HOME, "muse-switchboard", "fleet.json");
    const bad = await cli(["fleet", "add", "worker", worker.url], env, "w".repeat(48) + "\n");
    expect(bad.code).not.toBe(0);
    expect(bad.stderr + bad.stdout).toMatch(/could not reach|401|Unauthorized|token/i);
    await expect(stat(file)).rejects.toThrow();
    const added = await cli(["fleet", "add", "worker", worker.url], env, PEER_TOKEN + "\n");
    expect(added.code).toBe(0);
    expect(added.stdout).toContain(`version ${VERSION}`);
    expect(added.stdout + added.stderr).not.toContain(PEER_TOKEN);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([{ name: "worker", url: worker.url, token: PEER_TOKEN }]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const list = await cli(["fleet", "list"], env);
    expect(list.stdout).toMatch(/worker\s+online/);
    expect(list.stdout).not.toContain(PEER_TOKEN);
    expect((await cli(["fleet", "remove", "worker"], env)).code).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([]);
  });

  it("drops a worker that goes away, and keeps working locally", async () => {
    await new Promise<void>((r) => servers[0].close(() => r()));
    servers.shift();
    await hub.app.fleet.refresh();
    const { body } = await call(hub.url, TOKEN, "switchboard_providers");
    expect(body.fleet).toMatchObject([{ name: "worker", online: false, usable: false }]);
    const ask = await call(hub.url, TOKEN, "ask", { prompt: "anyone?" });
    expect(ask.body.outcome.ok).toBe(false);
    expect(ask.body.outcome.attempts.some((a: { lane: string }) => a.lane.endsWith("@worker"))).toBe(false);
  });
});
