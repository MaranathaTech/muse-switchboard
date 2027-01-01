import { mkdtemp, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Updater } from "../../src/update/update.js";

describe("update status file", () => {
  it("is written private (0600), in a private state dir", async () => {
    const stateDir = path.join(await mkdtemp(path.join(os.tmpdir(), "sb-upd-")), "state");
    const u = new Updater({ appDir: stateDir, stateDir, enabled: true });
    await (u as unknown as { writeStatus(s: object): Promise<void> }).writeStatus({ state: "running", step: "checking" });
    expect((await stat(path.join(stateDir, "update-status.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
  });
});
