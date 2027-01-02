import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi, afterEach } from "vitest";
import { buildApp, type App } from "../../src/app.js";
import { mergeProviders, type AppConfig } from "../../src/config.js";
import { createHttpServer } from "../../src/mcp/httpServer.js";
import { fakeProviders, TOKEN } from "./helpers.js";

let server: Server;
let app: App;
let baseUrl: string;
let root: string;

async function start(
  writeProviders: AppConfig["writeProviders"],
  memorySources: AppConfig["memorySources"] = [],
  browsers: AppConfig["browsers"] = [],
  extra: Parameters<typeof fakeProviders>[0] = {},
) {
  // macOS tmpdir is a symlink (/var -> /private/var); roots are always realpaths, as loadConfig makes them.
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-root-")));
  await mkdir(path.join(root, "proj"));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ version: "0.1.0" }));
  await writeFile(path.join(root, "proj", "CLAUDE.md"), "# Proj\nUse pnpm. token: sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234\n");
  const config: AppConfig = {
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    roots: [root],
    writeProviders,
    memorySources,
    home: path.join(root, ".home"),
    appDir: root,
    selfUpdate: true,
    autoUpdate: false,
    browsers,
    machineName: "test-hub",
    fleetFile: path.join(root, "fleet.json"),
    maxConcurrent: 4,
    askTimeoutMs: 20_000,
    attemptTimeoutMs: 5_000,
    taskTimeoutMs: 20_000,
    maxPromptChars: 1000,
    stateDir: path.join(root, ".state"),
    tierOrder: ["free", "subscription", "local"],
    maxAttempts: 4,
    strategy: "best_fit",
    taskPriority: {},
    providers: mergeProviders(
      fakeProviders({
        limited: { behavior: "quota", priority: 1 },
        primary: { behavior: "ok", priority: 2 },
        expert: { behavior: "ok", priority: 5, tier: "subscription", quality: { reasoning: 10 } },
        backup: { behavior: "ok", priority: 3, tier: "subscription" },
        where: { behavior: "cwd", priority: 99, tier: "local" },
        surfer: { behavior: "ok", priority: 98, tier: "local", browser: { headless: { ask: ["--browse"] } } },
        sloth: { behavior: "slow", priority: 97, tier: "local" },
        resumable: { behavior: "claude-json", parser: "claude-json", priority: 4, tier: "subscription", resumeArgs: ["--resume", "{session}"] },
        ...extra,
      }),
    ),
  };
  app = await buildApp(config);
  server = createHttpServer(app.switchboard, { token: TOKEN, maxPromptChars: config.maxPromptChars });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function connect(token = TOKEN): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0].text;
  return { isError: !!res.isError, body: JSON.parse(text) };
}

describe("MCP over HTTP", () => {
  beforeAll(() => start([]));
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("serves a health check that shows task counts only with the token", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const open = await res.json();
    // The version stays public: a released updater reads it, without a token, to confirm an upgrade.
    expect(open).toEqual({ ok: true, version: expect.any(String) });
    const authed = await fetch(`${baseUrl}/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(await authed.json()).toMatchObject({ ok: true, version: expect.any(String), tasks: { running: expect.any(Number), queued: expect.any(Number) } });
    const wrong = await fetch(`${baseUrl}/health`, { headers: { authorization: `Bearer ${"w".repeat(48)}` } });
    expect(await wrong.json()).toEqual({ ok: true, version: expect.any(String) });
  });

  it("refuses browser origins other than loopback and the tailnet, and allows requests with no Origin", async () => {
    const post = (origin?: string) =>
      fetch(`${baseUrl}/health`, { headers: origin ? { origin } : {} });
    expect((await post("https://evil.example")).status).toBe(403);
    expect((await post("null")).status).toBe(403);
    expect((await post("https://evil.example.ts.net.attacker.com")).status).toBe(403);
    expect((await post()).status).toBe(200);
    expect((await post("https://thinkstation.tailaff259.ts.net")).status).toBe(200);
    expect((await post("http://localhost:5173")).status).toBe(200);
    expect((await post("http://127.0.0.1:8790")).status).toBe(200);
    expect((await post("http://[::1]:8790")).status).toBe(200);
    const mcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" },
    });
    expect(mcp.status).toBe(403);
  });

  it("rejects missing and wrong tokens", async () => {
    const none = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/Bearer/);
    await expect(connect("w".repeat(48))).rejects.toThrow();
  });

  it("logs one line per request with the caller and MCP method, never the token or prompt", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const client = await connect();
      await call(client, "ask", { prompt: "secret prompt text", provider: "primary" });
      await client.close();
      await fetch(`${baseUrl}/mcp?token=leaked-query-value`, { method: "POST", body: "{}", headers: { "content-type": "application/json", "tailscale-user-login": "someone@example.com" } });
    } finally {
      spy.mockRestore();
    }
    const requests = lines.filter((l) => l.includes('"msg":"request"')).map((l) => JSON.parse(l));
    expect(requests).toContainEqual(expect.objectContaining({ method: "POST", path: "/mcp", status: 200, rpc: "tools/call ask" }));
    expect(requests).toContainEqual(expect.objectContaining({ status: 401, path: "/mcp", claimedPeer: "someone@example.com" }));
    expect(requests.some((r) => "peer" in r)).toBe(false);
    expect(requests.every((r) => typeof r.ms === "number")).toBe(true);
    const all = lines.join("");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain("secret prompt text");
    expect(all).not.toContain("leaked-query-value");
    expect(lines.some((l) => l.includes("rejected unauthenticated request"))).toBe(false);
  });

  it("lists the tools", async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["ask", "cancel_task", "check_update", "delegate", "fanout", "get_instructions", "get_task", "list_memories", "list_projects", "list_tasks", "read_memory", "send_message", "set_routing", "switchboard_providers", "task_updates", "update_switchboard"]);
    await client.close();
  });

  it("auto-routes an ask past a rate-limited provider and records the cooldown", async () => {
    const client = await connect();
    const { body } = await call(client, "ask", { prompt: "what is 2+2" });
    expect(body).toMatchObject({ status: "succeeded", outcome: { ok: true, provider: "primary" } });
    expect(body.outcome.text).toContain("what is 2+2");
    expect(body.outcome.attempts.map((a: { outcome: string }) => a.outcome)).toEqual(["quota", "ok"]);

    const { body: status } = await call(client, "switchboard_providers");
    const limited = status.providers.find((p: { id: string }) => p.id === "limited");
    expect(limited).toMatchObject({ installed: true, readyNow: false, provider: { lastFailureKind: "quota" } });
    expect(limited.provider.cooldownRemainingMs).toBeGreaterThan(0);
    await client.close();
  });

  it("fans out to several distinct providers", async () => {
    const client = await connect();
    const { body } = await call(client, "fanout", { prompt: "compare", count: 2 });
    expect(body.status).toBe("succeeded");
    expect(body.outcome.answers.map((a: { provider: string; ok: boolean }) => [a.provider, a.ok])).toEqual([
      ["primary", true],
      ["backup", true],
    ]);
    await client.close();
  });

  it("delegates an agent task inside an allowed project and returns a resumable session", async () => {
    const client = await connect();
    const { body } = await call(client, "delegate", { prompt: "review", cwd: "proj", provider: "resumable" });
    expect(body.outcome).toMatchObject({ ok: true, provider: "resumable", sessionId: "sess-1" });
    const resumed = await call(client, "delegate", { prompt: "continue", cwd: "proj", provider: "resumable", session_id: "sess-1" });
    expect(resumed.body.outcome.ok).toBe(true);
    await client.close();
  });

  it("refuses write mode when disabled, paths outside the roots, and orphan session ids", async () => {
    const client = await connect();
    const write = await call(client, "delegate", { prompt: "edit", cwd: "proj", mode: "write" });
    expect(write).toMatchObject({ isError: true, body: { error: expect.stringMatching(/write mode is disabled/) } });
    const outside = await call(client, "delegate", { prompt: "x", cwd: "/etc" });
    expect(outside).toMatchObject({ isError: true, body: { error: expect.stringMatching(/outside the allowed roots/) } });
    const escape = await call(client, "delegate", { prompt: "x", cwd: "../../.." });
    expect(escape.isError).toBe(true);
    const orphan = await call(client, "delegate", { prompt: "x", session_id: "abc" });
    expect(orphan.body.error).toMatch(/requires provider/);
    await client.close();
  });

  it("redacts the switchboard token and secret-shaped text from answers", async () => {
    const client = await connect();
    const { body } = await call(client, "ask", { prompt: `echo ${TOKEN} and sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234`, provider: "primary" });
    expect(body.outcome.ok).toBe(true);
    expect(body.outcome.text).not.toContain(TOKEN);
    expect(body.outcome.text).not.toContain("sk-proj-AbCd");
    expect(body.outcome.text).toContain("[redacted secret]");
    await client.close();
  });

  it("caps the number of task priority tags", async () => {
    const client = await connect();
    for (let i = 0; i < 50; i++) await call(client, "set_routing", { task_priority: { task: `t${i}`, providers: ["primary"] } });
    const over = await call(client, "set_routing", { task_priority: { task: "t50", providers: ["primary"] } });
    expect(over).toMatchObject({ isError: true, body: { error: expect.stringMatching(/50/) } });
    for (let i = 0; i < 50; i++) await call(client, "set_routing", { task_priority: { task: `t${i}`, providers: [] } });
    await client.close();
  });

  it("logs every call in a JSON-RPC batch", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (lines.push(String(chunk)), true));
    try {
      await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: {} } },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ask", arguments: { prompt: "x" } } },
        ]),
      });
    } finally {
      spy.mockRestore();
    }
    const logged = lines.filter((l) => l.includes('"msg":"request"')).map((l) => JSON.parse(l).rpc);
    expect(logged).toContain("batch 2: tools/call list_tasks, tools/call ask");
  });

  it("lets Muse follow a task to completion with task_updates", async () => {
    const client = await connect();
    const { body: snap } = await call(client, "task_updates", {});
    expect(typeof snap.cursor).toBe("number");
    const started = await call(client, "ask", { prompt: "take your time", provider: "sloth", wait_seconds: 0 });
    const id = started.body.task_id;
    let cursor = snap.cursor;
    let finished: { id: string; status: string; outcome?: { ok: boolean; provider?: string; text?: string } } | undefined;
    for (let i = 0; i < 10 && !finished; i++) {
      const { body } = await call(client, "task_updates", { since: cursor, wait_seconds: 5 });
      expect(body.cursor).toBeGreaterThanOrEqual(cursor);
      cursor = body.cursor;
      finished = body.tasks.find((t: { id: string; status: string }) => t.id === id && t.status === "succeeded");
    }
    expect(finished?.outcome).toMatchObject({ ok: true, provider: "sloth" });
    expect(finished?.outcome?.text).toContain("slow answer: take your time");
    const { body: quiet } = await call(client, "task_updates", { since: cursor });
    expect(quiet.tasks.find((t: { id: string }) => t.id === id)).toBeUndefined();
    await client.close();
  });

  it("scrubs fleet tokens from answers even when fleet.json won't validate", async () => {
    const peerToken = "q".repeat(48);
    await writeFile(path.join(root, "fleet.json"), JSON.stringify([{ name: "Bad Name", url: "nope", token: peerToken }]));
    const client = await connect();
    const { body } = await call(client, "ask", { prompt: `echo ${peerToken}`, provider: "primary" });
    expect(body.outcome.ok).toBe(true);
    expect(body.outcome.text).not.toContain(peerToken);
    await client.close();
    await writeFile(path.join(root, "fleet.json"), "[]");
  });

  it("enforces the prompt size limit", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "ask", arguments: { prompt: "x".repeat(1001) } });
    expect(res.isError).toBe(true);
    await client.close();
  });

  it("returns a task id immediately with wait_seconds 0, then get_task waits for the result", async () => {
    const client = await connect();
    const { body } = await call(client, "ask", { prompt: "later", provider: "backup", wait_seconds: 0 });
    expect(body.task_id).toMatch(/^[0-9a-f-]{36}$/);
    const done = await call(client, "get_task", { task_id: body.task_id, wait_seconds: 10 });
    expect(done.body).toMatchObject({ status: "succeeded", outcome: { provider: "backup" } });
    const listed = await call(client, "list_tasks");
    expect(listed.body.tasks.some((t: { id: string }) => t.id === body.task_id)).toBe(true);
    await client.close();
  });

  it("runs ask in an empty scratch directory, not in a project root", async () => {
    const client = await connect();
    const { body } = await call(client, "ask", { prompt: "pwd", provider: "where" });
    expect(body.outcome.text).toBe(path.join(root, ".state", "ask-scratch"));
    await client.close();
  });

  it("routes best fit by default and honors a per-call free_first override", async () => {
    const client = await connect();
    const best = await call(client, "ask", { prompt: "prove it", task: ["reasoning"] });
    expect(best.body.outcome.provider).toBe("expert");
    const cheap = await call(client, "ask", { prompt: "prove it", task: ["reasoning"], strategy: "free_first" });
    expect(cheap.body.outcome.provider).toBe("primary");
    await client.close();
  });

  it("changes the default strategy with set_routing and persists it", async () => {
    const client = await connect();
    const set = await call(client, "set_routing", { strategy: "free_first" });
    expect(set.body).toMatchObject({ strategy: "free_first" });
    const saved = JSON.parse(await readFile(path.join(root, ".state", "settings.json"), "utf8"));
    expect(saved.strategy).toBe("free_first");

    const routed = await call(client, "ask", { prompt: "prove it", task: ["reasoning"] });
    expect(routed.body.outcome.provider).toBe("primary");
    const { body: status } = await call(client, "switchboard_providers");
    expect(status.routing.strategy).toBe("free_first");

    await call(client, "set_routing", { strategy: "best_fit" });
    expect((await call(client, "ask", { prompt: "prove it", task: ["reasoning"] })).body.outcome.provider).toBe("expert");
    const bad = await client.callTool({ name: "set_routing", arguments: { strategy: "cheapest" } });
    expect(bad.isError).toBe(true);
    await client.close();
  });

  it("sets a provider priority for a task with set_routing, persists it, and clears it", async () => {
    const client = await connect();
    const set = await call(client, "set_routing", { task_priority: { task: "code", providers: ["backup", "primary"] } });
    expect(set.body.taskPriority).toEqual({ code: ["backup", "primary"] });
    const saved = JSON.parse(await readFile(path.join(root, ".state", "settings.json"), "utf8"));
    expect(saved.taskPriority).toEqual({ code: ["backup", "primary"] });
    expect((await call(client, "ask", { prompt: "x", task: ["code"] })).body.outcome.provider).toBe("backup");
    expect((await call(client, "ask", { prompt: "x", task: ["reasoning"] })).body.outcome.provider).toBe("expert");
    const unknown = await call(client, "set_routing", { task_priority: { task: "code", providers: ["nope"] } });
    expect(unknown).toMatchObject({ isError: true, body: { error: expect.stringMatching(/unknown provider.*nope/) } });
    const cleared = await call(client, "set_routing", { task_priority: { task: "code", providers: [] } });
    expect(cleared.body.taskPriority).toEqual({});
    const empty = await client.callTool({ name: "set_routing", arguments: {} });
    expect(empty.isError).toBe(true);
    await client.close();
  });

  it("serves the orchestration brief and version, and announces them at connect", async () => {
    const client = await connect();
    const { body } = await call(client, "get_instructions");
    expect(body.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(body.instructions).toMatch(/orchestrator/i);
    expect(body.instructions).toContain("get_instructions");
    expect(client.getInstructions()).toContain("get_instructions");
    await client.close();
  });

  it("reports the version and why it cannot update, and needs confirm to update", async () => {
    const client = await connect();
    const { body } = await call(client, "check_update");
    expect(body).toMatchObject({ canUpdate: false, updateAvailable: false, reason: expect.stringMatching(/not a git checkout/) });
    expect(body.current.version).toMatch(/^\d+\.\d+\.\d+/);
    const unconfirmed = await client.callTool({ name: "update_switchboard", arguments: {} });
    expect(unconfirmed.isError).toBe(true);
    const refused = await call(client, "update_switchboard", { confirm: true });
    expect(refused).toMatchObject({ isError: true, body: { error: expect.stringMatching(/up to date|Cannot update/) } });
    for (const commit of ["--all", "HEAD~1", "ABCDEF1", "abc"]) {
      expect((await client.callTool({ name: "check_update", arguments: { commit } })).isError).toBe(true);
      expect((await client.callTool({ name: "update_switchboard", arguments: { confirm: true, commit } })).isError).toBe(true);
    }
    await client.close();
  });

  it("refuses browser requests until the user opts in", async () => {
    const client = await connect();
    const off = await call(client, "ask", { prompt: "open a page", browser: "headless" });
    expect(off).toMatchObject({ isError: true, body: { error: expect.stringMatching(/SWITCHBOARD_BROWSER/) } });
    await client.close();
  });

  it("says memories are off until the user opts in", async () => {
    const client = await connect();
    const off = await call(client, "list_memories", {});
    expect(off).toMatchObject({ isError: true, body: { error: expect.stringMatching(/SWITCHBOARD_MEMORIES/) } });
    await client.close();
  });

  it("lists projects under the allowed roots", async () => {
    const client = await connect();
    const { body } = await call(client, "list_projects");
    expect(body.projects.map((p: { name: string }) => p.name)).toEqual(["proj"]);
    await client.close();
  });
});

describe("write mode limited to listed providers", () => {
  beforeAll(() => start(["backup"]));
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("routes write work only to providers allowed to write", async () => {
    const client = await connect();
    const { body } = await call(client, "delegate", { prompt: "edit", cwd: "proj", mode: "write" });
    expect(body.outcome).toMatchObject({ ok: true, provider: "backup" });
    expect(body.outcome.text).toContain("--write");
    const agent = await call(client, "delegate", { prompt: "review", cwd: "proj", mode: "agent" });
    expect(agent.body.outcome.provider).toBe("primary");
    await client.close();
  });

  it("delegates as write by default, and read-only when the pinned provider may not write", async () => {
    const client = await connect();
    const { body } = await call(client, "delegate", { prompt: "fix it", cwd: "proj" });
    expect(body).toMatchObject({ kind: "delegate:write", outcome: { ok: true, provider: "backup" } });
    const pinned = await call(client, "delegate", { prompt: "look", cwd: "proj", provider: "primary" });
    expect(pinned.body).toMatchObject({ kind: "delegate:agent", outcome: { ok: true, provider: "primary" } });
    await client.close();
  });

  it("tells Muse which providers may write", async () => {
    const client = await connect();
    const { body } = await call(client, "switchboard_providers");
    const canWrite = Object.fromEntries(body.providers.map((p: { id: string; canWrite: boolean }) => [p.id, p.canWrite]));
    expect(canWrite).toMatchObject({ backup: true, primary: false, expert: false });
    await client.close();
  });

  it("refuses write mode pinned to a provider that may not write, and says which may", async () => {
    const client = await connect();
    const pinned = await call(client, "delegate", { prompt: "edit", cwd: "proj", mode: "write", provider: "primary" });
    expect(pinned).toMatchObject({ isError: true, body: { error: expect.stringMatching(/primary may not write.*backup/) } });
    await client.close();
  });
});

describe("memories shared with Muse", () => {
  beforeAll(() => start([], ["projects"]));
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("lists, searches and reads memories with secrets redacted", async () => {
    const client = await connect();
    const { body } = await call(client, "list_memories", { query: "pnpm" });
    expect(body.sources).toEqual(["projects"]);
    expect(body.memories.map((m: { id: string }) => m.id)).toEqual(["projects:proj/CLAUDE.md"]);
    const read = await call(client, "read_memory", { id: "projects:proj/CLAUDE.md" });
    expect(read.body.content).toContain("Use pnpm.");
    expect(read.body.content).not.toContain("sk-proj");
    const missing = await call(client, "read_memory", { id: "claude:CLAUDE.md" });
    expect(missing).toMatchObject({ isError: true, body: { error: expect.stringMatching(/not found/) } });
    await client.close();
  });
});

describe("browser access", () => {
  beforeAll(() => start(["surfer"], [], ["headless"]));
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("tells a hub what this machine can take: capacity, and each provider's modes, browsers and priority", async () => {
    const client = await connect();
    const { body } = await call(client, "switchboard_providers");
    expect(body.machine).toMatchObject({ name: expect.any(String), version: expect.stringMatching(/^\d+\./), capacity: { running: 0, queued: 0, max: 4 } });
    const surfer = body.providers.find((p: { id: string }) => p.id === "surfer");
    expect(surfer).toMatchObject({ modes: ["ask", "agent", "write"], browsers: { headless: ["ask"] }, priority: 98, quotaScope: "provider", tier: "local" });
    await client.close();
  });

  it("routes a headless browsing ask to a provider that can browse, and refuses Chrome when only headless is on", async () => {
    const client = await connect();
    const { body } = await call(client, "ask", { prompt: "title of example.com", browser: "headless" });
    expect(body.outcome).toMatchObject({ ok: true, provider: "surfer" });
    expect(body.outcome.text).toContain("--browse");
    const chrome = await call(client, "ask", { prompt: "x", browser: "chrome" });
    expect(chrome).toMatchObject({ isError: true, body: { error: expect.stringMatching(/chrome.*not allowed|allowed: headless/i) } });
    const flag = await client.callTool({ name: "ask", arguments: { prompt: "x", model: "--auto" } });
    expect(flag.isError).toBe(true);
    const readOnly = await call(client, "delegate", { prompt: "x", cwd: "proj", mode: "agent", browser: "headless" });
    expect(readOnly).toMatchObject({ isError: true, body: { error: expect.stringMatching(/read-only/) } });
    await client.close();
  });
});

describe("browsing with writes off", () => {
  beforeAll(() => start([], [], ["headless"]));
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("refuses browsing, which runs a coding agent, until writes are allowed", async () => {
    const client = await connect();
    const noWrite = await call(client, "ask", { prompt: "x", browser: "headless" });
    expect(noWrite).toMatchObject({ isError: true, body: { error: expect.stringMatching(/SWITCHBOARD_ALLOW_WRITE/) } });
    await client.close();
  });
});

describe("rejected-request logging under a flood", () => {
  let flood: Server;
  let floodUrl: string;
  beforeAll(async () => {
    await start([]);
    flood = createHttpServer(app.switchboard, { token: TOKEN, maxPromptChars: 1000, rejectLogWindowMs: 400, rejectLogLines: 5 });
    await new Promise<void>((r) => flood.listen(0, "127.0.0.1", r));
    floodUrl = `http://127.0.0.1:${(flood.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => flood.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("caps 401 request lines per window and sums the rest in one warn", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${floodUrl}/mcp?i=${i}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
        expect(res.status).toBe(401);
      }
      await new Promise((r) => setTimeout(r, 600));
    } finally {
      spy.mockRestore();
    }
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed.filter((l) => l.msg === "request" && l.status === 401)).toHaveLength(5);
    const warns = parsed.filter((l) => l.msg === "rejected unauthenticated requests");
    expect(warns).toEqual([expect.objectContaining({ level: "warn", count: 12, suppressedLines: 7 })]);
    expect(lines.join("")).not.toContain("?i=");
  });
});

describe("write failover after a quota error (round 21)", () => {
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it("hands the task to the next agent when the first hit its quota before editing anything", async () => {
    await start("all");
    execFileSync("git", ["-C", path.join(root, "proj"), "init", "-q"]);
    const client = await connect();
    const { body } = await call(client, "delegate", { prompt: "edit", cwd: "proj", mode: "write" });
    expect(body.outcome).toMatchObject({ ok: true, provider: "primary" });
    expect(body.outcome.attempts.map((a: { lane: string; outcome: string }) => [a.lane, a.outcome])).toEqual([["limited", "quota"], ["primary", "ok"]]);
    await client.close();
  });

  it("stops, with no second agent, when the first edited files before its quota error", async () => {
    await start("all", [], [], { scribbler: { behavior: "edit-then-quota", priority: 0 } });
    execFileSync("git", ["-C", path.join(root, "proj"), "init", "-q"]);
    const client = await connect();
    const { body } = await call(client, "delegate", { prompt: "edit", cwd: "proj", mode: "write" });
    expect(body.outcome.ok).toBe(false);
    expect(body.outcome.error).toMatch(/scribbler failed \(quota\).*partly edited/);
    expect(body.outcome.attempts).toHaveLength(1);
    await client.close();
  });

  it("fails over in a folder that is not a git repo", async () => {
    await start("all");
    const client = await connect();
    const { body } = await call(client, "delegate", { prompt: "edit", cwd: "proj", mode: "write" });
    expect(body.outcome).toMatchObject({ ok: true, provider: "primary" });
    await client.close();
  });
});
