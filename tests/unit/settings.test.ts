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

describe("loading a hand-edited or hostile settings.json (round 17)", () => {
  it("keeps only entries set_routing itself could have saved, and never crashes", async () => {
    const { writeFile } = await import("node:fs/promises");
    const { file, s } = await store();
    const taskPriority: Record<string, unknown> = {
      code: ["claude", "mtcode", "claude"],
      "Bad Tag": ["claude"],
      ["x".repeat(41)]: ["claude"],
      writing: ["--evil", "codex"],
      big: Array.from({ length: 30 }, (_, i) => `p${i}`),
      empty: [],
      notalist: "claude",
    };
    for (let i = 0; i < 80; i++) taskPriority[`t${i}`] = ["a"];
    await writeFile(file, JSON.stringify({ strategy: "nonsense", taskPriority }));
    await s.load();
    const got = s.get();
    expect(got.strategy).toBe("best_fit");
    expect(got.taskPriority.code).toEqual(["claude", "mtcode"]);
    expect(got.taskPriority.writing).toEqual(["codex"]);
    expect(got.taskPriority.big).toHaveLength(20);
    for (const k of ["Bad Tag", "x".repeat(41), "empty", "notalist"]) expect(Object.hasOwn(got.taskPriority, k)).toBe(false);
    expect(Object.keys(got.taskPriority).length).toBeLessThanOrEqual(50);
  });

  it("survives a settings file that is not an object", async () => {
    const { writeFile } = await import("node:fs/promises");
    for (const body of ["null", "[1,2]", '"x"', '{"taskPriority": null}']) {
      const { file, s } = await store();
      await writeFile(file, body);
      await s.load();
      expect(s.get()).toMatchObject({ strategy: "best_fit", taskPriority: {} });
    }
  });
});
