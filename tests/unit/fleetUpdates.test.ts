import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decideUpdate, FleetUpdates, shouldCheck, versionLower, type NudgePeer, type NudgeRecord } from "../../src/fleet/updates.js";

const MIN = 60_000;
const idle = { running: 0, queued: 0, max: 4 };
const base = { now: 10 * MIN, startedAt: 0, hubVersion: "1.3.0", hubKey: "abc123", worker: { version: "1.2.0", capacity: idle } };
const check = (over: Record<string, unknown> = {}) => ({
  updateAvailable: true, canUpdate: true, autoUpdate: true, current: { version: "1.2.0", commit: "old" }, latest: { version: "1.3.0", commit: "abc123" }, ...over,
});

describe("versionLower", () => {
  it("compares dotted versions numerically", () => {
    expect(versionLower("1.2.0", "1.3.0")).toBe(true);
    expect(versionLower("1.10.0", "1.9.0")).toBe(false);
    expect(versionLower("1.3.0", "1.3.0")).toBe(false);
    expect(versionLower("1.3.0-rc.1", "1.3.0")).toBe(true);
    expect(versionLower("garbage", "1.3.0")).toBe(false);
  });
});

describe("shouldCheck", () => {
  it("checks a worker on an older version, and one not yet checked for this hub commit", () => {
    expect(shouldCheck(base)).toBeNull();
    expect(shouldCheck({ ...base, worker: { version: "1.3.0", capacity: idle } })).toBeNull();
  });

  it("waits for the fleet to settle after the hub starts", () => {
    expect(shouldCheck({ ...base, now: MIN })).toMatch(/settl/);
  });

  it("nudges once per hub commit: a final result for this commit is never redone", () => {
    for (const result of ["started", "current", "unsupported"] as const) {
      const record: NudgeRecord = { commit: "abc123", result, at: 0, final: true };
      expect(shouldCheck({ ...base, now: 999 * MIN, record })).toMatch(/already/);
    }
    // A new hub commit starts over.
    expect(shouldCheck({ ...base, now: 999 * MIN, hubKey: "def456", record: { commit: "abc123", result: "started", at: 0, final: true } })).toBeNull();
  });

  it("retries a transient decline no sooner than 30 minutes later", () => {
    const record: NudgeRecord = { commit: "abc123", result: "declined", reason: "busy", at: 10 * MIN, final: false };
    expect(shouldCheck({ ...base, now: 30 * MIN, record })).toMatch(/30 minutes|wait/);
    expect(shouldCheck({ ...base, now: 41 * MIN, record })).toBeNull();
  });

  it("skips a worker that is busy right now without asking it anything", () => {
    expect(shouldCheck({ ...base, worker: { version: "1.2.0", capacity: { running: 1, queued: 0, max: 4 } } })).toMatch(/busy/);
    expect(shouldCheck({ ...base, worker: { version: "1.2.0", capacity: { running: 0, queued: 2, max: 4 } } })).toMatch(/busy/);
  });
});

describe("decideUpdate", () => {
  it("updates only an idle worker that has automatic updates on and can update", () => {
    expect(decideUpdate(check(), idle)).toEqual({ update: true });
  });

  it("updates a worker that follows the hub's commit whatever its own automatic-update setting", () => {
    expect(decideUpdate(check({ autoUpdate: false, target: "abc123", ahead: false }), idle)).toEqual({ update: true });
  });

  it("leaves an older worker, which cannot take the hub's commit, to its own automatic-update setting", () => {
    expect(decideUpdate(check({ autoUpdate: false }), idle)).toMatchObject({ update: false, final: false, reason: expect.stringMatching(/automatic updates are off/) });
  });

  it("never sends a worker back: one ahead of the hub is done for this commit", () => {
    const d = decideUpdate(check({ updateAvailable: false, canUpdate: false, target: "abc123", ahead: true, reason: "this machine is ahead of the hub" }), idle);
    expect(d).toMatchObject({ update: false, final: true, ahead: true, reason: expect.stringMatching(/ahead of the hub/) });
  });

  it("keeps SWITCHBOARD_SELF_UPDATE=0 on a worker as its stop switch", () => {
    const d = decideUpdate(check({ canUpdate: false, target: "abc123", ahead: false, reason: "self-update is turned off (SWITCHBOARD_SELF_UPDATE=0)" }), idle);
    expect(d).toMatchObject({ update: false, final: false, reason: expect.stringMatching(/SWITCHBOARD_SELF_UPDATE=0/) });
  });

  it("declines with the worker's own reason when it cannot update (local changes, self-update off)", () => {
    expect(decideUpdate(check({ canUpdate: false, reason: "the checkout has local changes; commit or stash them first" }), idle)).toMatchObject({ update: false, reason: expect.stringMatching(/local changes/) });
  });

  it("treats an up-to-date worker as done for this commit", () => {
    expect(decideUpdate(check({ updateAvailable: false, canUpdate: false }), idle)).toMatchObject({ update: false, final: true, current: true });
  });

  it("never retries a version the worker already rolled back or failed on", () => {
    for (const state of ["rolled_back", "failed"]) {
      const d = decideUpdate(check({ lastUpdate: { state, to: { version: "1.3.0", commit: "abc123" } } }), idle);
      expect(d).toMatchObject({ update: false, final: true, reason: expect.stringMatching(/rolled back|failed/) });
    }
    // A failure on an older target doesn't block this one.
    expect(decideUpdate(check({ lastUpdate: { state: "rolled_back", to: { commit: "zzz" } } }), idle)).toEqual({ update: true });
  });

  it("declines a busy worker", () => {
    expect(decideUpdate(check(), { running: 1, queued: 0, max: 4 })).toMatchObject({ update: false, final: false, reason: expect.stringMatching(/busy/) });
  });
});

function fakeWorker(name: string, reply: (tool: string) => { isError?: boolean; body: unknown }, over: Partial<NudgePeer> = {}) {
  const calls: string[] = [];
  const peer: NudgePeer = {
    name, version: "1.2.0", capacity: idle,
    call: async (tool, args) => {
      calls.push(`${tool}${args.confirm ? "(confirm)" : ""}${args.commit ? `@${String(args.commit)}` : ""}`);
      return { isError: false, ...reply(tool) };
    },
    ...over,
  };
  return { peer, calls };
}

async function updates(peers: NudgePeer[], clock: { t: number }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sb-nudge-"));
  const file = path.join(dir, "fleet-update.json");
  const u = new FleetUpdates({ enabled: true, file, hubVersion: "1.3.0", hubCommit: async () => "abc123", peers: () => peers, now: () => clock.t, startedAt: 0 });
  return { u, file };
}

describe("FleetUpdates", () => {
  it("nudges an idle worker once, records it 0600, and reports it", async () => {
    const w = fakeWorker("mac", (tool) => ({ body: tool === "check_update" ? check() : { started: true } }));
    const clock = { t: 10 * MIN };
    const { u, file } = await updates([w.peer], clock);
    await u.tick();
    await u.tick();
    clock.t += 60 * MIN;
    await u.tick();
    expect(w.calls).toEqual(["check_update@abc123", "update_switchboard(confirm)@abc123"]);
    expect(u.view("mac")).toMatchObject({ result: "started", lastNudge: new Date(10 * MIN).toISOString() });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // A restarted hub remembers the nudge.
    const again = new FleetUpdates({ enabled: true, file, hubVersion: "1.3.0", hubCommit: async () => "abc123", peers: () => [w.peer], now: () => clock.t, startedAt: 0 });
    await again.tick();
    expect(w.calls).toHaveLength(2);
    expect(JSON.parse(await readFile(file, "utf8")).mac).toMatchObject({ commit: "abc123", result: "started" });
  });

  it("updates a worker to the hub's commit even with its own automatic updates off", async () => {
    const w = fakeWorker("pi", (tool) => ({ body: tool === "check_update" ? check({ autoUpdate: false, target: "abc123", ahead: false }) : { started: true } }));
    const { u } = await updates([w.peer], { t: 10 * MIN });
    await u.tick();
    expect(w.calls).toEqual(["check_update@abc123", "update_switchboard(confirm)@abc123"]);
  });

  it("records a worker ahead of the hub and leaves it there", async () => {
    const w = fakeWorker("fast", () => ({ body: check({ updateAvailable: false, canUpdate: false, target: "abc123", ahead: true, reason: "this machine is ahead of the hub" }) }));
    const clock = { t: 10 * MIN };
    const { u } = await updates([w.peer], clock);
    await u.tick();
    clock.t += 120 * MIN;
    await u.tick();
    expect(w.calls).toEqual(["check_update@abc123"]);
    expect(u.view("fast")).toMatchObject({ result: "ahead" });
  });

  it("never asks an older worker with automatic updates off to update", async () => {
    const w = fakeWorker("pi", () => ({ body: check({ autoUpdate: false }) }));
    const clock = { t: 10 * MIN };
    const { u } = await updates([w.peer], clock);
    await u.tick();
    clock.t += 31 * MIN;
    await u.tick();
    expect(w.calls).toEqual(["check_update@abc123", "check_update@abc123"]);
    expect(u.view("pi")).toMatchObject({ result: "declined", reason: expect.stringMatching(/automatic updates are off/) });
  });

  it("skips an older worker without the update tools, once", async () => {
    const w = fakeWorker("old", () => ({ isError: true, body: { error: "MCP error -32602: Tool check_update not found" } }));
    const clock = { t: 10 * MIN };
    const { u } = await updates([w.peer], clock);
    await u.tick();
    clock.t += 120 * MIN;
    await u.tick();
    expect(w.calls).toEqual(["check_update@abc123"]);
    expect(u.view("old")).toMatchObject({ result: "unsupported" });
  });

  it("does nothing when turned off, and never throws when a worker errors", async () => {
    const w = fakeWorker("mac", () => { throw new Error("connection reset") });
    const dir = await mkdtemp(path.join(os.tmpdir(), "sb-nudge-"));
    const off = new FleetUpdates({ enabled: false, file: path.join(dir, "f.json"), hubVersion: "1.3.0", hubCommit: async () => "abc123", peers: () => [w.peer], now: () => 10 * MIN, startedAt: 0 });
    await off.tick();
    expect(w.calls).toEqual([]);
    const on = new FleetUpdates({ enabled: true, file: path.join(dir, "f.json"), hubVersion: "1.3.0", hubCommit: async () => "abc123", peers: () => [w.peer], now: () => 10 * MIN, startedAt: 0 });
    await expect(on.tick()).resolves.toBeUndefined();
    expect(on.view("mac")).toMatchObject({ result: "failed", reason: expect.stringMatching(/connection reset/) });
  });

  it("keys nudges by version when the hub is not a git checkout", async () => {
    const w = fakeWorker("mac", (tool) => ({ body: tool === "check_update" ? check() : { started: true } }));
    const dir = await mkdtemp(path.join(os.tmpdir(), "sb-nudge-"));
    const u = new FleetUpdates({ enabled: true, file: path.join(dir, "f.json"), hubVersion: "1.3.0", hubCommit: async () => undefined, peers: () => [w.peer], now: () => 10 * MIN, startedAt: 0 });
    await u.tick();
    await u.tick();
    expect(w.calls).toEqual(["check_update", "update_switchboard(confirm)"]);
  });
});
