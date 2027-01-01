import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function clock(start = Date.parse("2026-12-31T10:00:00Z")) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("Ledger", () => {
  it("counts usage in rolling windows", () => {
    const c = clock();
    const ledger = new Ledger({ now: c.now });
    ledger.recordStart("gemini");
    c.advance(30 * 1000);
    ledger.recordStart("gemini");
    expect(ledger.usage("gemini")).toEqual({ minute: 2, hour: 2, day: 2, month: 2 });
    c.advance(2 * MIN);
    expect(ledger.usage("gemini").minute).toBe(0);
    expect(ledger.usage("gemini").day).toBe(2);
    c.advance(DAY);
    expect(ledger.usage("gemini")).toEqual({ minute: 0, hour: 0, day: 0, month: 2 });
    c.advance(31 * DAY);
    expect(ledger.usage("gemini").month).toBe(0);
  });

  it("checks limits and reports which one is exhausted", () => {
    const c = clock();
    const ledger = new Ledger({ now: c.now });
    expect(ledger.limitHit("x", { perMinute: 2 })).toBeUndefined();
    ledger.recordStart("x");
    ledger.recordStart("x");
    expect(ledger.limitHit("x", { perMinute: 2, perDay: 100 })).toBe("perMinute");
    c.advance(MIN + 1);
    expect(ledger.limitHit("x", { perMinute: 2, perDay: 2 })).toBe("perDay");
    expect(ledger.limitHit("x", undefined)).toBeUndefined();
  });

  it("applies and expires cooldowns", () => {
    const c = clock();
    const ledger = new Ledger({ now: c.now });
    ledger.recordFailure("claude", "quota", "usage limit reached", 10 * MIN);
    expect(ledger.cooldownRemainingMs("claude")).toBe(10 * MIN);
    expect(ledger.snapshot("claude")).toMatchObject({ failures: 1, lastFailureKind: "quota", lastError: "usage limit reached" });
    c.advance(10 * MIN);
    expect(ledger.cooldownRemainingMs("claude")).toBe(0);
  });

  it("clears the auth flag after a success", () => {
    const ledger = new Ledger({ now: clock().now });
    ledger.recordFailure("codex", "auth", "not logged in", MIN);
    ledger.recordSuccess("codex");
    expect(ledger.snapshot("codex")).toMatchObject({ successes: 1, failures: 1, lastFailureKind: undefined });
  });

  it("persists to disk and reloads", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-"));
    const file = path.join(dir, "ledger.json");
    const c = clock();
    const a = new Ledger({ file, now: c.now });
    a.recordStart("opencode/m1");
    a.recordFailure("opencode/m1", "quota", "429", 5 * MIN);
    await a.flush();
    expect(JSON.parse(await readFile(file, "utf8")).version).toBe(1);

    const b = new Ledger({ file, now: c.now });
    await b.load();
    expect(b.usage("opencode/m1").day).toBe(1);
    expect(b.cooldownRemainingMs("opencode/m1")).toBe(5 * MIN);
  });

  it("starts empty when the state file is missing or corrupt", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-"));
    const missing = new Ledger({ file: path.join(dir, "nope.json") });
    await missing.load();
    expect(missing.usage("a").day).toBe(0);
  });
});

describe("Ledger hardening", () => {
  it("drops idle entries at flush and caps how many it keeps", async () => {
    const c = clock();
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-ledger-")), "ledger.json");
    const ledger = new Ledger({ file, now: c.now, maxEntries: 3 });
    ledger.recordStart("old");
    c.advance(31 * DAY);
    for (const k of ["a", "b", "c", "d"]) { ledger.recordStart(k); c.advance(MIN); }
    ledger.recordFailure("cooling", "quota", "429", 60 * MIN);
    await ledger.flush();
    const keys = Object.keys(JSON.parse(await readFile(file, "utf8")).entries).sort();
    expect(keys).not.toContain("old");
    expect(keys).toContain("cooling");
    expect(keys).toHaveLength(3);
    expect(keys).toEqual(expect.arrayContaining(["d"]));
  });

  it("caps a cooldown at seven days and ignores starts from the future after a clock jump", async () => {
    const c = clock();
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-ledger-")), "ledger.json");
    const far = c.now() + 70 * 365 * DAY;
    await (await import("node:fs/promises")).writeFile(file, JSON.stringify({ version: 1, entries: { p: { starts: [far, far], cooldownUntil: far, successes: 0, failures: 1 } } }));
    const ledger = new Ledger({ file, now: c.now });
    await ledger.load();
    expect(ledger.cooldownRemainingMs("p")).toBeLessThanOrEqual(7 * DAY);
    expect(ledger.usage("p")).toEqual({ minute: 0, hour: 0, day: 0, month: 0 });
    expect(ledger.limitHit("p", { perDay: 1 })).toBeUndefined();
  });

  it("drops corrupt entries on load instead of breaking the provider", async () => {
    const c = clock();
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-ledger-")), "ledger.json");
    await (await import("node:fs/promises")).writeFile(file, JSON.stringify({ version: 1, entries: { bad: { starts: null }, good: { starts: [c.now()], cooldownUntil: 0, successes: 1, failures: 0 } } }));
    const ledger = new Ledger({ file, now: c.now });
    await ledger.load();
    expect(() => ledger.recordStart("bad")).not.toThrow();
    expect(ledger.usage("good").minute).toBe(1);
    await expect(ledger.flush()).resolves.toBeUndefined();
  });

  it("survives concurrent flushes", async () => {
    const file = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-ledger-")), "ledger.json");
    const ledger = new Ledger({ file });
    ledger.recordStart("x");
    await expect(Promise.all(Array.from({ length: 20 }, () => ledger.flush()))).resolves.toBeDefined();
    expect(JSON.parse(await readFile(file, "utf8")).entries.x.starts).toHaveLength(1);
  });
});
