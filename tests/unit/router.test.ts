import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { laneFor, type Lane } from "../../src/providers/catalog.js";
import type { AttemptResult } from "../../src/providers/command.js";
import type { ProviderSpec } from "../../src/providers/types.js";
import { Semaphore } from "../../src/shared/limits.js";
import { Router, type RouteRequest, type Strategy } from "../../src/router/router.js";

function spec(id: string, over: Partial<ProviderSpec> = {}): ProviderSpec {
  return {
    id,
    label: id,
    bin: id,
    baseArgs: [],
    tier: "free",
    priority: 50,
    enabled: true,
    promptVia: "stdin",
    parser: "text",
    modes: { ask: [], agent: [], write: [] },
    quotaScope: "provider",
    cooldownSeconds: 600,
    quality: {},
    login: "",
    install: "",
    ...over,
  };
}

function setup(
  lanes: Lane[],
  responses: Record<string, AttemptResult | AttemptResult[]> = {},
  strategy: Strategy = "free_first",
  taskPriority: Record<string, string[]> = {},
  treeFingerprint?: (cwd: string) => Promise<string | undefined>,
) {
  let t = Date.parse("2026-12-31T10:00:00Z");
  const now = () => t;
  const ledger = new Ledger({ now });
  const calls: string[] = [];
  const router = new Router({
    lanes: () => lanes,
    ledger,
    tierOrder: ["free", "subscription", "local"],
    maxAttempts: 4,
    strategy: () => strategy,
    taskPriority: () => taskPriority,
    treeFingerprint,
    now,
    invoke: async (lane) => {
      calls.push(lane.key);
      t += 1000;
      const r = responses[lane.key] ?? { ok: true, text: `from ${lane.key}` };
      return Array.isArray(r) ? r.shift()! : r;
    },
  });
  return { router, ledger, calls, advance: (ms: number) => (t += ms) };
}

const req = (over: Partial<RouteRequest> = {}): RouteRequest => ({ mode: "ask", prompt: "hi", cwd: "/tmp", ...over });
const signal = () => new AbortController().signal;

describe("Router.plan", () => {
  const gemini = spec("gemini", { tier: "free", priority: 10, quality: { research: 9, code: 4, default: 7 } });
  const opencode = spec("opencode", { tier: "free", priority: 20, quotaScope: "lane", quality: { code: 6, default: 5 } });
  const claude = spec("claude", { tier: "subscription", priority: 30, quality: { code: 10, reasoning: 9, default: 9 } });
  const ollama = spec("ollama", { tier: "local", priority: 90, modes: { ask: [] }, quality: { private: 10, default: 3 } });
  const lanes = [
    laneFor(claude),
    laneFor(ollama, "qwen3:8b"),
    laneFor(opencode, "opencode/a-free"),
    laneFor(opencode, "opencode/b-free"),
    laneFor(gemini),
  ];

  it("orders free, then subscription, then local, by priority", () => {
    const { router } = setup(lanes);
    expect(router.plan(req()).lanes.map((l) => l.key)).toEqual([
      "gemini",
      "opencode:opencode/a-free",
      "opencode:opencode/b-free",
      "claude",
      "ollama:qwen3:8b",
    ]);
  });

  it("drops lanes that cannot run the mode", () => {
    const { router } = setup(lanes);
    expect(router.plan(req({ mode: "write" })).lanes.map((l) => l.provider.id)).not.toContain("ollama");
  });

  it("free_first uses task fit to break ties within a tier", () => {
    const { router } = setup(lanes);
    expect(router.plan(req({ task: ["code"] })).lanes[0].provider.id).toBe("opencode");
  });

  describe("best_fit", () => {
    const order = (over: Partial<RouteRequest> = {}) =>
      setup(lanes, {}, "best_fit").router.plan(req(over)).lanes.map((l) => l.provider.id);

    it("orders by general fit when no task is given", () => {
      expect(order()).toEqual(["claude", "gemini", "opencode", "opencode", "ollama"]);
    });

    it("orders by fit for the task, whatever the tier", () => {
      expect(order({ task: ["code"] })).toEqual(["claude", "opencode", "opencode", "gemini", "ollama"]);
      expect(order({ task: ["private"] })[0]).toBe("ollama");
    });

    it("averages fit across several task tags, using default for unscored tags", () => {
      // research+code: gemini (9+4)/2=6.5, claude (9+10)/2=9.5, opencode (5+6)/2=5.5
      expect(order({ task: ["research", "code"] }).slice(0, 3)).toEqual(["claude", "gemini", "opencode"]);
    });

    it("gives a tie to the cheaper tier", () => {
      const free = spec("free1", { tier: "free", priority: 99, quality: { default: 8 } });
      const paid = spec("paid1", { tier: "subscription", priority: 1, quality: { default: 8 } });
      const { router } = setup([laneFor(paid), laneFor(free)], {}, "best_fit");
      expect(router.plan(req()).lanes.map((l) => l.key)).toEqual(["free1", "paid1"]);
    });

    it("can be overridden per request", () => {
      expect(order({ strategy: "free_first" })[0]).toBe("gemini");
    });

    it("fails over to the next best fit when the best one is out of quota", async () => {
      const { router } = setup(lanes, { claude: { ok: false, failure: "quota", error: "usage limit reached" } }, "best_fit");
      const res = await router.run(req({ task: ["code"] }), signal());
      expect(res).toMatchObject({ ok: true, provider: "opencode" });
      expect(res.attempts.map((a) => a.lane)).toEqual(["claude", "opencode:opencode/a-free"]);
    });
  });

  it("rotates to the least recently used lane of equal rank", () => {
    const { router, ledger } = setup(lanes);
    ledger.recordStart("opencode:opencode/a-free");
    const keys = router.plan(req({ exclude: ["gemini"] })).lanes.map((l) => l.key);
    expect(keys.slice(0, 2)).toEqual(["opencode:opencode/b-free", "opencode:opencode/a-free"]);
  });

  it("ranks a lane whose last attempt failed behind its healthy siblings", () => {
    const { router, ledger } = setup(lanes);
    ledger.recordFailure("opencode:opencode/a-free", "error", "timed out");
    ledger.recordStart("opencode:opencode/b-free");
    const keys = router.plan(req({ exclude: ["gemini"] })).lanes.map((l) => l.key);
    expect(keys.slice(0, 2)).toEqual(["opencode:opencode/b-free", "opencode:opencode/a-free"]);
  });

  it("pins a provider and applies a requested model to model-less lanes", () => {
    const { router } = setup(lanes);
    const plan = router.plan(req({ provider: "claude", model: "opus" }));
    expect(plan.lanes.map((l) => [l.key, l.model, l.quotaKey])).toEqual([["claude:opus", "opus", "claude"]]);
  });

  it("filters discovered lanes by requested model", () => {
    const { router } = setup(lanes);
    expect(router.plan(req({ provider: "opencode", model: "opencode/b-free" })).lanes.map((l) => l.key)).toEqual([
      "opencode:opencode/b-free",
    ]);
  });

  it("skips cooling-down and over-limit lanes and says why", () => {
    const limited = spec("copilot", { limits: { perMonth: 1 } });
    const { router, ledger } = setup([...lanes, laneFor(limited)]);
    ledger.recordFailure("gemini", "quota", "429", 60_000);
    ledger.recordStart("copilot");
    const plan = router.plan(req());
    expect(plan.lanes.map((l) => l.key)).not.toContain("gemini");
    expect(plan.skipped).toEqual(
      expect.arrayContaining([
        { lane: "gemini", reason: expect.stringMatching(/cooling down/) },
        { lane: "copilot", reason: "perMonth limit reached" },
      ]),
    );
  });
});

describe("Router.run", () => {
  const a = spec("a", { priority: 1 });
  const b = spec("b", { priority: 2 });
  const c = spec("c", { priority: 3 });

  it("returns the first successful answer", async () => {
    const { router, calls } = setup([laneFor(a), laneFor(b)]);
    const res = await router.run(req(), signal());
    expect(res).toMatchObject({ ok: true, text: "from a", provider: "a" });
    expect(calls).toEqual(["a"]);
  });

  it("fails over on quota, cools the lane down for the hinted time, and records attempts", async () => {
    const { router, ledger, calls } = setup([laneFor(a), laneFor(b)], {
      a: { ok: false, failure: "quota", error: "429", retryAfterMs: 120_000 },
    });
    const res = await router.run(req(), signal());
    expect(res).toMatchObject({ ok: true, provider: "b" });
    expect(res.attempts).toEqual([
      { lane: "a", outcome: "quota", error: "429" },
      { lane: "b", outcome: "ok" },
    ]);
    expect(calls).toEqual(["a", "b"]);
    expect(ledger.cooldownRemainingMs("a")).toBeGreaterThan(110_000);
  });

  it("uses the provider's default cooldown when there is no hint", async () => {
    const { router, ledger } = setup([laneFor(a), laneFor(b)], { a: { ok: false, failure: "quota", error: "quota" } });
    await router.run(req(), signal());
    expect(ledger.cooldownRemainingMs("a")).toBeGreaterThan(590_000);
  });

  it("fails over on a plain error in ask mode but not in write mode", async () => {
    const responses = { a: { ok: false, failure: "error", error: "boom" } as AttemptResult };
    const ask = setup([laneFor(a), laneFor(b)], { ...responses });
    expect((await ask.router.run(req(), signal())).provider).toBe("b");

    const write = setup([laneFor(a), laneFor(b)], { ...responses });
    const res = await write.router.run(req({ mode: "write" }), signal());
    expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/boom.*partly edited/) });
    expect(write.calls).toEqual(["a"]);
    expect(write.ledger.cooldownRemainingMs("a")).toBe(0);
  });

  it("skips other lanes of a provider whose shared quota just ran out", async () => {
    const shared = spec("s", { priority: 1, quotaScope: "provider" });
    const { router, calls } = setup([laneFor(shared, "m1"), laneFor(shared, "m2"), laneFor(b)], {
      "s:m1": { ok: false, failure: "quota", error: "429" },
    });
    expect((await router.run(req(), signal())).provider).toBe("b");
    expect(calls).toEqual(["s:m1", "b"]);
  });

  it("cools down the whole provider on an auth failure even for per-model lanes", async () => {
    const perModel = spec("p", { priority: 1, quotaScope: "lane" });
    const { router, ledger } = setup([laneFor(perModel, "m1"), laneFor(perModel, "m2"), laneFor(b)], {
      "p:m1": { ok: false, failure: "auth", error: "not logged in" },
    });
    expect((await router.run(req(), signal())).provider).toBe("b");
    expect(ledger.cooldownRemainingMs("p")).toBeGreaterThan(0);
  });

  it("stops after maxAttempts and reports every attempt", async () => {
    const fail: AttemptResult = { ok: false, failure: "quota", error: "429" };
    const lanes = ["1", "2", "3", "4", "5"].map((id) => laneFor(spec(id)));
    const { router, calls } = setup(lanes, Object.fromEntries(lanes.map((l) => [l.key, fail])));
    const res = await router.run(req(), signal());
    expect(res.ok).toBe(false);
    expect(calls).toHaveLength(4);
    expect(res.error).toMatch(/All 4 attempts failed/);
  });

  it("explains when nothing is eligible", async () => {
    const { router, ledger } = setup([laneFor(a)]);
    ledger.recordFailure("a", "quota", "429", 60_000);
    const res = await router.run(req(), signal());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/No provider is available.*a: cooling down/);
  });

  it("times out a hung lane in ask mode, cools only that lane down, and fails over", async () => {
    const ledger = new Ledger();
    const lanes = [laneFor(spec("p", { priority: 1, quotaScope: "lane" }), "hung"), laneFor(spec("p", { priority: 1, quotaScope: "lane" }), "ok")];
    const router = new Router({
      lanes: () => lanes,
      ledger,
      tierOrder: ["free"],
      maxAttempts: 4,
      attemptTimeoutMs: { ask: 20 },
      strategy: () => "free_first",
      invoke: (lane, _req, sig) =>
        lane.model === "hung"
          ? new Promise((resolve) => sig.addEventListener("abort", () => resolve({ ok: false, failure: "aborted", error: "aborted" })))
          : Promise.resolve({ ok: true, text: "fine" }),
    });
    const res = await router.run(req(), signal());
    expect(res).toMatchObject({ ok: true, text: "fine", model: "ok" });
    expect(res.attempts[0]).toMatchObject({ lane: "p:hung", outcome: "timeout" });
    expect(ledger.cooldownRemainingMs("p:hung")).toBeGreaterThan(0);
    expect(ledger.cooldownRemainingMs("p")).toBe(0);
  });

  it("benches only the one model for a day when it is not offered to this account", async () => {
    const shared = spec("s", { priority: 1, quotaScope: "provider" });
    const { router, ledger } = setup([laneFor(shared, "blocked"), laneFor(shared, "ok")], {
      "s:blocked": { ok: false, failure: "unsupported", error: "not available in your country" },
    });
    // Ask mode: an unsupported model fails over to the next model (write mode stops instead; see below).
    expect(await router.run(req(), signal())).toMatchObject({ ok: true, model: "ok" });
    expect(ledger.cooldownRemainingMs("s:blocked")).toBeGreaterThan(23 * 3_600_000);
    expect(ledger.cooldownRemainingMs("s")).toBe(0);
  });

  it("does not retry after an abort", async () => {
    const { router, calls } = setup([laneFor(a), laneFor(c)], { a: { ok: false, failure: "aborted", error: "canceled" } });
    const res = await router.run(req(), signal());
    expect(res).toMatchObject({ ok: false, error: "canceled" });
    expect(calls).toEqual(["a"]);
  });
});

describe("task priority", () => {
  const strong = laneFor(spec("strong", { priority: 10, quality: { code: 10, research: 10 } }));
  const mid = laneFor(spec("mid", { priority: 20, quality: { code: 7 } }));
  const weak = laneFor(spec("weak", { priority: 30, quality: { code: 5 } }));
  const keys = (r: Router, over: Partial<RouteRequest>) => r.plan(req(over)).lanes.map((l) => l.key);

  it("puts a task's listed providers first, in the order given, then ranks the rest as usual", () => {
    const { router } = setup([strong, mid, weak], {}, "best_fit", { code: ["weak", "mid"] });
    expect(keys(router, { task: ["code"] })).toEqual(["weak", "mid", "strong"]);
  });

  it("uses the first of the request's tags that has a list, and nothing without a matching tag", () => {
    const { router } = setup([strong, mid, weak], {}, "best_fit", { code: ["weak"], writing: ["mid"] });
    expect(keys(router, { task: ["research", "code", "writing"] })).toEqual(["weak", "strong", "mid"]);
    expect(keys(router, { task: ["research"] })).toEqual(["strong", "mid", "weak"]);
    expect(keys(router, {})).toEqual(["strong", "mid", "weak"]);
  });

  it("still skips a listed provider that is cooling down", () => {
    const { router, ledger } = setup([strong, mid, weak], {}, "best_fit", { code: ["weak", "mid"] });
    ledger.recordFailure("weak", "quota", "429", 60_000);
    expect(keys(router, { task: ["code"] })).toEqual(["mid", "strong"]);
  });
});

describe("per-model fit", () => {
  const or = spec("or", { priority: 30, quality: { code: 6, default: 6 } });
  const tiny = laneFor(or, "liquid/lfm-3-1.7b:free");
  const huge = laneFor(or, "nvidia/nemotron-3-ultra-550b-a55b:free");
  const plain = laneFor(or, "z-ai/glm-5.3:free");

  it("ranks a provider's bigger models ahead of its tiny ones", () => {
    const { router } = setup([tiny, plain, huge], {}, "best_fit");
    expect(router.plan(req({ task: ["code"] })).lanes.map((l) => l.model)).toEqual([
      "nvidia/nemotron-3-ultra-550b-a55b:free",
      "z-ai/glm-5.3:free",
      "liquid/lfm-3-1.7b:free",
    ]);
  });
});

describe("browser requests", () => {
  const plain = laneFor(spec("plain", { priority: 1 }));
  const headless = laneFor(spec("headless", { priority: 2, browser: { headless: { ask: [] } } }));
  const chrome = laneFor(spec("chrome", { priority: 3, browser: { chrome: { ask: [], write: [] } } }));

  it("only routes to providers that offer the requested browser in that mode", () => {
    const { router } = setup([plain, headless, chrome]);
    expect(router.plan(req({ browser: "headless" })).lanes.map((l) => l.key)).toEqual(["headless"]);
    expect(router.plan(req({ browser: "chrome" })).lanes.map((l) => l.key)).toEqual(["chrome"]);
    expect(router.plan(req({ mode: "write", browser: "headless" })).lanes).toEqual([]);
    expect(router.plan(req({})).lanes.map((l) => l.key)).toEqual(["plain", "headless", "chrome"]);
  });
});

describe("task priority and health", () => {
  it("demotes a listed provider whose last attempt failed behind healthy ones", () => {
    const broken = laneFor(spec("broken", { priority: 1 }));
    const good = laneFor(spec("good", { priority: 2 }));
    const { router, ledger } = setup([broken, good], {}, "best_fit", { code: ["broken"] });
    ledger.recordFailure("broken", "error", "boom", 0);
    expect(router.plan(req({ task: ["code"] })).lanes.map((l) => l.key)).toEqual(["good", "broken"]);
  });

  it("treats task tags like constructor as plain tags", () => {
    const { router } = setup([laneFor(spec("a", { priority: 1 })), laneFor(spec("b", { priority: 2 }))], {}, "best_fit", {});
    expect(router.plan(req({ task: ["constructor", "__proto__", "toString"] })).lanes.map((l) => l.key)).toEqual(["a", "b"]);
  });
});


describe("progress reports", () => {
  it("reports each attempt and each failover", async () => {
    const a = laneFor(spec("a", { priority: 1 }));
    const b = laneFor(spec("b", { priority: 2 }));
    const { router } = setup([a, b], { a: { ok: false, failure: "quota", error: "429" } });
    const events: { step: string; lane: string; attempt: number; attempts: unknown[] }[] = [];
    const r = await router.run(req(), signal(), (p) => events.push(p));
    expect(r.ok).toBe(true);
    expect(events.map((e) => `${e.step}:${e.lane}:${e.attempt}`)).toEqual(["trying:a:1", "failed-over:a:1", "trying:b:2"]);
    expect(events[1].attempts).toEqual([{ lane: "a", outcome: "quota" }]);
    expect(events.every((e) => typeof (e as { startedAt?: string }).startedAt === "string")).toBe(true);
  });

  it("reports waiting for a free process slot", async () => {
    const slots = new Semaphore(1);
    const held = await slots.acquire(new AbortController().signal);
    const router = new Router({
      lanes: () => [laneFor(spec("a"))],
      ledger: new Ledger({}),
      tierOrder: ["free", "subscription", "local"],
      maxAttempts: 2,
      strategy: () => "best_fit",
      slots,
      invoke: async () => ({ ok: true, text: "x" }),
    });
    const events: string[] = [];
    const run = router.run(req(), signal(), (p) => events.push(p.step));
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["trying", "waiting-for-slot"]);
    held!();
    await run;
    expect(events).toEqual(["trying", "waiting-for-slot", "trying"]);
  });
});

describe("fleet lanes and timing", () => {
  it("never times a remote lane out on the hub: the worker may be queueing, and the task timeout still applies", async () => {
    const remote: Lane = { ...laneFor(spec("w@mini", { priority: 1 })), peer: "mini" };
    let t = Date.parse("2026-12-31T10:00:00Z");
    const ledger = new Ledger({ now: () => t });
    const router = new Router({
      lanes: () => [remote], ledger, tierOrder: ["free", "subscription", "local"], maxAttempts: 4, strategy: () => "best_fit", now: () => t,
      attemptTimeoutMs: { ask: 20 },
      invoke: (_lane, _req, sig) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: true, text: "late but fine" }), 80);
        sig.addEventListener("abort", () => (clearTimeout(timer), resolve({ ok: false, failure: "aborted", error: "aborted" })), { once: true });
      }),
    });
    const r = await router.run(req({}), signal());
    expect(r).toMatchObject({ ok: true, text: "late but fine" });
  });

  it("reports the last attempt's retry hint in a failed result", async () => {
    const { router } = setup([laneFor(spec("a"))], { a: { ok: false, failure: "quota", error: "429", retryAfterMs: 30_000 } });
    expect(await router.run(req({}), signal())).toMatchObject({ ok: false, retryAfterMs: 30_000 });
  });
});

describe("write and agent failover", () => {
  const a = spec("a", { priority: 1 });
  const b = spec("b", { priority: 2 });

  for (const mode of ["write"] as const) {
    it(`stops after a failed ${mode} attempt that may have edited files, but still cools the lane down`, async () => {
      for (const failure of ["quota", "auth", "unsupported", "timeout", "error"] as const) {
        const { router, calls, ledger } = setup([laneFor(a), laneFor(b)], { a: { ok: false, failure, error: "usage limit reached" } });
        const res = await router.run(req({ mode }), signal());
        expect(res.ok, failure).toBe(false);
        expect(calls, failure).toEqual(["a"]);
        expect(res.error, failure).toMatch(/partly edited/);
        expect(res.error, failure).toMatch(/\ba\b/);
        if (failure === "quota") expect(ledger.cooldownRemainingMs("a")).toBeGreaterThan(0);
      }
    });

    it(`fails over in ${mode} mode only when the first agent never started`, async () => {
      const { router, calls } = setup([laneFor(a), laneFor(b)], { a: { ok: false, failure: "unavailable", error: "spawn ENOENT" } });
      expect(await router.run(req({ mode }), signal())).toMatchObject({ ok: true, provider: "b" });
      expect(calls).toEqual(["a", "b"]);
    });
  }

  it("never sends a failed remote write to another lane with the same remote folder", async () => {
    const r1 = { ...laneFor(spec("claude@mac", { priority: 1 })), peer: "mac" };
    const r2 = { ...laneFor(spec("codex@mac", { priority: 2 })), peer: "mac" };
    const { router, calls } = setup([r1, r2], { "claude@mac": { ok: false, failure: "quota", error: "mac: usage limit" } });
    const res = await router.run(req({ mode: "write", machine: "mac", remoteCwd: "proj" }), signal());
    expect(res.ok).toBe(false);
    expect(calls).toEqual(["claude@mac"]);
  });

  it("keeps failing over on quota in read-only agent mode, which edits nothing", async () => {
    const { router, calls } = setup([laneFor(a), laneFor(b)], { a: { ok: false, failure: "quota", error: "429" } });
    expect(await router.run(req({ mode: "agent" }), signal())).toMatchObject({ ok: true, provider: "b" });
    expect(calls).toEqual(["a", "b"]);
  });

  it("still fails over on quota in ask mode", async () => {
    const { router, calls } = setup([laneFor(a), laneFor(b)], { a: { ok: false, failure: "quota", error: "429" } });
    expect(await router.run(req(), signal())).toMatchObject({ ok: true, provider: "b" });
    expect(calls).toEqual(["a", "b"]);
  });
});

describe("write failover when the tree is untouched (round 21)", () => {
  const a = spec("a", { priority: 1 });
  const b = spec("b", { priority: 2 });
  const fixed = (fp: string | undefined) => async () => fp;

  it("fails over on quota, auth, unsupported and timeout when the first agent changed nothing", async () => {
    for (const failure of ["quota", "auth", "unsupported", "timeout"] as const) {
      const { router, calls } = setup([laneFor(a), laneFor(b)], { a: { ok: false, failure, error: "429" } }, "free_first", {}, fixed("same"));
      expect(await router.run(req({ mode: "write" }), signal()), failure).toMatchObject({ ok: true, provider: "b" });
      expect(calls, failure).toEqual(["a", "b"]);
    }
  });

  it("stops when the tree changed, or when it could not be fingerprinted", async () => {
    let n = 0;
    const changing = async () => `state-${n++}`;
    for (const fp of [changing, fixed(undefined)]) {
      const { router, calls } = setup([laneFor(a), laneFor(b)], { a: { ok: false, failure: "quota", error: "429" } }, "free_first", {}, fp);
      const res = await router.run(req({ mode: "write" }), signal());
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/partly edited/);
      expect(calls).toEqual(["a"]);
    }
  });

  it("treats a plain error on an untouched tree like read-only agent mode: no failover, no partly-edited warning", async () => {
    const { router, calls } = setup([laneFor(a), laneFor(b)], { a: { ok: false, failure: "error", error: "boom" } }, "free_first", {}, fixed("same"));
    const res = await router.run(req({ mode: "write" }), signal());
    expect(res).toMatchObject({ ok: false, error: "boom" });
    expect(calls).toEqual(["a"]);
  });

  it("fails over from a remote write the worker refused before starting", async () => {
    const r1 = { ...laneFor(spec("claude@mac", { priority: 1 })), peer: "mac" };
    const r2 = { ...laneFor(spec("codex@mac", { priority: 2 })), peer: "mac" };
    const { router, calls } = setup([r1, r2], { "claude@mac": { ok: false, failure: "quota", error: "mac: usage limit", treeUntouched: true } });
    expect(await router.run(req({ mode: "write", machine: "mac", remoteCwd: "proj" }), signal())).toMatchObject({ ok: true, provider: "codex@mac" });
    expect(calls).toEqual(["claude@mac", "codex@mac"]);
  });
});

describe("provider plus machine", () => {
  it("a plain provider id with machine picks that provider's lane on the machine", async () => {
    const local = laneFor(spec("claude", { priority: 1 }));
    const remote = { ...laneFor(spec("claude@mac", { priority: 1 })), peer: "mac" };
    const other = { ...laneFor(spec("codex@mac", { priority: 0 })), peer: "mac" };
    const { router, calls } = setup([local, remote, other], {});
    expect(await router.run(req({ provider: "claude", machine: "mac" }), signal())).toMatchObject({ ok: true, provider: "claude@mac" });
    expect(calls).toEqual(["claude@mac"]);
  });

  it("a plain provider id without machine still never matches a remote lane", async () => {
    const remote = { ...laneFor(spec("claude@mac", { priority: 1 })), peer: "mac" };
    const { router } = setup([remote], {});
    expect((await router.run(req({ provider: "claude" }), signal())).ok).toBe(false);
  });
});
