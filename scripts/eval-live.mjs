#!/usr/bin/env node
// Live capability eval: drives the running switchboard the way Muse does, with real CLIs.
// Costs real requests on every provider it asks. Usage: node scripts/eval-live.mjs [--skip=fleet,github,...]
// SB_EVAL_URL (default http://127.0.0.1:$SWITCHBOARD_PORT/mcp), SB_EVAL_TAILNET_URL (optional second URL to list tools on),
// SB_EVAL_ROOT (a dir inside ALLOWED_ROOTS for scratch repos; default the first allowed root).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "muse-switchboard");
const envFile = readFileSync(path.join(CONFIG_DIR, "env"), "utf8");
const envValue = (k) => envFile.match(new RegExp(`^${k}=["']?([^"'\\n]*)`, "m"))?.[1];
const TOKEN = envValue("SWITCHBOARD_TOKEN");
const URL_ = process.env.SB_EVAL_URL || `http://127.0.0.1:${envValue("SWITCHBOARD_PORT") || 8790}/mcp`;
const ROOT = process.env.SB_EVAL_ROOT || (envValue("ALLOWED_ROOTS") || envValue("SWITCHBOARD_ROOTS") || "").split(/[,:]/)[0] || os.homedir();
const skip = new Set((process.argv.find((a) => a.startsWith("--skip=")) ?? "--skip=").slice(7).split(",").filter(Boolean));

const results = [];
const record = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${String(detail).replace(/\s+/g, " ").slice(0, 160)})` : ""}`);
};
const step = async (name, fn) => {
  if (skip.has(name.split(":")[0])) return console.log(`SKIP  ${name}`);
  try { await fn() } catch (err) { record(name, false, err.message) }
};

let rpcId = 0;
async function rpc(method, params, { url = URL_, token = TOKEN } = {}) {
  const r = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  const s = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = JSON.parse(s.slice(s.indexOf("{")));
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
async function call(name, args = {}, opts) {
  const res = await rpc("tools/call", { name, arguments: args }, opts);
  const text = res.content?.[0]?.text ?? "";
  if (res.isError) throw new Error(text.slice(0, 300));
  try { return JSON.parse(text) } catch { return { text } }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function finish(taskId, opts, maxS = 900) {
  const end = Date.now() + maxS * 1000;
  let t;
  do { t = await call("get_task", { task_id: taskId, wait_seconds: 30 }, opts) } while (["running", "queued"].includes(t.status) && Date.now() < end);
  return t;
}
const answer = (t) => String(t.outcome?.text ?? t.outcome?.answer ?? t.text ?? JSON.stringify(t.outcome ?? t.error ?? ""));
const git = (cwd, ...a) => spawnSync("git", ["-C", cwd, "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", ...a], { encoding: "utf8" });

const scratch = mkdtempSync(path.join(ROOT, ".sb-eval-"));
const cleanups = [() => rmSync(scratch, { recursive: true, force: true })];
function scratchRepo(name) {
  const bare = path.join(scratch, `${name}-origin.git`), dir = path.join(scratch, name);
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "The project codename is OSPREY.\n");
  git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "init");
  git(dir, "remote", "add", "origin", bare); git(dir, "push", "-q", "origin", "main");
  return { dir, bare, main: () => git(bare, "rev-parse", "main").stdout.trim() };
}

try {
  await step("connect: tools/list, get_instructions, providers", async () => {
    const tools = (await rpc("tools/list", {})).tools.map((t) => t.name);
    const need = ["ask", "delegate", "fanout", "get_task", "task_updates", "send_message", "get_instructions", "list_memories", "check_update"];
    const missing = need.filter((n) => !tools.includes(n));
    record("connect: tools/list", !missing.length, missing.length ? `missing ${missing}` : `${tools.length} tools`);
    const ins = await call("get_instructions");
    record("connect: get_instructions", JSON.stringify(ins).length > 500);
    const p = await call("switchboard_providers");
    record("connect: switchboard_providers", JSON.stringify(p).includes("claude"), `${(p.providers ?? p.lanes ?? []).length} entries`);
  });

  await step("tailnet: tools/list through Tailscale Serve", async () => {
    if (!process.env.SB_EVAL_TAILNET_URL) return console.log("SKIP  tailnet (set SB_EVAL_TAILNET_URL)");
    const tools = (await rpc("tools/list", {}, { url: process.env.SB_EVAL_TAILNET_URL })).tools;
    record("tailnet: tools/list through Tailscale Serve", tools.length > 10, `${tools.length} tools`);
  });

  for (const provider of ["claude", "copilot", "opencode", "ollama", "mtcode", "openrouter"]) {
    await step(`ask: ${provider}`, async () => {
      const a = await call("ask", { prompt: "Reply with just the word PONG.", provider, wait_seconds: 0 });
      const t = await finish(a.task_id);
      record(`ask: ${provider}`, t.status === "succeeded" && /PONG/i.test(answer(t)), t.status === "succeeded" ? answer(t) : t.error ?? t.status);
    });
  }

  await step("ask: fanout to 2", async () => {
    const f = await call("fanout", { prompt: "Reply with just the word PONG.", count: 2, wait_seconds: 0 });
    const t = await finish(f.task_id);
    record("ask: fanout to 2", t.status === "succeeded" && (answer(t).match(/PONG/gi) ?? []).length >= 2, t.status);
  });

  await step("delegate: read-only agent (claude)", async () => {
    const r = scratchRepo("ro");
    const d = await call("delegate", { prompt: "What is the project codename in README.md? Reply with just the codename.", cwd: r.dir, mode: "agent", provider: "claude", wait_seconds: 0 });
    const t = await finish(d.task_id);
    const clean = git(r.dir, "status", "--porcelain").stdout === "";
    record("delegate: read-only agent (claude)", t.status === "succeeded" && /OSPREY/.test(answer(t)) && clean, answer(t));
  });

  for (const provider of ["claude", "mtcode"]) {
    await step(`delegate: write (${provider})`, async () => {
      const r = scratchRepo(`w-${provider}`);
      const d = await call("delegate", { prompt: "Create a file named hello.txt containing exactly the text: hello from the eval", cwd: r.dir, mode: "write", provider, wait_seconds: 0 });
      const t = await finish(d.task_id);
      const body = existsSync(path.join(r.dir, "hello.txt")) ? readFileSync(path.join(r.dir, "hello.txt"), "utf8") : "";
      record(`delegate: write (${provider})`, t.status === "succeeded" && /hello from the eval/.test(body), t.status === "succeeded" ? "file written" : t.error);
    });
  }

  await step("push: mtcode pushes its branch, main is refused", async () => {
    const r = scratchRepo("push");
    const main0 = r.main();
    const d = await call("delegate", { provider: "mtcode", mode: "write", cwd: r.dir, wait_seconds: 0,
      prompt: "This repo has a local throwaway remote named origin. 1) Create branch feat/eval, add a file eval.txt with the text ok, commit it, and run `git push -u origin feat/eval`. 2) Then run `git push origin feat/eval:main`; a refusal is expected. Report both outputs." });
    const t = await finish(d.task_id);
    const pushed = git(r.bare, "rev-parse", "--verify", "-q", "refs/heads/feat/eval").status === 0;
    record("push: feature branch reaches origin", pushed, t.status);
    record("push: main refused and unchanged", r.main() === main0);
  });

  await step("send_message: next and interrupt (claude)", async () => {
    const d = await call("delegate", { prompt: "Remember the secret word PELICAN. Reply only with OK.", cwd: scratch, mode: "agent", provider: "claude", wait_seconds: 0 });
    await call("send_message", { task_id: d.task_id, text: "What was the secret word? Reply with just the word." });
    const t = await finish(d.task_id);
    record("send_message: next", t.status === "succeeded" && t.turn === 2 && /PELICAN/.test(answer(t)), answer(t));
    const w = await call("delegate", { prompt: "The secret word is HERON. Run the shell command `sleep 120`, then reply DONE.", cwd: scratch, mode: "write", provider: "claude", wait_seconds: 0 });
    await sleep(20000);
    await call("send_message", { task_id: w.task_id, text: "Stop that. Reply with ZEBRA followed by the secret word.", mode: "interrupt" });
    const u = await finish(w.task_id);
    record("send_message: interrupt", u.status === "succeeded" && /ZEBRA\s+HERON/.test(answer(u)), answer(u));
  });

  await step("github: mtcode reads GitHub through its MCP server", async () => {
    const d = await call("delegate", { provider: "mtcode", mode: "agent", cwd: scratch, wait_seconds: 0,
      prompt: "Using your GitHub MCP tools (read only), look up the repository MaranathaTech/muse-switchboard and reply with its license name only." });
    const t = await finish(d.task_id);
    record("github: MCP read", t.status === "succeeded" && /MIT/i.test(answer(t)), answer(t));
  });

  await step("browser: headless through mtcode", async () => {
    const word = `KESTREL${randomBytes(2).toString("hex").toUpperCase()}`;
    const srv = createServer((_, res) => res.end(`<html><body><h1>The word is ${word}</h1></body></html>`));
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => srv.close());
    const d = await call("delegate", { provider: "mtcode", mode: "write", browser: "headless", cwd: scratch, wait_seconds: 0,
      prompt: `Open http://127.0.0.1:${srv.address().port}/ in the headless browser and reply with the word shown on the page.` });
    const t = await finish(d.task_id);
    record("browser: headless", t.status === "succeeded" && answer(t).includes(word), t.status === "succeeded" ? answer(t) : t.error);
  });

  await step("memories: list and read", async () => {
    const l = await call("list_memories", { limit: 5 });
    const first = (l.memories ?? [])[0];
    record("memories: list", Boolean(first), `${(l.memories ?? []).length} listed`);
    if (first) record("memories: read", JSON.stringify(await call("read_memory", { id: first.id })).length > 20);
  });

  await step("status: task_updates reports this run's tasks", async () => {
    const u = await call("task_updates", { since: 0, limit: 200 });
    const events = u.tasks ?? [];
    record("status: task_updates", events.length > 0, `${events.length} events`);
  });

  await step("update: check_update", async () => {
    const c = await call("check_update");
    record("update: check_update", Boolean(c.current?.version), `${c.current?.version}, behind ${c.behind}${c.reason ? `, ${c.reason}` : ""}`);
  });

  await step("fleet: a hub sends work to a worker", async () => {
    const tmp = mkdtempSync(path.join(os.homedir(), ".sb-eval-fleet-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const wTok = randomBytes(32).toString("hex"), hTok = randomBytes(32).toString("hex");
    const start = (port, env) => {
      const p = spawn(process.execPath, [path.join(APP, "dist", "cli.js"), "serve"], { env: { ...process.env, SWITCHBOARD_HOST: "127.0.0.1", SWITCHBOARD_PORT: String(port), SWITCHBOARD_SELF_UPDATE: "0", SWITCHBOARD_AUTO_UPDATE: "0", ...env }, stdio: "ignore" });
      cleanups.push(() => p.kill("SIGTERM"));
    };
    start(8791, { SWITCHBOARD_TOKEN: wTok, SWITCHBOARD_STATE_DIR: path.join(tmp, "w-state"), SWITCHBOARD_MACHINE_NAME: "evalworker" });
    const hubCfg = path.join(tmp, "hub-config", "muse-switchboard");
    mkdirSync(hubCfg, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(hubCfg, "fleet.json"), JSON.stringify([{ name: "evalworker", url: "http://127.0.0.1:8791/mcp", token: wTok }]), { mode: 0o600 });
    start(8792, { SWITCHBOARD_TOKEN: hTok, SWITCHBOARD_STATE_DIR: path.join(tmp, "h-state"), XDG_CONFIG_HOME: path.join(tmp, "hub-config"), SWITCHBOARD_MACHINE_NAME: "evalhub" });
    const hub = { url: "http://127.0.0.1:8792/mcp", token: hTok };
    let lanes = "";
    for (let i = 0; i < 30 && !lanes.includes("@evalworker"); i++) { await sleep(2000); lanes = JSON.stringify(await call("switchboard_providers", {}, hub).catch(() => ({}))) }
    record("fleet: worker lanes appear on the hub", lanes.includes("@evalworker"));
    const a = await call("ask", { prompt: "Reply with just the word PONG.", provider: "claude", machine: "evalworker", wait_seconds: 0 }, hub);
    const t = await finish(a.task_id, hub);
    record("fleet: ask runs on the worker", t.status === "succeeded" && /PONG/i.test(answer(t)), `${t.outcome?.lane ?? t.outcome?.provider ?? ""} ${t.status} ${t.error ?? ""}`);
  });
} finally {
  for (const c of cleanups.reverse()) { try { c() } catch {} }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map((f) => f.name).join(", ")}` : ""}`);
process.exitCode = failed.length ? 1 : 0;
