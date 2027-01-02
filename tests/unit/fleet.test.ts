import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFile } from "node:fs/promises";
import { cappedFetch, Fleet, type PeerCaller } from "../../src/fleet/fleet.js";
import { readFleet, writeFleet, type PeerConfig } from "../../src/fleet/store.js";

const TOKEN = "t".repeat(40);
const peer = (over: Partial<PeerConfig> = {}): PeerConfig => ({ name: "mac", url: "http://mac.tail1234.ts.net:8790/mcp", token: TOKEN, ...over });

function status(over: { running?: number; max?: number; browsers?: string[] } = {}) {
  return {
    machine: { name: "mac", version: "1.0.0", capacity: { running: over.running ?? 0, queued: 0, max: over.max ?? 4 }, browsers: over.browsers ?? ["headless"] },
    providers: [
      { id: "claude", tier: "subscription", installed: true, readyNow: true, canWrite: true, modes: ["ask", "agent", "write"], browsers: { chrome: ["ask"] }, priority: 30, quotaScope: "provider", quality: { code: 10, default: 9 }, lanes: [] },
      {
        id: "ollama", tier: "local", installed: true, readyNow: true, canWrite: false, modes: ["ask"], browsers: {}, priority: 90, quotaScope: "lane", quality: { default: 4 },
        lanes: [{ lane: "ollama:gemma4:12b", readyForAsk: true, quality: { default: 4 } }, { lane: "ollama:big:70b", readyForAsk: false, quality: { default: 5 } }],
      },
      { id: "codex", tier: "subscription", installed: true, readyNow: false, canWrite: true, modes: ["ask", "agent", "write"], browsers: {}, priority: 20, quotaScope: "provider", quality: { default: 8 }, lanes: [] },
      { id: "gemini", tier: "subscription", installed: false, readyNow: false, canWrite: false, modes: ["ask"], browsers: {}, priority: 25, quotaScope: "provider", quality: {}, lanes: [] },
    ],
  };
}

function fakePeer(reply: (name: string, args: Record<string, unknown>) => { isError?: boolean; body: unknown }) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const caller: PeerCaller = {
    call: async (name, args) => {
      calls.push({ name, args });
      const r = reply(name, args);
      return { isError: !!r.isError, body: r.body };
    },
  };
  return { caller, calls };
}

async function fleetWith(reply: Parameters<typeof fakePeer>[0], peers: PeerConfig[] = [peer()], now = () => Date.now(), local = ["claude", "ollama"]) {
  const p = fakePeer(reply);
  const fleet = new Fleet({ peers: async () => peers, client: () => p.caller, now, pollWaitSeconds: 1, minPollMs: 0, pollRetryMs: 1, localProviders: () => new Set(local) });
  await fleet.refresh();
  return { fleet, calls: p.calls };
}

describe("fleet store", () => {
  it("saves peers privately and reads them back; a missing file is an empty fleet", async () => {
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-fleet-")), "fleet.json");
    expect(await readFleet(file)).toEqual([]);
    await writeFleet(file, [peer()]);
    expect(await readFleet(file)).toEqual([peer()]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
  });

  it("rejects bad names, URLs and short tokens", async () => {
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-fleet-")), "fleet.json");
    await expect(writeFleet(file, [peer({ name: "Bad Name" })])).rejects.toThrow(/name/);
    await expect(writeFleet(file, [peer({ url: "ftp://x" })])).rejects.toThrow(/url/);
    await expect(writeFleet(file, [peer({ token: "short" })])).rejects.toThrow(/token/);
  });
});

describe("Fleet.lanes", () => {
  it("turns a peer's ready providers into lanes named <id>@<peer>, with its modes, browsers and scores", async () => {
    const { fleet } = await fleetWith(() => ({ body: status() }));
    const lanes = fleet.lanes();
    expect(lanes.map((l) => l.key)).toEqual(["claude@mac", "ollama@mac:gemma4:12b"]);
    const claude = lanes[0];
    expect(claude).toMatchObject({ peer: "mac", provider: { id: "claude@mac", tier: "subscription", priority: 30, quality: { code: 10, default: 9 } } });
    expect(Object.keys(claude.provider.modes)).toEqual(["ask", "agent", "write"]);
    expect(claude.provider.browser).toBeUndefined();
    expect(lanes[1].provider.modes.write).toBeUndefined();
  });

  it("shares a provider's quota with the hub (same account) but keeps local models and separate accounts per machine", async () => {
    const { fleet } = await fleetWith(() => ({ body: status() }));
    const [claude, ollama] = fleet.lanes();
    expect(claude.quotaKey).toBe("claude");
    expect(ollama.quotaKey).toBe("ollama:gemma4:12b@mac");
    const separate = await fleetWith(() => ({ body: status() }), [peer({ separateAccounts: true })]);
    expect(separate.fleet.lanes()[0].quotaKey).toBe("claude@mac");
  });

  it("offers a peer's browsers only when that peer allows them", async () => {
    const on = await fleetWith(() => ({ body: status({ browsers: ["chrome"] }) }));
    expect(on.fleet.lanes()[0].provider.browser).toEqual({ chrome: { ask: [] } });
  });

  it("drops peers that are unreachable, full, or not heard from recently", async () => {
    expect((await fleetWith(() => { throw new Error("connect ECONNREFUSED"); })).fleet.lanes()).toEqual([]);
    expect((await fleetWith(() => ({ body: status({ running: 4, max: 4 }) }))).fleet.lanes()).toEqual([]);
    let t = Date.now();
    const stale = await fleetWith(() => ({ body: status() }), [peer()], () => t);
    t += 10 * 60_000;
    expect(stale.fleet.lanes()).toEqual([]);
    const down = await fleetWith(() => { throw new Error("ECONNREFUSED"); });
    expect(down.fleet.statuses()).toMatchObject([{ name: "mac", online: false, error: expect.stringMatching(/ECONNREFUSED/) }]);
    expect(JSON.stringify(down.fleet.statuses())).not.toContain(TOKEN);
  });
});

describe("Fleet.invoke", () => {
  const signal = () => new AbortController().signal;

  it("pins the provider and model on the peer and returns its answer", async () => {
    const { fleet, calls } = await fleetWith((name) =>
      name === "switchboard_providers"
        ? { body: status() }
        : { body: { status: "succeeded", outcome: { ok: true, text: "hi from mac", provider: "ollama", sessionId: "s1" } } },
    );
    const lane = fleet.lanes()[1];
    const r = await fleet.invoke(lane, { mode: "ask", prompt: "q", cwd: "/ignored", task: ["code"] }, signal());
    expect(r).toEqual({ ok: true, text: "hi from mac", sessionId: "s1" });
    expect(calls.at(-1)).toEqual({ name: "ask", args: { prompt: "q", provider: "ollama", model: "gemma4:12b", wait_seconds: 0 } });
  });

  it("sends delegate with the peer's own cwd, mode and session", async () => {
    const { fleet, calls } = await fleetWith((name) => (name === "switchboard_providers" ? { body: status() } : { body: { status: "succeeded", outcome: { ok: true, text: "done" } } }));
    await fleet.invoke(fleet.lanes()[0], { mode: "write", prompt: "fix", cwd: "proj", sessionId: "s9", remoteCwd: "proj" }, signal());
    expect(calls.at(-1)).toEqual({ name: "delegate", args: { prompt: "fix", provider: "claude", mode: "write", cwd: "proj", session_id: "s9", wait_seconds: 0 } });
  });

  it("waits on a long peer task with get_task", async () => {
    let polls = 0;
    const { fleet, calls } = await fleetWith((name) => {
      if (name === "switchboard_providers") return { body: status() };
      if (name === "ask") return { body: { task_id: "t1", status: "running" } };
      polls++;
      return { body: polls < 2 ? { id: "t1", status: "running" } : { id: "t1", status: "succeeded", outcome: { ok: true, text: "late" } } };
    });
    expect(await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal())).toMatchObject({ ok: true, text: "late" });
    expect(calls.filter((c) => c.name === "get_task").map((c) => c.args)).toEqual([{ task_id: "t1", wait_seconds: 1 }, { task_id: "t1", wait_seconds: 1 }]);
  });

  it("reports the peer's failure kind so the hub can cool the right bucket, and cancels on abort", async () => {
    const quota = await fleetWith((name) =>
      name === "switchboard_providers"
        ? { body: status() }
        : { body: { status: "succeeded", outcome: { ok: false, error: "usage limit", attempts: [{ lane: "claude", outcome: "quota" }] } } },
    );
    expect(await quota.fleet.invoke(quota.fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal())).toMatchObject({ ok: false, failure: "quota" });

    const refused = await fleetWith((name) => (name === "switchboard_providers" ? { body: status() } : { isError: true, body: { error: "write mode is disabled" } }));
    expect(await refused.fleet.invoke(refused.fleet.lanes()[0], { mode: "write", prompt: "q", cwd: "" }, signal())).toMatchObject({ ok: false, failure: "error", error: expect.stringMatching(/mac: write mode is disabled/) });

    const ctl = new AbortController();
    const slow = await fleetWith((name) => {
      if (name === "switchboard_providers") return { body: status() };
      if (name === "ask") return { body: { task_id: "t2", status: "running" } };
      if (name === "get_task") { ctl.abort(); return { body: { id: "t2", status: "running" } }; }
      return { body: {} };
    });
    expect(await slow.fleet.invoke(slow.fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, ctl.signal)).toMatchObject({ ok: false, failure: "aborted" });
    expect(slow.calls.at(-1)).toEqual({ name: "cancel_task", args: { task_id: "t2" } });
  });
});

describe("fleet hardening", () => {
  const signal = () => new AbortController().signal;

  it("drops a peer whose status is malformed, without breaking routing or statuses", async () => {
    const { fleet } = await fleetWith(() => ({ body: { hello: 1 } }));
    expect(fleet.lanes()).toEqual([]);
    expect(fleet.statuses()).toMatchObject([{ name: "mac", online: false, error: expect.stringMatching(/invalid status/) }]);
  });

  it("clamps a worker's scores and priority, and shares quota only for providers the hub has", async () => {
    const s = status();
    Object.assign(s.providers[0], { id: "codex", priority: -100, quality: { code: 99, default: -5 } });
    const { fleet } = await fleetWith(() => ({ body: s }), [peer()], () => Date.now(), ["ollama"]);
    const codex = fleet.lanes().find((l) => l.provider.id === "codex@mac")!;
    expect(codex.provider.priority).toBe(0);
    expect(codex.provider.quality).toEqual({ code: 10, default: 0 });
    expect(codex.quotaKey).toBe("codex@mac");
  });

  it("treats a connection lost mid-task as an error (no failover in write mode) and cancels the task", async () => {
    let polls = 0;
    const { fleet, calls } = await fleetWith((name) => {
      if (name === "switchboard_providers") return { body: status() };
      if (name === "delegate") return { body: { task_id: "t3", status: "running" } };
      if (name === "get_task") { polls++; throw new Error("ECONNRESET"); }
      return { body: {} };
    });
    const r = await fleet.invoke(fleet.lanes()[0], { mode: "write", prompt: "q", cwd: "", remoteCwd: "p" }, signal());
    expect(r).toMatchObject({ ok: false, failure: "error", error: expect.stringMatching(/ECONNRESET/) });
    expect(calls.at(-1)).toEqual({ name: "cancel_task", args: { task_id: "t3" } });
  });

  it("waits between polls when a peer answers instantly", async () => {
    let polls = 0;
    const p = fakePeer((name) => {
      if (name === "switchboard_providers") return { body: status() };
      if (name === "ask") return { body: { task_id: "t4", status: "running" } };
      polls++;
      return { body: polls < 3 ? { id: "t4", status: "running" } : { id: "t4", status: "succeeded", outcome: { ok: true, text: "ok" } } };
    });
    const fleet = new Fleet({ peers: async () => [peer()], client: () => p.caller, pollWaitSeconds: 1, minPollMs: 60, localProviders: () => new Set(["claude"]) });
    await fleet.refresh();
    const started = Date.now();
    await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal());
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });
});

describe("fleet answer size", () => {
  it("caps a worker's answer text", async () => {
    const { fleet } = await fleetWith((name) =>
      name === "switchboard_providers" ? { body: status() } : { body: { status: "succeeded", outcome: { ok: true, text: "z".repeat(3 * 1024 * 1024) } } },
    );
    const r = await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, new AbortController().signal);
    expect(r.text!.length).toBeLessThan(1_100_000);
    expect(r.text).toMatch(/truncated/);
  });
});

describe("fleet round 5 hardening", () => {
  const signal = () => new AbortController().signal;

  function hangingPeer() {
    const calls: { name: string; args: Record<string, unknown>; at: number }[] = [];
    const t0 = Date.now();
    const caller: PeerCaller = {
      call: (name: string, args: Record<string, unknown>, sig?: AbortSignal): Promise<{ isError: boolean; body: unknown }> => {
        calls.push({ name, args, at: Date.now() - t0 });
        if (name === "switchboard_providers") return Promise.resolve({ isError: false, body: status() });
        if (name === "delegate" || name === "ask") return Promise.resolve({ isError: false, body: { task_id: "t9", status: "running" } });
        if (name === "get_task")
          return new Promise((_resolve, reject) => {
            const t = setTimeout(() => _resolve({ isError: false, body: { id: "t9", status: "running" } }), 5000);
            sig?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))), { once: true });
          });
        return Promise.resolve({ isError: false, body: {} });
      },
    };
    return { caller, calls };
  }

  it("sends the first call with wait_seconds 0, then polls", async () => {
    const { fleet, calls } = await fleetWith((name) => (name === "switchboard_providers" ? { body: status() } : { body: { status: "succeeded", outcome: { ok: true, text: "hi" } } }));
    await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal());
    expect(calls.at(-1)).toMatchObject({ name: "ask", args: { wait_seconds: 0 } });
  });

  it("cuts a long-poll short on abort and cancels the worker's task at once", async () => {
    const p = hangingPeer();
    const fleet = new Fleet({ peers: async () => [peer()], client: () => p.caller, pollWaitSeconds: 5, minPollMs: 0, localProviders: () => new Set(["claude"]) });
    await fleet.refresh();
    const ctl = new AbortController();
    setTimeout(() => ctl.abort("canceled"), 100);
    const started = Date.now();
    const r = await fleet.invoke(fleet.lanes()[0], { mode: "write", prompt: "q", cwd: "", remoteCwd: "p" }, ctl.signal);
    expect(r).toMatchObject({ ok: false, failure: "aborted" });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(p.calls.find((c) => c.name === "cancel_task")).toMatchObject({ args: { task_id: "t9" } });
  });

  it("cancelAll cancels every live remote task within its cap", async () => {
    const p = hangingPeer();
    const fleet = new Fleet({ peers: async () => [peer()], client: () => p.caller, pollWaitSeconds: 5, minPollMs: 0, localProviders: () => new Set(["claude"]) });
    await fleet.refresh();
    void fleet.invoke(fleet.lanes()[0], { mode: "write", prompt: "q", cwd: "", remoteCwd: "p" }, signal());
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    await fleet.cancelAll();
    expect(Date.now() - started).toBeLessThan(3500);
    expect(p.calls.filter((c) => c.name === "cancel_task").map((c) => c.args)).toEqual([{ task_id: "t9" }]);
  });

  it("treats a failed first call in write mode as an error, never a failover", async () => {
    const { fleet } = await fleetWith((name) => {
      if (name === "switchboard_providers") return { body: status() };
      throw new Error("socket hang up");
    });
    expect(await fleet.invoke(fleet.lanes()[0], { mode: "write", prompt: "q", cwd: "", remoteCwd: "p" }, signal())).toMatchObject({ ok: false, failure: "error" });
    expect(await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal())).toMatchObject({ ok: false, failure: "unavailable" });
  });

  it("drops a worker session id that is not a plain id", async () => {
    const reply = (sid: string) => async () =>
      (await fleetWith((name) => (name === "switchboard_providers" ? { body: status() } : { body: { status: "succeeded", outcome: { ok: true, text: "t", sessionId: sid } } })));
    const bad = await (await reply("--auto; rm -rf /")());
    expect(await bad.fleet.invoke(bad.fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal())).not.toHaveProperty("sessionId");
    const good = await (await reply("ses_123-abc")());
    expect(await good.fleet.invoke(good.fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal())).toMatchObject({ sessionId: "ses_123-abc" });
  });
});

describe("fleet round 11", () => {
  const signal = () => new AbortController().signal;

  it("asks workers for their own projects only, under the fleet's name for them, without their fleet", async () => {
    const { fleet, calls } = await fleetWith((name) =>
      name === "switchboard_providers"
        ? { body: status() }
        : { body: { machine: "worker-self-name", roots: ["/w"], projects: [{ name: "p", path: "/w/p" }], fleet: [{ machine: "loop" }] } },
    );
    const [p] = await fleet.projects();
    expect(p).toMatchObject({ machine: "mac", projects: [{ name: "p" }] });
    expect(p).not.toHaveProperty("fleet");
    expect(calls.find((c) => c.name === "list_projects")?.args).toEqual({ local_only: true });
  });

  it("retries a dropped get_task instead of canceling a healthy remote task", async () => {
    let polls = 0;
    const p = fakePeer((name) => {
      if (name === "switchboard_providers") return { body: status() };
      if (name === "ask") return { body: { task_id: "t1", status: "running" } };
      if (name === "get_task") { polls++; if (polls === 1) throw new Error("fetch failed"); return { body: { id: "t1", status: "succeeded", outcome: { ok: true, text: "done" } } }; }
      return { body: {} };
    });
    const fleet = new Fleet({ peers: async () => [peer()], client: () => p.caller, pollWaitSeconds: 1, minPollMs: 0, pollRetryMs: 10, localProviders: () => new Set(["claude"]) });
    await fleet.refresh();
    expect(await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal())).toMatchObject({ ok: true, text: "done" });
    expect(p.calls.some((c) => c.name === "cancel_task")).toBe(false);
  });

  it("passes the worker's retry hint on to the hub's cooldown", async () => {
    const { fleet } = await fleetWith((name) =>
      name === "switchboard_providers" ? { body: status() } : { body: { status: "failed", outcome: { ok: false, error: "429", retryAfterMs: 30_000, attempts: [{ lane: "claude", outcome: "quota" }] } } },
    );
    expect(await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal())).toMatchObject({ ok: false, failure: "quota", retryAfterMs: 30_000 });
  });

  it("keeps a newer worker usable: unknown modes and fields are ignored, one bad provider is dropped", async () => {
    const s = status() as { providers: Record<string, unknown>[] };
    s.providers[0] = { ...s.providers[0], modes: ["ask", "plan"], futureField: 1, browsers: { chrome: ["ask"], firefox: ["ask"] } };
    s.providers.push({ id: "broken", readyNow: true });
    const { fleet } = await fleetWith(() => ({ body: s }));
    const lanes = fleet.lanes();
    expect(lanes.map((l) => l.key)).toContain("claude@mac");
    expect(Object.keys(lanes.find((l) => l.key === "claude@mac")!.provider.modes)).toEqual(["ask"]);
    expect(fleet.statuses()[0].online).toBe(true);
  });

  it("does not let a stalled peer hide a healthy one, and never overlaps refreshes", async () => {
    let stalledCalls = 0;
    const healthy = fakePeer(() => ({ body: status() }));
    const stalled: PeerCaller = { call: () => { stalledCalls++; return new Promise(() => {}); } };
    const peers = [peer({ name: "slow" }), peer({ name: "mac" })];
    const fleet = new Fleet({ peers: async () => peers, client: (p) => (p.name === "slow" ? stalled : healthy.caller), statusTimeoutMs: 200, localProviders: () => new Set(["claude"]) });
    const first = fleet.refresh();
    const second = fleet.refresh();
    await new Promise((r) => setTimeout(r, 50));
    expect(fleet.lanes().some((l) => l.peer === "mac")).toBe(true);
    await Promise.all([first, second]);
    expect(stalledCalls).toBe(1);
    expect(fleet.statuses().find((s) => s.name === "slow")).toMatchObject({ online: false, error: expect.stringMatching(/timed out/) });
  });

  it("returns at once when a poll already carries the outcome", async () => {
    const p = fakePeer((name) => {
      if (name === "switchboard_providers") return { body: status() };
      if (name === "ask") return { body: { task_id: "t2", status: "running" } };
      return { body: { id: "t2", status: "succeeded", outcome: { ok: true, text: "x" } } };
    });
    const fleet = new Fleet({ peers: async () => [peer()], client: () => p.caller, pollWaitSeconds: 1, minPollMs: 800, localProviders: () => new Set(["claude"]) });
    await fleet.refresh();
    const started = Date.now();
    await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal());
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("journals remote tasks, and cancels ones left over from a crash", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sb-journal-"));
    const journal = path.join(dir, "remote-tasks.json");
    await writeFile(journal, JSON.stringify([{ peer: "mac", taskId: "orphan-1" }]));
    let seenDuring: unknown;
    const p = fakePeer((name) => {
      if (name === "switchboard_providers") return { body: status() };
      if (name === "ask") return { body: { task_id: "t3", status: "running" } };
      if (name === "get_task") return { body: { id: "t3", status: "succeeded", outcome: { ok: true, text: "y" } } };
      return { body: {} };
    });
    const fleet = new Fleet({ peers: async () => [peer()], client: () => p.caller, pollWaitSeconds: 1, minPollMs: 0, journalFile: journal, localProviders: () => new Set(["claude"]) });
    await fleet.refresh();
    await fleet.recoverOrphans();
    expect(p.calls).toContainEqual({ name: "cancel_task", args: { task_id: "orphan-1" } });
    const origCall = p.caller.call;
    p.caller.call = async (n, a, s) => { if (n === "get_task") seenDuring = JSON.parse(await readFile(journal, "utf8")); return origCall(n, a, s); };
    await fleet.invoke(fleet.lanes()[0], { mode: "ask", prompt: "q", cwd: "" }, signal());
    expect(seenDuring).toEqual([{ peer: "mac", taskId: "t3" }]);
    expect(JSON.parse(await readFile(journal, "utf8"))).toEqual([]);
  });

  it("aborts a peer response larger than the cap", async () => {
    const server = createServer((_req, res) => res.end("x".repeat(4096)));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      await expect((await cappedFetch(1024)(url)).text()).rejects.toThrow(/larger than/);
      expect(await (await cappedFetch(10_000)(url)).text()).toHaveLength(4096);
    } finally {
      server.close();
    }
  });
});

describe("fleet urls", () => {
  it("allows plain http only for loopback and tailnet addresses", async () => {
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-fleet-")), "fleet.json");
    for (const url of ["http://127.0.0.1:8790/mcp", "http://localhost:8790/mcp", "http://mini.tail9.ts.net:8790/mcp", "http://100.101.12.2:8790/mcp", "https://anything.example.com/mcp"])
      await expect(writeFleet(file, [peer({ url })]), url).resolves.toBeUndefined();
    for (const url of ["http://192.168.1.20:8790/mcp", "http://example.com/mcp", "http://100.200.1.1/mcp"])
      await expect(writeFleet(file, [peer({ url })]), url).rejects.toThrow(/https/);
  });
});

describe("fleet messages", () => {
  it("forwards a message to the worker's task and returns the worker's message id", async () => {
    const { fleet, calls } = await fleetWith((name) =>
      name === "send_message" ? { body: { accepted: true, message_id: "m3", state: "queued", position: 1 } } : { body: status() },
    );
    expect(await fleet.sendMessage("mac", "remote-task", "more", "next")).toEqual({ ok: true, messageId: "m3", state: "queued" });
    expect(calls.at(-1)).toEqual({ name: "send_message", args: { task_id: "remote-task", text: "more", mode: "next" } });
  });

  it("tells an older worker apart from a refused message", async () => {
    const older = await fleetWith((name) => (name === "send_message" ? { isError: true, body: { error: "MCP error -32602: Tool send_message not found" } } : { body: status() }));
    expect(await older.fleet.sendMessage("mac", "t", "x", "next")).toEqual({ ok: false, error: "mac runs an older switchboard that can't take messages; update it" });
    const refused = await fleetWith((name) => (name === "send_message" ? { isError: true, body: { error: "claude keeps no session in ask mode" } } : { body: status() }));
    expect(await refused.fleet.sendMessage("mac", "t", "x", "next")).toEqual({ ok: false, error: "mac: claude keeps no session in ask mode" });
    const gone = await fleetWith(() => ({ body: status() }), []);
    expect(await gone.fleet.sendMessage("mac", "t", "x", "next")).toMatchObject({ ok: false, error: expect.stringMatching(/not in the fleet/) });
  });

  it("tells the caller which worker task an attempt runs, and each view of it", async () => {
    let polls = 0;
    const { fleet } = await fleetWith((name) => {
      if (name === "delegate") return { body: { task_id: "rt-1", status: "running" } };
      if (name === "get_task") {
        return { body: ++polls < 2 ? { status: "running", messages: [{ id: "m1", state: "queued" }] } : { status: "succeeded", messages: [{ id: "m1", state: "delivered" }], outcome: { ok: true, text: "done" } } };
      }
      return { body: status() };
    });
    const lane = fleet.lanes().find((l) => l.provider.id === "claude@mac")!;
    const tasks: unknown[] = [];
    const views: unknown[] = [];
    const r = await fleet.invoke(lane, { mode: "write", prompt: "p", cwd: "/", hooks: { remoteTask: (t) => tasks.push(t), remoteView: (v) => views.push(v) } }, new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(tasks).toEqual([{ peer: "mac", taskId: "rt-1" }, undefined]);
    expect(views.at(-1)).toMatchObject({ messages: [{ id: "m1", state: "delivered" }] });
  });
});
