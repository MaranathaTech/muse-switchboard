import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RENDER = path.join(ROOT, "scripts/render-template.mjs");
const PLIST = path.join(ROOT, "deploy/launchd/com.maranathatech.muse-switchboard.plist");
const UNIT = path.join(ROOT, "deploy/systemd/muse-switchboard.service");
const LIB = path.join(ROOT, "scripts/lib.sh");
const PUBLISH = path.join(ROOT, "scripts/publish.sh");

async function tmp(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "sb-deploy-"));
}

describe("service templates", () => {
  it("renders the launchd plist with escaped values and one <string> per program argument", async () => {
    const out = path.join(await tmp(), "agent.plist");
    await run(process.execPath, [
      RENDER, PLIST, out, "--xml",
      "LABEL=com.maranathatech.muse-switchboard",
      "PROGRAM_ARGS=/usr/bin/caffeinate\n-s\n/opt/node\n--env-file=/Users/me/.config/muse-switchboard/env\n/app/dist/cli.js\nserve",
      "PATH=/opt/homebrew/bin:/weird&<dir>",
      "APP_DIR=/app",
      "LOG_FILE=/Users/me/Library/Logs/muse-switchboard.log",
    ]);
    const xml = await readFile(out, "utf8");
    expect(xml).not.toMatch(/@[A-Z_]+@/);
    expect(xml).toContain("<string>/opt/homebrew/bin:/weird&amp;&lt;dir&gt;</string>");
    const args = [...xml.matchAll(/<array>([\s\S]*?)<\/array>/g)][0][1].match(/<string>(.*?)<\/string>/g);
    expect(args).toEqual([
      "<string>/usr/bin/caffeinate</string>",
      "<string>-s</string>",
      "<string>/opt/node</string>",
      "<string>--env-file=/Users/me/.config/muse-switchboard/env</string>",
      "<string>/app/dist/cli.js</string>",
      "<string>serve</string>",
    ]);
  });

  it("renders the systemd unit", async () => {
    const out = path.join(await tmp(), "unit.service");
    await run(process.execPath, [RENDER, UNIT, out, "--systemd", "NODE=/usr/bin/node", "APP_DIR=/srv/sb", "ENV_FILE=/home/me/.config/muse-switchboard/env"]);
    const unit = await readFile(out, "utf8");
    expect(unit).toContain('ExecStart="/usr/bin/node" "/srv/sb/dist/cli.js" serve');
    expect(unit).toContain("EnvironmentFile=/home/me/.config/muse-switchboard/env");
  });

  it("quotes and escapes systemd values with spaces, % and $", async () => {
    const out = path.join(await tmp(), "unit.service");
    await run(process.execPath, [RENDER, UNIT, out, "--systemd", "NODE=/opt/my node/bin/node", "APP_DIR=/srv/100% $HOME sb", "ENV_FILE=/x/50%/env"]);
    const unit = await readFile(out, "utf8");
    expect(unit).toContain('ExecStart="/opt/my node/bin/node" "/srv/100%% $$HOME sb/dist/cli.js" serve');
    expect(unit).toContain("EnvironmentFile=/x/50%%/env");
  });

  it("refuses to leave a placeholder unfilled", async () => {
    const out = path.join(await tmp(), "unit.service");
    await expect(run(process.execPath, [RENDER, UNIT, out, "--systemd", "NODE=/usr/bin/node", "ENV_FILE=/e"])).rejects.toThrow(/Unfilled placeholder @APP_DIR@/);
  });
});

describe("scripts/lib.sh", () => {
  async function sh(script: string, env: Record<string, string>) {
    const { stdout } = await run("/bin/bash", ["-c", `set -euo pipefail; . "${LIB}"; ${script}`], { env: { ...env } });
    return stdout.trim();
  }

  it("finds the Tailscale CLI from TAILSCALE_BIN, then PATH", async () => {
    const dir = await tmp();
    const fake = path.join(dir, "tailscale");
    await writeFile(fake, "#!/bin/sh\n");
    await chmod(fake, 0o755);
    expect(await sh("tailscale_bin", { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, TAILSCALE_BIN: "/x/ts" })).toBe("/x/ts");
    expect(await sh("tailscale_bin", { PATH: `${dir}:/usr/bin:/bin`, HOME: dir })).toBe(fake);
  });

  it("fails clearly when Tailscale is missing", async () => {
    const empty = await tmp();
    await expect(sh("tailscale_bin", { PATH: empty, HOME: empty })).rejects.toThrow(/Tailscale CLI not found/);
  });

  it("updates or appends env values without touching other lines", async () => {
    const home = await tmp();
    const file = path.join(home, ".config/muse-switchboard/env");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "SWITCHBOARD_TOKEN=abc\nALLOWED_ROOTS=/old\n# comment\n");
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home };
    await sh("set_env_value ALLOWED_ROOTS '/new/a,/new b'", env);
    await sh("set_env_value SWITCHBOARD_ALLOW_WRITE 1", env);
    expect(await readFile(file, "utf8")).toBe(
      "SWITCHBOARD_TOKEN=abc\nALLOWED_ROOTS=/new/a,/new b\n# comment\nSWITCHBOARD_ALLOW_WRITE=1\n",
    );
  });

  it("keeps one line per key, refuses line breaks in values, and strips quotes when reading", async () => {
    const home = await tmp();
    const file = path.join(home, ".config/muse-switchboard/env");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'SWITCHBOARD_ALLOW_WRITE=0\nOTHER=1\nSWITCHBOARD_ALLOW_WRITE=1\nSWITCHBOARD_PORT="8791"\n');
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home };
    await sh("set_env_value SWITCHBOARD_ALLOW_WRITE 0", env);
    expect(await readFile(file, "utf8")).toBe('SWITCHBOARD_ALLOW_WRITE=0\nOTHER=1\nSWITCHBOARD_PORT="8791"\n');
    await expect(sh('set_env_value OTHER "$(printf "a\\nEVIL=1")"', env)).rejects.toThrow(/line break/);
    expect(await sh("env_value SWITCHBOARD_PORT", env)).toBe("8791");
  });

  it("detects whether Tailscale currently publishes on the internet", async () => {
    const dir = await tmp();
    const fake = path.join(dir, "tailscale");
    const mode = async (json: string) => {
      await writeFile(fake, `#!/bin/sh\necho '${json}'\n`);
      await chmod(fake, 0o755);
      return sh(`current_publish_mode "${fake}"`, { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir });
    };
    expect(await mode('{"AllowFunnel":{"box:443":true}}')).toBe("funnel");
    expect(await mode('{"TCP":{"443":{}}}')).toBe("tailnet");
    expect(await mode("not json")).toBe("tailnet");
  });

  it("reads single values from the env file without sourcing it", async () => {
    const home = await tmp();
    await mkdir(path.join(home, ".config/muse-switchboard"), { recursive: true });
    await writeFile(path.join(home, ".config/muse-switchboard/env"), "SWITCHBOARD_PORT=9123\nEVIL=$(touch /tmp/pwned)\n");
    expect(await sh("env_value SWITCHBOARD_PORT", { PATH: "/usr/bin:/bin", HOME: home })).toBe("9123");
    expect(await sh("env_value MISSING", { PATH: "/usr/bin:/bin", HOME: home })).toBe("");
  });
});

describe("scripts/publish.sh", () => {
  // A fake tailscale CLI that logs its arguments and reports Funnel as on or off.
  async function fakeTailscale(funnelStaysOn = false) {
    const dir = await tmp();
    const bin = path.join(dir, "tailscale");
    const log = path.join(dir, "calls.log");
    await writeFile(
      bin,
      `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  "serve status --json") if [ -n "${funnelStaysOn ? "1" : ""}" ] || grep -q '^funnel --bg' "${log}"; then echo '{"AllowFunnel":{"box.ts.net:443":true}}'; else echo '{}'; fi ;;
  "status --json") echo '{"Self":{"DNSName":"box.example.ts.net."}}' ;;
esac
`,
    );
    await chmod(bin, 0o755);
    return { dir, bin, log };
  }

  async function withHealth<T>(fn: (port: number) => Promise<T>): Promise<T> {
    const server: Server = createServer((_req, res) => res.end("{}"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      return await fn((server.address() as AddressInfo).port);
    } finally {
      server.close();
    }
  }

  const publish = (args: string[], ts: { dir: string; bin: string }, port: number) =>
    run("/bin/bash", [PUBLISH, ...args], {
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: ts.dir, TAILSCALE_BIN: ts.bin, SWITCHBOARD_PORT: String(port) },
    });

  it("publishes on the tailnet only by default and never turns Funnel on", async () => {
    const ts = await fakeTailscale();
    const { stdout } = await withHealth((port) => publish([], ts, port));
    const calls = (await readFile(ts.log, "utf8")).trim().split("\n");
    expect(calls).toContain("funnel --https=443 off");
    expect(calls.some((c) => /^serve --bg http:\/\/127\.0\.0\.1:\d+$/.test(c))).toBe(true);
    expect(calls.some((c) => c.startsWith("funnel --bg"))).toBe(false);
    expect(stdout).toContain("tailnet only");
    expect(stdout).toContain("https://box.example.ts.net/mcp");
  });

  it("publishes on the public internet with --funnel", async () => {
    const ts = await fakeTailscale();
    const { stdout } = await withHealth((port) => publish(["--funnel"], ts, port));
    expect(await readFile(ts.log, "utf8")).toMatch(/^funnel --bg http:\/\/127\.0\.0\.1:\d+$/m);
    expect(stdout).toContain("public internet");
  });

  it("fails if Funnel is still on after a tailnet-only publish", async () => {
    const ts = await fakeTailscale(true);
    await expect(withHealth((port) => publish([], ts, port))).rejects.toThrow(/Funnel is still on/);
  });
});

describe("installing dependencies and tools (scripts/lib.sh)", () => {
  async function sh(script: string, env: Record<string, string>) {
    return run("/bin/bash", ["-c", `set -euo pipefail; . "${LIB}"; ${script}`], { env: { PATH: "/usr/bin:/bin", ...env } }).then((r) => r.stdout.trim());
  }

  it("honors --no-ai-tools and --skip-tools", async () => {
    const wanted = (env: Record<string, string>) => sh("for t in claude ollama agy; do if tool_wanted $t; then echo $t; fi; done", { HOME: "/tmp", ...env });
    expect(await wanted({})).toBe("claude\nollama\nagy");
    expect(await wanted({ SKIP_TOOLS: "claude, ollama" })).toBe("agy");
    expect(await wanted({ NO_AI_TOOLS: "1" })).toBe("");
  });

  const platform = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;

  async function fakeNodeDist(checksumOk = true) {
    const dist = await tmp();
    const name = `node-v22.99.0-${platform}`;
    const bin = path.join(dist, name, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, "node"), "#!/bin/sh\necho v22.99.0\n");
    await writeFile(path.join(bin, "npm"), `#!/bin/sh\necho "$@" >> "$(dirname "$0")/../npm-calls"\n`);
    await chmod(path.join(bin, "node"), 0o755);
    await chmod(path.join(bin, "npm"), 0o755);
    await run("tar", ["-czf", path.join(dist, `${name}.tar.gz`), "-C", dist, name]);
    const sum = (await run("/bin/sh", ["-c", `(sha256sum "${name}.tar.gz" 2>/dev/null || shasum -a 256 "${name}.tar.gz") | cut -d' ' -f1`], { cwd: dist })).stdout.trim();
    await writeFile(path.join(dist, "SHASUMS256.txt"), `${checksumOk ? sum : "0".repeat(64)}  ${name}.tar.gz\n`);
    return dist;
  }

  it("installs a checksum-verified Node 22 into the home folder and points npm's global installs at ~/.local", async () => {
    const home = await tmp();
    const dist = await fakeNodeDist();
    await sh("install_node22", { HOME: home, SB_NODE_DIST: `file://${dist}` });
    expect((await run(path.join(home, ".local/bin/node"), [])).stdout.trim()).toBe("v22.99.0");
    const calls = await readFile(path.join(home, ".local/share/muse-switchboard/node/node-v22.99.0-" + platform, "npm-calls"), "utf8");
    expect(calls).toContain(`config set prefix ${home}/.local`);
  });

  it("refuses a Node download whose checksum does not match", async () => {
    const home = await tmp();
    const dist = await fakeNodeDist(false);
    await expect(sh("install_node22", { HOME: home, SB_NODE_DIST: `file://${dist}` })).rejects.toThrow(/checksum/);
    await expect(readFile(path.join(home, ".local/bin/node"))).rejects.toThrow();
  });
});
