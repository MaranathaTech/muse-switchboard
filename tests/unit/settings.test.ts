import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SettingsStore } from "../../src/settings.js";

const store = async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-settings-")), "settings.json");
  return { file, s: new SettingsStore(file, { strategy: "best_fit", taskPriority: {} }) };
};

describe("SettingsStore", () => {
  it("saves concurrent changes without losing a write or failing", async () => {
    const { file, s } = await store();
    const calls = Array.from({ length: 20 }, (_, i) => (i % 2 ? s.setStrategy("free_first") : s.setTaskPriority(`t${i}`, ["a"])));
    await expect(Promise.all(calls)).resolves.toHaveLength(20);
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(saved.taskPriority)).toHaveLength(10);
    expect(saved.strategy).toBe("free_first");
  });

  it("enforces the task priority cap itself, even when calls race", async () => {
    const { s } = await store();
    const results = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => s.setTaskPriority(`t${i}`, ["a"])));
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(10);
    expect(Object.keys(s.get().taskPriority)).toHaveLength(50);
  });
});
