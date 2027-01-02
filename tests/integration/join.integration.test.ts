import { mkdtemp, readFile, realpath, stat } from "node:fs/promises";
import { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { announce, findHubs, JoinHub, keepJoined, ownDevices, setRemoved } from "../../src/fleet/join.js";
import { readFleet, writeFleet, type PeerConfig } from "../../src/fleet/store.js";
import { createHttpServer } from "../../src/mcp/httpServer.js";
import { loadConfig } from "../../src/config.js";
import type { Switchboard } from "../../src/service.js";
import { TOKEN } from "./helpers.js";

const WORKER_TOKEN = "worker-token-0123456789-abcdefghijklmn";
const node = (name: string, UserID: number, extra: object = {}) => ({ DNSName: `${name}.tail1.ts.net.`, UserID, Online: true, TailscaleIPs: [`100.64.0.${name.length}`], ...extra });
const status = (self: object, ...peers: object[]) => JSON.stringify({ Self: self, Peer: Object.fromEntries(peers.map((p, i) => [`k${i}`, p])) });
const HUB_VIEW = status(node("hub", 1), node("worker", 1), node("tagged", 1, { Tags: ["tag:ci"] }), node("stranger", 2));
const WORKER_VIEW = status(node("worker", 1), node("hub", 1), node("stranger", 2), node("tagged", 1, { Tags: ["tag:ci"] }));

const servers: Server[] = [];
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))));

let file: string;
let checked: PeerConfig[];
let problem: string | undefined;
beforeEach(async () => {
  file = path.join(await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-join-"))), "fleet.json");
  checked = [];
  problem = undefined;
});
const hub = (opts: Partial<ConstructorParameters<typeof JoinHub>[0]> = {}) =>
  new JoinHub({ fleetFile: file, status: async () => HUB_VIEW, check: async (p) => (checked.push(p), problem), ...opts });
const req = (over: object = {}) => ({ name: "worker", dns: "worker.tail1.ts.net", token: WORKER_TOKEN, ...over });

async function listen(opts: { join?: JoinHub; worker?: boolean }) {
  const server = createHttpServer({} as Switchboard, { token: TOKEN, maxPromptChars: 1000, ...opts });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
/** Sends https://<device>.tail1.ts.net/... to a local server, recording where the caller meant to go. */
const via = (base: string, seen: string[] = []): typeof fetch => (input, init) => {
  const u = new URL(String(input));
  seen.push(u.origin);
  return fetch(base + u.pathname, init);
};

describe("workers join their hub by themselves", () => {
  it("adds a worker end to end, in a private file, without echoing its token", async () => {
    let joined = 0;
    const base = await listen({ join: hub({ onJoined: () => joined++ }) });
    const seen: string[] = [];
    const opts = { hub: "hub", name: "mac", token: WORKER_TOKEN, status: async () => WORKER_VIEW, fetch: via(base, seen) };
    const r = await announce(opts);
    expect(r).toEqual({ joined: true, hub: "hub.tail1.ts.net", name: "mac" });
    expect(seen).toEqual(["https://hub.tail1.ts.net"]);
    expect(await readFleet(file)).toEqual([{ name: "mac", url: "https://worker.tail1.ts.net/mcp", token: WORKER_TOKEN }]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(joined).toBe(1);
    // Renewing changes nothing and does not test the worker again.
    expect(await announce(opts)).toMatchObject({ joined: true });
    expect(checked).toHaveLength(1);
    expect(joined).toBe(1);
  });

  it("refuses machines of other users, tagged machines and unknown names, before using the token", async () => {
    for (const dns of ["stranger.tail1.ts.net", "tagged.tail1.ts.net", "evil.example.com", "hub.tail1.ts.net", "127.0.0.1"])
      await expect(hub().handle(req({ dns })), dns).rejects.toMatchObject({ status: 403 });
    expect(checked).toEqual([]);
    expect(await readFleet(file)).toEqual([]);
  });

  it("accepts nobody when the hub itself is tagged", async () => {
    const view = status(node("hub", 9, { Tags: ["tag:x"] }), node("worker", 9));
    await expect(hub({ status: async () => view }).handle(req())).rejects.toMatchObject({ status: 403 });
    expect(ownDevices(view)).toEqual({ others: [] });
  });

  it("refuses a token that does not work on the worker, and keeps the entry it had", async () => {
    const entry = { name: "worker", url: "https://worker.tail1.ts.net/mcp", token: WORKER_TOKEN };
    await writeFleet(file, [entry]);
    problem = "401";
    await expect(hub().handle(req({ token: "x".repeat(40) }))).rejects.toMatchObject({ status: 502 });
    expect(await readFleet(file)).toEqual([entry]);
  });

  it("renews the token of a worker added by hand, keeping its name, address and accounts", async () => {
    const entry = { name: "garage", url: "http://100.64.0.6:8790/mcp", token: "o".repeat(40), separateAccounts: true };
    await writeFleet(file, [entry]);
    expect(await hub().handle(req())).toEqual({ joined: true, name: "garage" });
    expect(await readFleet(file)).toEqual([{ ...entry, token: WORKER_TOKEN }]);
  });

  it("never replaces another worker that has the same name", async () => {
    const other = { name: "mac", url: "https://other.tail1.ts.net/mcp", token: "o".repeat(40) };
    await writeFleet(file, [other]);
    expect(await hub().handle(req({ name: "mac" }))).toEqual({ joined: true, name: "worker" });
    expect((await readFleet(file)).map((p) => [p.name, p.url])).toEqual([["mac", other.url], ["worker", "https://worker.tail1.ts.net/mcp"]]);
  });

  it("keeps a removed worker out until it is added again, even if it was removed during the check", async () => {
    await setRemoved(file, "https://worker.tail1.ts.net/mcp", true);
    await expect(hub().handle(req())).rejects.toMatchObject({ status: 403 });
    await setRemoved(file, "https://worker.tail1.ts.net/mcp", false);
    const during = hub({ check: async () => void (await setRemoved(file, "https://worker.tail1.ts.net/mcp", true)) });
    await expect(during.handle(req())).rejects.toMatchObject({ status: 403 });
    expect(await readFleet(file)).toEqual([]);
  });

  it("limits how often it is asked, and rejects malformed requests", async () => {
    const h = hub({ maxPerMinute: 2 });
    for (const bad of [undefined, {}, req({ token: "short" }), req({ name: "Bad Name" })]) await expect(h.handle(bad)).rejects.toMatchObject({ status: 400 });
    await h.handle(req());
    await h.handle(req());
    await expect(h.handle(req())).rejects.toMatchObject({ status: 429 });
  });

  it("sends the token only to the chosen hub, and only if this user owns it", async () => {
    const seen: string[] = [];
    for (const name of ["stranger", "tagged", "nowhere", "stranger.tail1.ts.net"])
      expect(await announce({ hub: name, name: "w", token: WORKER_TOKEN, status: async () => WORKER_VIEW, fetch: via("http://127.0.0.1:1", seen) })).toMatchObject({ joined: false });
    expect(seen).toEqual([]);
  });

  it("does not follow a redirect with the token", async () => {
    let mode: string | undefined;
    await announce({ hub: "hub", name: "w", token: WORKER_TOKEN, status: async () => WORKER_VIEW, fetch: async (_u, init) => ((mode = init?.redirect), new Response("{}")) });
    expect(mode).toBe("error");
  });

  it("keeps trying while the hub runs an older version, then joins", async () => {
    const older = await listen({});
    const newer = await listen({ join: hub() });
    let base = older;
    const stop = keepJoined({ hub: "hub", name: "mac", token: WORKER_TOKEN, status: async () => WORKER_VIEW, fetch: (u, i) => via(base)(u, i) }, { retryMs: 20, renewMs: 20 });
    await new Promise((r) => setTimeout(r, 100));
    expect(await readFleet(file)).toEqual([]);
    base = newer;
    await expect.poll(async () => (await readFleet(file)).length, { timeout: 5000 }).toBe(1);
    stop();
  });

  it("finds hubs among the user's own machines, leaving out workers", async () => {
    const h = await listen({ join: hub() });
    const w = await listen({ worker: true });
    const view = status(node("me", 1), node("hub", 1), node("other-worker", 1), node("stranger", 2), node("off", 1, { Online: false }));
    const seen: string[] = [];
    const get: typeof fetch = (u, i) => via(String(u).includes("other-worker") ? w : h, seen)(u, i);
    expect(await findHubs(async () => view, get)).toEqual(["hub"]);
    expect(seen.sort()).toEqual(["https://hub.tail1.ts.net", "https://other-worker.tail1.ts.net"]);
  });

  it("turns joining off on a worker and with SWITCHBOARD_FLEET_JOIN=0", async () => {
    const env = { SWITCHBOARD_TOKEN: TOKEN, ALLOWED_ROOTS: os.tmpdir(), XDG_CONFIG_HOME: path.dirname(file) };
    expect(await loadConfig(env)).toMatchObject({ fleetJoin: true });
    expect(await loadConfig({ ...env, SWITCHBOARD_FLEET_JOIN: "0" })).toMatchObject({ fleetJoin: false });
    expect(await loadConfig({ ...env, SWITCHBOARD_HUB: "hub" })).toMatchObject({ fleetJoin: false, hub: "hub" });
    const base = await listen({ worker: true });
    expect((await fetch(`${base}/fleet/join`, { method: "POST", body: "{}" })).status).toBe(404);
  });
});
