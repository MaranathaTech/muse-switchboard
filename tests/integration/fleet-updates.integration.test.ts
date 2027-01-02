import { mkdtemp, realpath } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { Fleet } from "../../src/fleet/fleet.js";
import { FleetUpdates } from "../../src/fleet/updates.js";

const MIN = 60_000;
const servers: Server[] = [];
afterAll(async () => Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))));

/** A stand-in worker switchboard over real MCP HTTP that records which tools the hub called. */
async function fakeWorker(name: string, opts: { autoUpdate: boolean; updateTools: boolean; followsHub?: boolean }) {
  const token = Array.from({ length: 48 }, (_, i) => "0123456789abcdef"[(i * 7) % 16]).join("");
  const calls: string[] = [];
  const reply = (body: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(body) }] });
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const mcp = new McpServer({ name: "fake-worker", version: "1.2.0" });
    mcp.registerTool("switchboard_providers", { inputSchema: {} }, async () => {
      calls.push("switchboard_providers");
      return reply({ machine: { name, version: "1.2.0", capacity: { running: 0, queued: 0, max: 4 } }, providers: [] });
    });
    if (opts.updateTools) {
      // A current worker takes the hub's commit and echoes it as target; an older one ignores the argument.
      const seen = (a: { commit?: string }) => (opts.followsHub && a.commit ? `@${a.commit}` : "");
      mcp.registerTool("check_update", { inputSchema: { commit: z.string().optional() } }, async (a) => {
        calls.push(`check_update${seen(a)}`);
        const hub = opts.followsHub && a.commit ? { target: a.commit, ahead: false } : {};
        return reply({ current: { version: "1.2.0", commit: "aaa" }, latest: { version: "1.3.0", commit: "bbb" }, behind: 3, updateAvailable: true, canUpdate: true, autoUpdate: opts.autoUpdate, ...hub });
      });
      mcp.registerTool("update_switchboard", { inputSchema: { confirm: z.literal(true), commit: z.string().optional() } }, async (a) => {
        calls.push(`update_switchboard${seen(a)}`);
        return reply({ started: true });
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => void transport.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res, JSON.parse(Buffer.concat(chunks).toString() || "null"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { calls, peer: { name, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, token } };
}

describe("a hub asks workers behind it to update", () => {
  it("nudges a willing worker once, never asks one with automatic updates off, and skips an older one", async () => {
    const willing = await fakeWorker("willing", { autoUpdate: true, updateTools: true });
    const manual = await fakeWorker("manual", { autoUpdate: false, updateTools: true });
    const old = await fakeWorker("old", { autoUpdate: true, updateTools: false });
    const fleet = new Fleet({ peers: async () => [willing.peer, manual.peer, old.peer] });
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-fleet-upd-")));
    const clock = { t: 10 * MIN };
    const updates = new FleetUpdates({ enabled: true, file: path.join(dir, "fleet-update.json"), hubVersion: "1.3.0", hubCommit: async () => "bbb", peers: () => fleet.onlinePeers(), now: () => clock.t, startedAt: 0 });
    fleet.updateView = (name) => updates.view(name);

    await fleet.refresh();
    await updates.tick();
    clock.t += 45 * MIN;
    await fleet.refresh();
    await updates.tick();

    expect(willing.calls.filter((c) => c !== "switchboard_providers")).toEqual(["check_update", "update_switchboard"]);
    expect(manual.calls.filter((c) => c !== "switchboard_providers")).toEqual(["check_update", "check_update"]);
    expect(old.calls.filter((c) => c !== "switchboard_providers")).toEqual([]);
    const byName = Object.fromEntries(fleet.statuses().map((s) => [s.name, s.update]));
    expect(byName.willing).toMatchObject({ result: "started" });
    expect(byName.manual).toMatchObject({ result: "declined", reason: expect.stringMatching(/automatic updates are off/) });
    expect(byName.old).toMatchObject({ result: "unsupported" });
    expect(JSON.stringify(fleet.statuses())).not.toContain(willing.peer.token);
  });

  it("moves a current worker to the hub's own commit, even with its automatic updates off", async () => {
    const follower = await fakeWorker("follower", { autoUpdate: false, updateTools: true, followsHub: true });
    const fleet = new Fleet({ peers: async () => [follower.peer] });
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-fleet-upd-")));
    const updates = new FleetUpdates({ enabled: true, file: path.join(dir, "fleet-update.json"), hubVersion: "1.3.0", hubCommit: async () => "bbb000000000", peers: () => fleet.onlinePeers(), now: () => 10 * MIN, startedAt: 0 });
    await fleet.refresh();
    await updates.tick();
    expect(follower.calls.filter((c) => c !== "switchboard_providers")).toEqual(["check_update@bbb000000000", "update_switchboard@bbb000000000"]);
    expect(updates.view("follower")).toMatchObject({ result: "started" });
  });
});
