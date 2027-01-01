import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { mergeProviders, type AppConfig } from "../../src/config.js";
import type { Invoke } from "../../src/router/router.js";
import { fakeProviders, TOKEN } from "./helpers.js";

async function app(maxConcurrent: number, invoke: Invoke) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-limits-")));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
  const providers = Object.fromEntries(["a", "b", "c", "d"].map((id, i) => [id, { behavior: "ok", priority: i + 1 }]));
  const config: AppConfig = {
    token: TOKEN, host: "127.0.0.1", port: 0, roots: [root], writeProviders: [], memorySources: [], browsers: [],
    home: root, appDir: root, selfUpdate: false, autoUpdate: false, machineName: "t", fleetFile: path.join(root, "fleet.json"),
    maxConcurrent, askTimeoutMs: 20_000, attemptTimeoutMs: 10_000, taskTimeoutMs: 20_000, maxPromptChars: 1000,
    stateDir: path.join(root, ".state"), tierOrder: ["free", "subscription", "local"], maxAttempts: 4, strategy: "best_fit", taskPriority: {},
    providers: mergeProviders(fakeProviders(providers)),
  };
  return buildApp(config, invoke);
}

describe("app-level limits", () => {
  it.each([1, 2])("never runs more CLI processes at once than maxConcurrent=%i, fanout included", async (max) => {
    let now = 0;
    let peak = 0;
    const invoke: Invoke = async (lane) => {
      now++;
      peak = Math.max(peak, now);
      await new Promise((r) => setTimeout(r, 40));
      now--;
      return { ok: true, text: `from ${lane.key}` };
    };
    const a = await app(max, invoke);
    const tasks = [0, 1, 2].map(() => a.switchboard.fanout({ prompt: "x", count: 4 }));
    const done = await Promise.all(tasks.map((t) => a.switchboard.tasks.waitFor(t.id, 10_000)));
    expect(done.every((t) => t?.status === "succeeded")).toBe(true);
    expect(peak).toBeLessThanOrEqual(max);
  }, 20_000);

  it("caps the answer text kept in a task at about 1 MB", async () => {
    const a = await app(2, async () => ({ ok: true, text: "y".repeat(3 * 1024 * 1024) }));
    const t = a.switchboard.ask({ prompt: "big" });
    const done = await a.switchboard.tasks.waitFor(t.id, 10_000);
    const text = (done?.outcome as unknown as { text: string }).text;
    expect(text.length).toBeLessThan(1_100_000);
    expect(text).toMatch(/truncated/);
  });
});
