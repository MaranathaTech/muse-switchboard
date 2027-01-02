import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TOKEN } from "./helpers.js";

const CLI = new URL("../../dist/cli.js", import.meta.url).pathname;
const PEER_TOKEN = "SUPERSECRETPEERTOKEN" + "q".repeat(30);
const children: ChildProcess[] = [];

afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

/** `serve` for real, with only node on PATH so no real AI CLI is ever found. */
async function serve(setup: (dirs: { config: string; state: string }) => Promise<void>) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "sb-start-")));
  const dirs = { config: path.join(base, "config"), state: path.join(base, "state") };
  const bin = path.join(base, "bin");
  await Promise.all([mkdir(path.join(dirs.config, "muse-switchboard"), { recursive: true }), mkdir(bin), mkdir(path.join(base, "home"))]);
  await symlink(process.execPath, path.join(bin, "node"));
  await setup(dirs);
  const port = await freePort();
  const child = spawn(process.execPath, [CLI, "serve"], {
    env: {
      PATH: bin, HOME: path.join(base, "home"), XDG_CONFIG_HOME: dirs.config, SWITCHBOARD_STATE_DIR: dirs.state,
      SWITCHBOARD_TOKEN: TOKEN, SWITCHBOARD_PORT: String(port), SWITCHBOARD_SELF_UPDATE: "0", ALLOWED_ROOTS: base,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  const exited = new Promise<number>((r) => child.once("exit", (code) => r(code ?? -1)));
  const url = `http://127.0.0.1:${port}/mcp`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !/listening/.test(output)) await new Promise((r) => setTimeout(r, 50));
  // Give the startup fleet chain time to fail, if it is going to.
  await new Promise((r) => setTimeout(r, 1000));
  const alive = child.exitCode === null;
  return { output: () => output, alive, exited, url, dirs, base };
}

async function toolsList(url: string): Promise<number> {
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return res.status;
}

describe("startup survives bad state files", () => {
  it("a fleet.json that is not JSON: starts, serves tools, never prints the file", async () => {
    const s = await serve(({ config }) =>
      writeFile(path.join(config, "muse-switchboard/fleet.json"), `[{"name":"mac","url":"https://m.ts.net/mcp","token":${PEER_TOKEN}}]`),
    );
    expect(s.alive, s.output()).toBe(true);
    expect(await toolsList(s.url)).toBe(200);
    expect(s.output()).toMatch(/not valid JSON/);
    expect(s.output()).not.toContain("SUPERSECRETPEERTOKEN");
  }, 30_000);

  it("a fleet.json peer that fails the schema (ftp://): starts with an empty fleet and a warning", async () => {
    const s = await serve(({ config }) =>
      writeFile(path.join(config, "muse-switchboard/fleet.json"), JSON.stringify([{ name: "mac", url: "ftp://m/mcp", token: PEER_TOKEN }])),
    );
    expect(s.alive, s.output()).toBe(true);
    expect(await toolsList(s.url)).toBe(200);
    expect(s.output()).toMatch(/fleet/i);
    expect(s.output()).not.toContain("SUPERSECRETPEERTOKEN");
  }, 30_000);

  it("a remote-task journal holding null entries: starts", async () => {
    const s = await serve(async ({ state }) => {
      await mkdir(state, { recursive: true });
      await writeFile(path.join(state, "fleet-remote-tasks.json"), "[null, 3, \"x\", {\"peer\": null}]");
    });
    expect(s.alive, s.output()).toBe(true);
    expect(await toolsList(s.url)).toBe(200);
  }, 30_000);

  it("a Tailscale CLI that exits 0 without printing JSON: starts", async () => {
    const s = await serve(async ({ config }) => {
      const fake = path.join(path.dirname(config), "bin/tailscale");
      await writeFile(fake, "#!/bin/sh\necho 'The Tailscale CLI failed to start'\n", { mode: 0o755 });
    });
    expect(s.alive, s.output()).toBe(true);
    expect(await toolsList(s.url)).toBe(200);
  }, 30_000);

  it("creates the state dir and the isolated config dir private (0700)", async () => {
    const s = await serve(async () => undefined);
    expect(s.alive, s.output()).toBe(true);
    expect((await stat(s.dirs.state)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(s.dirs.state, "isolated-config"))).mode & 0o777).toBe(0o700);
  }, 30_000);

  it("tightens an existing state dir that was created group-writable", async () => {
    const s = await serve(async ({ state }) => {
      await mkdir(state, { recursive: true, mode: 0o775 });
    });
    expect(s.alive, s.output()).toBe(true);
    expect((await stat(s.dirs.state)).mode & 0o777).toBe(0o700);
  }, 30_000);
});
