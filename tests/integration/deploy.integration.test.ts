import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { access, chmod, constants, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { MAC_APP_CLI } from "../../src/shared/tailscale.js";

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
    // Background would throttle every AI CLI and the self-update tests, which then time out and roll back.
    expect(xml).toMatch(/<key>ProcessType<\/key>\s*<string>Standard<\/string>/);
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

  it("refuses control characters that would add unit lines or split plist arguments", async () => {
    const out = path.join(await tmp(), "unit.service");
    await expect(
      run(process.execPath, [RENDER, UNIT, out, "--systemd", "NODE=/usr/bin/node", "APP_DIR=/srv/sb", "ENV_FILE=/home/u/x\nExecStartPre=/bin/touch /tmp/pwn"]),
    ).rejects.toThrow(/ENV_FILE must not contain control characters/);
    await expect(readFile(out)).rejects.toThrow();
    const plist = path.join(await tmp(), "agent.plist");
    await expect(
      run(process.execPath, [RENDER, PLIST, plist, "--xml", "LABEL=l", "PROGRAM_ARGS=/opt/node\n/app\rx/dist/cli.js", "PATH=/bin", "APP_DIR=/app", "LOG_FILE=/l"]),
    ).rejects.toThrow(/PROGRAM_ARGS must not contain control characters/);
    await expect(
      run(process.execPath, [RENDER, PLIST, plist, "--xml", "LABEL=l", "PROGRAM_ARGS=/opt/node", "PATH=/bin", "APP_DIR=/a\nb", "LOG_FILE=/l"]),
    ).rejects.toThrow(/APP_DIR must not contain control characters/);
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

  it("falls back to the macOS app's CLI, and fails clearly when Tailscale is missing", async () => {
    const empty = await tmp();
    // The app's path is fixed, so what "not on PATH" means depends on whether this machine has the app.
    const hasApp = await access(MAC_APP_CLI, constants.X_OK).then(() => true, () => false);
    if (hasApp) expect(await sh("tailscale_bin", { PATH: empty, HOME: empty })).toBe(MAC_APP_CLI);
    else await expect(sh("tailscale_bin", { PATH: empty, HOME: empty })).rejects.toThrow(/Tailscale CLI not found/);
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
      'SWITCHBOARD_TOKEN=abc\nALLOWED_ROOTS="/new/a,/new b"\n# comment\nSWITCHBOARD_ALLOW_WRITE="1"\n',
    );
  });

  it("keeps one line per key, refuses line breaks in values, and strips quotes when reading", async () => {
    const home = await tmp();
    const file = path.join(home, ".config/muse-switchboard/env");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'SWITCHBOARD_ALLOW_WRITE=0\nOTHER=1\nSWITCHBOARD_ALLOW_WRITE=1\nSWITCHBOARD_PORT="8791"\n');
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home };
    await sh("set_env_value SWITCHBOARD_ALLOW_WRITE 0", env);
    expect(await readFile(file, "utf8")).toBe('SWITCHBOARD_ALLOW_WRITE="0"\nOTHER=1\nSWITCHBOARD_PORT="8791"\n');
    await expect(sh('set_env_value OTHER "$(printf "a\\nEVIL=1")"', env)).rejects.toThrow(/line break/);
    expect(await sh("env_value SWITCHBOARD_PORT", env)).toBe("8791");
  });

  // Serve status JSON for this machine: which port-443 "/" handler proxies where, and which hosts have Funnel on.
  const serveStatus = (web: Record<string, string>, funnel: string[] = []) =>
    JSON.stringify({
      Web: Object.fromEntries(Object.entries(web).map(([hp, proxy]) => [hp, { Handlers: { "/": { Proxy: proxy } } }])),
      AllowFunnel: Object.fromEntries(funnel.map((hp) => [hp, true])),
    });

  it("detects whether Tailscale publishes this switchboard (443, our port) on the internet", async () => {
    const dir = await tmp();
    const fake = path.join(dir, "tailscale");
    const mode = async (json: string, port = "8790") => {
      await writeFile(fake, `#!/bin/sh\necho '${json}'\n`);
      await chmod(fake, 0o755);
      return sh(`current_publish_mode "${fake}" ${port}`, { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir });
    };
    expect(await mode(serveStatus({ "box.ts.net:443": "http://127.0.0.1:8790" }, ["box.ts.net:443"]))).toBe("funnel");
    expect(await mode(serveStatus({ "box.ts.net:443": "http://localhost:8790" }, ["box.ts.net:443"]))).toBe("funnel");
    // Another app's Funnel (another port, or 443 for another backend) is not ours to keep on.
    expect(await mode(serveStatus({ "box.ts.net:8443": "http://127.0.0.1:3000" }, ["box.ts.net:8443"]))).toBe("tailnet");
    expect(await mode(serveStatus({ "box.ts.net:443": "http://127.0.0.1:3000" }, ["box.ts.net:443"]))).toBe("tailnet");
    expect(await mode(serveStatus({ "box.ts.net:443": "http://127.0.0.1:8790" }, ["box.ts.net:443"]), "8791")).toBe("tailnet");
    expect(await mode(serveStatus({ "box.ts.net:443": "http://127.0.0.1:8790" }))).toBe("tailnet");
    expect(await mode('{"AllowFunnel":{"box:443":true}}')).toBe("tailnet");
    expect(await mode("not json")).toBe("tailnet");
  });

  it("says who owns port 443's / handler", async () => {
    const dir = await tmp();
    const fake = path.join(dir, "tailscale");
    const owner = async (json: string) => {
      await writeFile(fake, `#!/bin/sh\necho '${json}'\n`);
      await chmod(fake, 0o755);
      return sh(`serve_443_state "${fake}" 8790`, { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir });
    };
    expect(await owner("{}")).toBe("none");
    expect(await owner(serveStatus({ "box.ts.net:8443": "http://127.0.0.1:3000" }, ["box.ts.net:8443"]))).toBe("none");
    expect(await owner(serveStatus({ "box.ts.net:443": "http://127.0.0.1:8790" }))).toBe("ours");
    expect(await owner(serveStatus({ "box.ts.net:443": "http://127.0.0.1:8790" }, ["box.ts.net:443"]))).toBe("ours-funnel");
    expect(await owner(serveStatus({ "box.ts.net:443": "http://127.0.0.1:3000" }))).toBe("other http://127.0.0.1:3000");
  });

  it("writes env values double-quoted so node --env-file keeps a # in a path, and refuses characters no reader agrees on", async () => {
    const home = await tmp();
    const file = path.join(home, ".config/muse-switchboard/env");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "SWITCHBOARD_TOKEN=abc\nALLOWED_ROOTS=/old\n");
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home };
    await sh("set_env_value ALLOWED_ROOTS '/Users/x/work/#client,/Users/x/C# proj'", env);
    expect(await readFile(file, "utf8")).toBe('SWITCHBOARD_TOKEN=abc\nALLOWED_ROOTS="/Users/x/work/#client,/Users/x/C# proj"\n');
    expect(await sh("env_value ALLOWED_ROOTS", env)).toBe("/Users/x/work/#client,/Users/x/C# proj");
    expect(await sh("env_value SWITCHBOARD_TOKEN", env)).toBe("abc");
    const viaNode = await run(process.execPath, [`--env-file=${file}`, "-e", "console.log(process.env.ALLOWED_ROOTS)"], { env: {} });
    expect(viaNode.stdout.trim()).toBe("/Users/x/work/#client,/Users/x/C# proj");
    for (const bad of ['a"b', "a\\\\b", "a\tb"]) await expect(sh(`set_env_value OTHER "$(printf '${bad}')"`, env)).rejects.toThrow(/must not contain/);
  });

  it("writes a new env file with every value quoted, or nothing when a value is unsafe", async () => {
    const home = await tmp();
    const file = path.join(home, ".config/muse-switchboard/env");
    await mkdir(path.dirname(file), { recursive: true });
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home };
    await sh(`ALLOWED_ROOTS='/w/#c' write_new_env_file ${"t".repeat(64)}`, env);
    const text = await readFile(file, "utf8");
    expect(text).toContain(`SWITCHBOARD_TOKEN="${"t".repeat(64)}"`);
    expect(text).toContain('ALLOWED_ROOTS="/w/#c"');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const viaNode = await run(process.execPath, [`--env-file=${file}`, "-e", "console.log(process.env.ALLOWED_ROOTS, process.env.SWITCHBOARD_PORT)"], { env: {} });
    expect(viaNode.stdout.trim()).toBe("/w/#c 8790");
    const home2 = await tmp();
    const file2 = path.join(home2, ".config/muse-switchboard/env");
    await mkdir(path.dirname(file2), { recursive: true });
    await expect(sh(`ALLOWED_ROOTS='/w/"x' write_new_env_file ${"t".repeat(64)}`, { ...env, HOME: home2 })).rejects.toThrow(/must not contain/);
    await expect(stat(file2)).rejects.toThrow();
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
  // A fake tailscale CLI that logs its arguments and keeps a small serve state in files:
  // web443 (the proxy on 443 "/"), funnel443 (Funnel on for 443) and extra (another app's :8443 Funnel).
  async function fakeTailscale(opts: { funnelStaysOn?: boolean; other443?: string; other8443?: boolean } = {}) {
    const dir = await tmp();
    const bin = path.join(dir, "tailscale");
    const log = path.join(dir, "calls.log");
    if (opts.other443) await writeFile(path.join(dir, "web443"), opts.other443);
    if (opts.funnelStaysOn) await writeFile(path.join(dir, "sticky"), "1");
    await writeFile(
      bin,
      `#!/bin/sh
D="${dir}"
echo "$*" >> "${log}"
case "$*" in
  "serve --bg "*) printf '%s' "$3" > "$D/web443" ;;
  "funnel --bg "*) printf '%s' "$3" > "$D/web443"; echo 1 > "$D/funnel443" ;;
  "funnel --https=443 off") [ -f "$D/sticky" ] || rm -f "$D/funnel443" ;;
  "serve --https=443 off") rm -f "$D/web443" "$D/funnel443" ;;
  "serve status --json")
    W=""; F=""
    [ -f "$D/web443" ] && W="\\"box.ts.net:443\\":{\\"Handlers\\":{\\"/\\":{\\"Proxy\\":\\"$(cat "$D/web443")\\"}}}"
    [ -f "$D/funnel443" ] && F="\\"box.ts.net:443\\":true"
    if [ -n "${opts.other8443 ? "1" : ""}" ]; then
      W="$W\${W:+,}\\"box.ts.net:8443\\":{\\"Handlers\\":{\\"/\\":{\\"Proxy\\":\\"http://127.0.0.1:3000\\"}}}"
      F="$F\${F:+,}\\"box.ts.net:8443\\":true"
    fi
    echo "{\\"Web\\":{$W},\\"AllowFunnel\\":{$F}}" ;;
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
  const calls = async (ts: { log: string }) => (await readFile(ts.log, "utf8")).trim().split("\n");

  it("publishes on the tailnet only by default and never turns Funnel on", async () => {
    const ts = await fakeTailscale();
    const { stdout } = await withHealth((port) => publish([], ts, port));
    const c = await calls(ts);
    expect(c).toContain("funnel --https=443 off");
    expect(c.some((x) => /^serve --bg http:\/\/127\.0\.0\.1:\d+$/.test(x))).toBe(true);
    expect(c.some((x) => x.startsWith("funnel --bg"))).toBe(false);
    expect(stdout).toContain("tailnet only");
    expect(stdout).toContain("https://box.example.ts.net/mcp");
    expect(stdout).toContain("serve --https=443 off");
    expect(stdout).not.toContain("serve reset");
  });

  it("publishes on the public internet with --funnel", async () => {
    const ts = await fakeTailscale();
    const { stdout } = await withHealth((port) => publish(["--funnel"], ts, port));
    expect(await readFile(ts.log, "utf8")).toMatch(/^funnel --bg http:\/\/127\.0\.0\.1:\d+$/m);
    expect(stdout).toContain("public internet");
  });

  it("fails if Funnel is still on for the switchboard after a tailnet-only publish", async () => {
    const ts = await fakeTailscale({ funnelStaysOn: true });
    await writeFile(path.join(ts.dir, "funnel443"), "1");
    await expect(withHealth((port) => publish([], ts, port))).rejects.toThrow(/Funnel is still on/);
  });

  it("ignores another app's Funnel on another port", async () => {
    const ts = await fakeTailscale({ other8443: true });
    const { stdout } = await withHealth((port) => publish([], ts, port));
    expect(stdout).toContain("tailnet only");
    expect((await calls(ts)).some((x) => /reset/.test(x))).toBe(false);
  });

  it("refuses to replace another app's handler on 443 unless asked to", async () => {
    const ts = await fakeTailscale({ other443: "http://127.0.0.1:3000" });
    await expect(withHealth((port) => publish([], ts, port))).rejects.toThrow(/already serves http:\/\/127\.0\.0\.1:3000/);
    expect((await calls(ts)).filter((x) => x !== "serve status --json")).toEqual([]);
    const { stdout } = await withHealth((port) => publish(["--replace"], ts, port));
    expect(stdout).toContain("tailnet only");
  });
});

describe("unpublishing (scripts/lib.sh unpublish_switchboard)", () => {
  async function fake(json: string) {
    const dir = await tmp();
    const bin = path.join(dir, "tailscale");
    const log = path.join(dir, "calls.log");
    await writeFile(bin, `#!/bin/sh\necho "$*" >> "${log}"\n[ "$*" = "serve status --json" ] && echo '${json}'\nexit 0\n`);
    await chmod(bin, 0o755);
    return { dir, bin, log };
  }
  const unpublish = (ts: { dir: string; bin: string }) =>
    run("/bin/bash", ["-c", `set -euo pipefail; . "${LIB}"; unpublish_switchboard "${ts.bin}" 8790`], {
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: ts.dir },
    });
  const web = (proxy: string, funnel: boolean) =>
    JSON.stringify({ Web: { "box.ts.net:443": { Handlers: { "/": { Proxy: proxy } } } }, AllowFunnel: funnel ? { "box.ts.net:443": true } : {} });

  it("turns off Funnel and Serve on 443 only when they point at the switchboard, never reset", async () => {
    const ours = await fake(web("http://127.0.0.1:8790", true));
    await unpublish(ours);
    const c = (await readFile(ours.log, "utf8")).trim().split("\n");
    expect(c).toEqual(["serve status --json", "funnel --https=443 off", "serve --https=443 off"]);
    const tailnet = await fake(web("http://127.0.0.1:8790", false));
    await unpublish(tailnet);
    expect((await readFile(tailnet.log, "utf8")).trim().split("\n")).toEqual(["serve status --json", "serve --https=443 off"]);
    const other = await fake(web("http://127.0.0.1:3000", true));
    const { stdout } = await unpublish(other);
    expect((await readFile(other.log, "utf8")).trim().split("\n")).toEqual(["serve status --json"]);
    expect(stdout).toMatch(/another app/);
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
