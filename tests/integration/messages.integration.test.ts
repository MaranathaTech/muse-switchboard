import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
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

const WORKER_TOKEN = "w".repeat(48);
const servers: Server[] = [];
let logFile: string;

const providers = (log: string) => ({
  // Sessions reported only when a turn ends (like Claude Code without --session-id).
  late: { behavior: "conv", parser: "claude-json", resumeArgs: ["--resume", "{session}"], env: { FAKE_LOG: log }, priority: 1 },
  // Starts each session with an id the switchboard picks (Claude Code's --session-id).
  picked: { behavior: "conv", parser: "claude-json", resumeArgs: ["--resume", "{session}"], sessionIdArgs: ["--session-id", "{session}"], env: { FAKE_LOG: log }, priority: 2 },
  // Streams its session id in the first line (opencode and the mtcode kit).
  stream: { behavior: "conv-jsonl", parser: "opencode-jsonl", resumeArgs: ["-s", "{session}"], env: { FAKE_LOG: log }, priority: 3 },
  // Keeps no sessions at all.
  plain: { behavior: "slow", priority: 4 },
  // Resumable, but not in ask mode (Claude Code's ask mode runs with --no-session-persistence).
  ephemeral: { behavior: "conv", parser: "claude-json", resumeArgs: ["--resume", "{session}"], modes: { ask: ["--no-session-persistence"], agent: ["--agent"], write: ["--write"] }, priority: 5 },
});

async function machine(name: string, token: string, fleetFile: string, log: string) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), `sb-msg-${name}-`)));
  await mkdir(path.join(root, "proj"));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
  const config: AppConfig = {
    token, host: "127.0.0.1", port: 0, roots: [root], writeProviders: "all", memorySources: [], browsers: [],
    home: root, appDir: root, selfUpdate: false, autoUpdate: false, machineName: name, fleetFile,
    maxConcurrent: 4, askTimeoutMs: 20_000, attemptTimeoutMs: 20_000, taskTimeoutMs: 20_000, maxPromptChars: 1000,
    stateDir: path.join(root, ".state"), tierOrder: ["free", "subscription", "local"], maxAttempts: 4, strategy: "best_fit", taskPriority: {},
    providers: mergeProviders(fakeProviders(providers(log))),
  };
  const app = await buildApp(config);
  const server = createHttpServer(app.switchboard, { token, maxPromptChars: 1000 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { app, root, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
}

async function call(url: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  return { isError: !!res.isError, body: JSON.parse((res.content as { text: string }[])[0].text) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const runs = async () => (await readFile(logFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; input: string });

let hub: App & { url: string };
let worker: App & { url: string };
let hubUrl: string;

async function start(args: Record<string, unknown>, tool = "delegate") {
  const { body, isError } = await call(hubUrl, TOKEN, tool, { wait_seconds: 0, ...args });
  expect(isError, JSON.stringify(body)).toBe(false);
  return body.task_id as string;
}
async function running(taskId: string) {
  for (let i = 0; i < 100; i++) {
    const { body } = await call(hubUrl, TOKEN, "get_task", { task_id: taskId });
    if (body.status === "running" && body.progress?.step === "trying") return;
    await sleep(50);
  }
  throw new Error("task never started");
}
const result = async (taskId: string) => (await call(hubUrl, TOKEN, "get_task", { task_id: taskId, wait_seconds: 30 })).body;
const send = (taskId: string, text: string, mode?: string) => call(hubUrl, TOKEN, "send_message", { task_id: taskId, text, ...(mode ? { mode } : {}) });

beforeAll(async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-msg-cfg-")));
  logFile = path.join(dir, "runs.jsonl");
  const w = await machine("worker", WORKER_TOKEN, path.join(dir, "worker-fleet.json"), logFile);
  worker = Object.assign(w.app, { url: w.url });
  const hubFleet = path.join(dir, "hub-fleet.json");
  await writeFleet(hubFleet, [{ name: "worker", url: w.url, token: WORKER_TOKEN }]);
  const h = await machine("hub", TOKEN, hubFleet, logFile);
  hub = Object.assign(h.app, { url: h.url });
  hubUrl = h.url;
  await hub.fleet.refresh();
}, 30_000);

afterAll(async () => {
  hub?.tasks.cancelAll();
  worker?.tasks.cancelAll();
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe("send_message", () => {
  it("delivers a message after the current turn, in the same session", async () => {
    const id = await start({ prompt: "[slow] build it", cwd: "proj", mode: "write", provider: "late" });
    await running(id);
    const { body } = await send(id, "also add tests");
    expect(body).toMatchObject({ accepted: true, message_id: "m1", state: "queued", position: 1 });
    const done = await result(id);
    expect(done.status).toBe("succeeded");
    const first = done.outcome.turns[0];
    expect(first).toMatchObject({ turn: 1, ok: true, provider: "late" });
    const session = /session=(\S+)/.exec(first.text)![1];
    expect(done.outcome.text).toBe(`turn: also add tests session=${session} resumed=${session}`);
    expect(done).toMatchObject({ turn: 2, messages: [{ id: "m1", state: "delivered", mode: "next" }] });
    const last = (await runs()).filter((r) => r.input === "also add tests").at(-1)!;
    expect(last.args).toEqual(expect.arrayContaining(["--write", "--resume", session]));
  });

  it("runs several queued messages in order, one turn each", async () => {
    const id = await start({ prompt: "[slow] one", cwd: "proj", mode: "agent", provider: "late" });
    await running(id);
    await send(id, "two");
    await send(id, "three");
    const done = await result(id);
    expect(done.outcome.turns.map((t: { text: string }) => t.text.split(" session=")[0])).toEqual(["turn: [slow] one", "turn: two"]);
    expect(done.outcome.text).toMatch(/^turn: three /);
    expect(done.messages.map((m: { state: string }) => m.state)).toEqual(["delivered", "delivered"]);
  });

  it("interrupts a turn when the session id is known before it ends (--session-id)", async () => {
    const id = await start({ prompt: "[hang] the wrong approach", cwd: "proj", mode: "write", provider: "picked" });
    await running(id);
    await sleep(300); // the CLI has read its prompt and started the session
    const started = Date.now();
    const { body } = await send(id, "stop: use the other branch", "interrupt");
    expect(body).toMatchObject({ accepted: true, message_id: "m1", note: expect.stringMatching(/being stopped/) });
    const done = await result(id);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(done.status).toBe("succeeded");
    expect(done.outcome.turns[0]).toMatchObject({ turn: 1, ok: false, interrupted: true });
    const first = (await runs()).find((r) => r.input === "[hang] the wrong approach")!;
    const picked = first.args[first.args.indexOf("--session-id") + 1];
    expect(picked).toMatch(/^[0-9a-f-]{36}$/);
    expect(done.outcome.text).toBe(`turn: stop: use the other branch session=${picked} resumed=${picked}`);
  });

  it("interrupts a turn whose CLI streams its session id", async () => {
    const id = await start({ prompt: "[hang] long work", cwd: "proj", mode: "write", provider: "stream" });
    await running(id);
    await sleep(300); // the first line, with the session id, is out by now
    const { body } = await send(id, "new direction", "interrupt");
    expect(body.note).toMatch(/being stopped/);
    const done = await result(id);
    expect(done.outcome.text).toMatch(/^turn: new direction session=(\S+) resumed=\1$/);
  });

  it("queues an interrupt it cannot deliver safely, and says so", async () => {
    const id = await start({ prompt: "[slow] work", cwd: "proj", mode: "write", provider: "late" });
    await running(id);
    const { body } = await send(id, "urgent", "interrupt");
    expect(body).toMatchObject({ accepted: true, state: "queued", note: expect.stringMatching(/queued instead/) });
    const done = await result(id);
    expect(done.outcome.turns[0]).toMatchObject({ ok: true });
    expect(done.outcome.text).toMatch(/^turn: urgent /);
  });

  it("refuses messages to providers without sessions, or without them in that mode", async () => {
    const id = await start({ prompt: "a question", provider: "plain" }, "ask");
    const { body, isError } = await send(id, "and another");
    expect(isError).toBe(true);
    expect(body.error).toMatch(/plain keeps no session/);
    const eph = await start({ prompt: "[slow] q", provider: "ephemeral" }, "ask");
    const r = await send(eph, "more");
    expect(r.isError).toBe(true);
    expect(r.body.error).toMatch(/ephemeral keeps no session in ask mode/);
    await result(id);
    await result(eph);
  });

  it("works on ask tasks with a provider that keeps sessions", async () => {
    const id = await start({ prompt: "[slow] first question", provider: "stream" }, "ask");
    await running(id);
    await send(id, "follow-up question");
    const done = await result(id);
    expect(done.outcome.text).toMatch(/^turn: follow-up question session=(\S+) resumed=\1$/);
  });

  it("refuses queued messages when the turn fails, and when the task is canceled", async () => {
    const failing = await start({ prompt: "[slow] [fail] go", cwd: "proj", mode: "write", provider: "late" });
    await running(failing);
    await send(failing, "next step");
    const failed = await result(failing);
    expect(failed.status).toBe("failed");
    expect(failed.messages[0]).toMatchObject({ state: "refused", reason: expect.stringMatching(/previous turn failed/) });

    const hanging = await start({ prompt: "[hang] go", cwd: "proj", mode: "write", provider: "late" });
    await running(hanging);
    await send(hanging, "next step");
    await call(hubUrl, TOKEN, "cancel_task", { task_id: hanging });
    const canceled = await result(hanging);
    expect(canceled.messages[0]).toMatchObject({ state: "refused", reason: expect.stringMatching(/canceled/) });
  });

  it("refuses messages to finished tasks, pointing at session_id", async () => {
    const id = await start({ prompt: "quick", cwd: "proj", mode: "agent", provider: "late" });
    const done = await result(id);
    const { body, isError } = await send(id, "more");
    expect(isError).toBe(true);
    expect(body.error).toContain(`provider late and session_id ${done.outcome.sessionId}`);
  });

  it("reports message and turn changes through task_updates", async () => {
    const { body: before } = await call(hubUrl, TOKEN, "task_updates", {});
    const id = await start({ prompt: "[slow] watch me", cwd: "proj", mode: "agent", provider: "late" });
    await running(id);
    await send(id, "then this");
    const { body: mid } = await call(hubUrl, TOKEN, "task_updates", { since: before.cursor });
    expect(mid.tasks.find((t: { id: string }) => t.id === id)).toMatchObject({ turn: 1, messages: [{ id: "m1", state: "queued" }] });
    await result(id);
    const { body: after } = await call(hubUrl, TOKEN, "task_updates", { since: mid.cursor });
    expect(after.tasks.find((t: { id: string }) => t.id === id)).toMatchObject({ turn: 2, messages: [{ state: "delivered" }], outcome: { ok: true, turns: 1 } });
  });

  it("forwards messages to a task running on a fleet worker, and mirrors their state", async () => {
    const id = await start({ prompt: "[slow] remote work", cwd: "proj", mode: "write", provider: "late@worker", machine: "worker" });
    await running(id);
    // The worker's task id reaches the hub with the first call's answer; give it a moment.
    await sleep(200);
    const { body } = await send(id, "remote follow-up");
    expect(body).toMatchObject({ accepted: true, message_id: "m1", note: expect.stringMatching(/worker/) });
    const done = await result(id);
    expect(done.status).toBe("succeeded");
    expect(done.outcome.text).toMatch(/^turn: remote follow-up session=(\S+) resumed=\1$/);
    expect(done.messages[0].state).toBe("delivered");
  });
});
