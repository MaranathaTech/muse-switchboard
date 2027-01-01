import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runProcess } from "../../src/providers/command.js";
import { FAKE_CLI } from "./helpers.js";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function run(behavior: string, signal: AbortSignal) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sb-proc-"));
  const pidFile = path.join(dir, "helper.pid");
  const started = Date.now();
  const result = await runProcess(
    { bin: process.execPath, args: [FAKE_CLI, behavior], stdin: "" },
    { cwd: dir, env: { ...process.env, FAKE_PID_FILE: pidFile }, signal },
  );
  const helper = Number(await readFile(pidFile, "utf8").catch(() => "0"));
  return { result, helper, ms: Date.now() - started };
}

describe("runProcess and the processes a CLI leaves behind", () => {
  it("returns when the CLI exits even if a helper still holds its stdout, and kills the helper", async () => {
    const { result, helper, ms } = await run("grandchild", new AbortController().signal);
    expect(result).toMatchObject({ exitCode: 0, stdout: "done\n" });
    expect(ms).toBeLessThan(6_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(helper).toBeGreaterThan(0);
    expect(alive(helper)).toBe(false);
  }, 15_000);

  it("kills the whole process group when aborted, helpers included", async () => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort("timeout"), 500);
    const { result, helper, ms } = await run("orphan", ctl.signal);
    expect(result.aborted).toBe("timeout");
    expect(ms).toBeLessThan(8_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(helper).toBeGreaterThan(0);
    expect(alive(helper)).toBe(false);
  }, 15_000);
});
