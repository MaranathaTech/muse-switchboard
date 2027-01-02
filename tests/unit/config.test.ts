import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, mergeProviders } from "../../src/config.js";

const TOKEN = "0123456789abcdefghijklmnopqrstuv";

async function tmp(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "sbcfg-"));
}

describe("mergeProviders", () => {
  it("returns every built-in with defaults filled in", () => {
    const ids = mergeProviders({}).map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(["claude", "codex", "gemini", "qwen", "copilot", "grok", "opencode", "ollama"]));
  });

  it("merges overrides onto a built-in", () => {
    const gemini = mergeProviders({ gemini: { enabled: false, limits: { perDay: 50 } } }).find((p) => p.id === "gemini")!;
    expect(gemini).toMatchObject({ enabled: false, limits: { perDay: 50 }, parser: "gemini-json" });
  });

  it("adds a custom provider with defaults", () => {
    const custom = mergeProviders({ kimi: { bin: "kimi", tier: "free", modes: { ask: ["--print"] } } }).find((p) => p.id === "kimi")!;
    expect(custom).toMatchObject({ promptVia: "stdin", parser: "text", priority: 50, quotaScope: "provider", baseArgs: [] });
  });

  it("accepts fit scores and rejects ones outside 0-10", () => {
    const claude = mergeProviders({ claude: { quality: { code: 10, default: 9 } } }).find((p) => p.id === "claude")!;
    expect(claude.quality).toEqual({ code: 10, default: 9 });
    expect(() => mergeProviders({ claude: { quality: { code: 11 } } })).toThrow(/Invalid provider "claude"/);
  });

  it("rejects an invalid provider with its id in the message", () => {
    expect(() => mergeProviders({ bad: { bin: "x", tier: "paid", modes: { ask: [] } } })).toThrow(/Invalid provider "bad"/);
    expect(() => mergeProviders({ nomodes: { bin: "x", tier: "free", modes: {} } })).toThrow(/at least one mode/);
  });
});

describe("loadConfig", () => {
  it("refuses short tokens and keeps older weak ones with a warning", async () => {
    await expect(loadConfig({ SWITCHBOARD_TOKEN: "short", SWITCHBOARD_CONFIG: "" })).rejects.toThrow(/SWITCHBOARD_TOKEN/);
    for (const weak of ["x".repeat(40), "ab".repeat(30), "0123456789abcdef 0123456789abcdef", "0123456789abcdefghijklmnopqrstu\u00e9"]) {
      // Accepted by 1.2.0, so refusing them would roll back every upgrade: kept, with a warning to rotate.
      const cfg = await loadConfig({ SWITCHBOARD_TOKEN: weak, SWITCHBOARD_CONFIG: "" });
      expect(cfg.token).toBe(weak);
      expect(cfg.tokenWarning).toMatch(/node dist\/cli\.js token/);
    }
  });

  it("loads env and file settings with safe defaults", async () => {
    const dir = await tmp();
    const file = path.join(dir, "config.json");
    await writeFile(file, JSON.stringify({ tierOrder: ["subscription", "free"], providers: { claude: { priority: 1 } } }));
    const cfg = await loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: file, ALLOWED_ROOTS: dir });
    expect(cfg).toMatchObject({
      host: "127.0.0.1",
      port: 8790,
      writeProviders: [],
      memorySources: [],
      selfUpdate: true,
      autoUpdate: true,
      browsers: [],
      tierOrder: ["subscription", "free"],
      maxAttempts: 4,
    });
    expect(cfg.roots).toHaveLength(1);
    expect(cfg.providers.find((p) => p.id === "claude")?.priority).toBe(1);
  });

  it("keeps workers on the hub's version even when the hub's own automatic updates are off", async () => {
    const dir = await tmp();
    const load = (env: Record<string, string>) => loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: "", ALLOWED_ROOTS: dir, ...env });
    expect((await load({})).fleetUpdate).toBe(true);
    expect((await load({ SWITCHBOARD_AUTO_UPDATE: "0" })).fleetUpdate).toBe(true);
    expect((await load({ SWITCHBOARD_FLEET_UPDATE: "0" })).fleetUpdate).toBe(false);
  });

  it("defaults to best_fit routing and accepts a strategy from the file", async () => {
    const dir = await tmp();
    const file = path.join(dir, "config.json");
    await writeFile(file, "{}");
    expect((await loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: file, ALLOWED_ROOTS: dir })).strategy).toBe("best_fit");
    await writeFile(file, JSON.stringify({ strategy: "free_first" }));
    expect((await loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: file, ALLOWED_ROOTS: dir })).strategy).toBe("free_first");
    await writeFile(file, JSON.stringify({ strategy: "cheapest" }));
    await expect(loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: file, ALLOWED_ROOTS: dir })).rejects.toThrow(/Invalid config file/);
  });

  it("fails loudly when an explicit config file is missing or malformed", async () => {
    const dir = await tmp();
    await expect(loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: path.join(dir, "none.json") })).rejects.toThrow(
      /Cannot read config file/,
    );
    const bad = path.join(dir, "bad.json");
    await writeFile(bad, "{nope");
    await expect(loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: bad })).rejects.toThrow(/not valid JSON/);
  });

  it("allows browsers only when opted in", async () => {
    const dir = await tmp();
    const load = (value?: string) =>
      loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: "", XDG_CONFIG_HOME: dir, ALLOWED_ROOTS: dir, SWITCHBOARD_BROWSER: value });
    for (const off of [undefined, "", "0", "off"]) expect((await load(off)).browsers).toEqual([]);
    expect((await load("all")).browsers).toEqual(["headless", "chrome"]);
    expect((await load("headless")).browsers).toEqual(["headless"]);
    expect((await load("chrome,headless")).browsers).toEqual(["chrome", "headless"]);
    await expect(load("firefox")).rejects.toThrow(/SWITCHBOARD_BROWSER.*firefox/);
  });

  it("shares memories only when opted in, for every source or a listed few", async () => {
    const dir = await tmp();
    const load = (value?: string) =>
      loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: "", XDG_CONFIG_HOME: dir, ALLOWED_ROOTS: dir, SWITCHBOARD_MEMORIES: value });
    for (const off of [undefined, "", "0"]) expect((await load(off)).memorySources).toEqual([]);
    expect((await load("all")).memorySources).toBe("all");
    expect((await load("1")).memorySources).toBe("all");
    expect((await load("claude, projects")).memorySources).toEqual(["claude", "projects"]);
    await expect(load("claude,diary")).rejects.toThrow(/SWITCHBOARD_MEMORIES.*diary/);
  });

  it("turns write mode on only with an explicit flag, for every provider or a listed few", async () => {
    const dir = await tmp();
    const load = (value?: string) =>
      loadConfig({ SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_CONFIG: "", XDG_CONFIG_HOME: dir, ALLOWED_ROOTS: dir, SWITCHBOARD_ALLOW_WRITE: value });
    expect((await load("1")).writeProviders).toBe("all");
    expect((await load("mtcode")).writeProviders).toEqual(["mtcode"]);
    expect((await load(" mtcode , claude ")).writeProviders).toEqual(["mtcode", "claude"]);
    for (const off of [undefined, "", "0"]) expect((await load(off)).writeProviders).toEqual([]);
    await expect(load("mtcode,nope")).rejects.toThrow(/SWITCHBOARD_ALLOW_WRITE.*nope/);
  });
});

describe("default machine name", () => {
  it("is the short hostname, lowercased, without .local, with other characters turned into dashes", async () => {
    const { defaultMachineName } = await import("../../src/config.js");
    expect(defaultMachineName("Ernies-Mac-mini.local")).toBe("ernies-mac-mini");
    expect(defaultMachineName("Ernie’s MacBook Pro.local")).toBe("ernie-s-macbook-pro");
    expect(defaultMachineName("thinkstation")).toBe("thinkstation");
    expect(defaultMachineName("box.example.com")).toBe("box");
  });
});
