import { realpath } from "node:fs/promises";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { createCliInvoker } from "../../src/app.js";
import { mergeProviders } from "../../src/config.js";
import { Catalog, laneFor } from "../../src/providers/catalog.js";
import { FAKE_CLI as FAKE_CLI_PATH, fakeProviders } from "./helpers.js";
import { scrub } from "../../src/shared/redact.js";

const signal = () => AbortSignal.timeout(10_000);
const invokeCli = createCliInvoker("/state");

function provider(id: string, behavior: string, extra: Record<string, unknown> = {}) {
  return mergeProviders(fakeProviders({ [id]: { behavior, ...extra } })).find((p) => p.id === id)!;
}

describe("invokeCli against a real child process", () => {
  it("passes the prompt on stdin, appends model args and strips ANSI", async () => {
    const lane = laneFor(provider("f", "ok", { modelArgs: ["-m", "{model}"] }), "m1");
    const r = await invokeCli(lane, { mode: "agent", prompt: "hello", cwd: os.tmpdir() }, signal());
    expect(r).toEqual({ ok: true, text: "answer from fake: hello args=--agent -m m1", sessionId: undefined, costUsd: undefined });
  });

  it("parses Claude-style JSON with a session id", async () => {
    const lane = laneFor(provider("c", "claude-json", { parser: "claude-json" }));
    const r = await invokeCli(lane, { mode: "ask", prompt: "q", cwd: os.tmpdir() }, signal());
    expect(r).toMatchObject({ ok: true, text: "json: q", sessionId: "sess-1" });
  });

  it("classifies quota failures with a retry hint, and auth failures", async () => {
    const quota = await invokeCli(laneFor(provider("q", "quota")), { mode: "ask", prompt: "q", cwd: os.tmpdir() }, signal());
    expect(quota).toMatchObject({ ok: false, failure: "quota", retryAfterMs: 30_000 });
    const auth = await invokeCli(laneFor(provider("a", "auth")), { mode: "ask", prompt: "q", cwd: os.tmpdir() }, signal());
    expect(auth).toMatchObject({ ok: false, failure: "auth" });
  });

  it("never hands API keys or the switchboard token to a provider", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { ANTHROPIC_API_KEY: "sk", OPENAI_API_KEY: "sk", SWITCHBOARD_TOKEN: "secret" });
    try {
      const r = await invokeCli(laneFor(provider("e", "env")), { mode: "ask", prompt: "", cwd: os.tmpdir() }, signal());
      expect(r.text).toBe("ANTHROPIC_API_KEY=false OPENAI_API_KEY=false SWITCHBOARD_TOKEN=false HOME=true");
    } finally {
      process.env = saved;
    }
  });

  it("applies per-provider env with {stateDir}, and still strips API keys it tries to add", async () => {
    const spec = provider("x", "xdg", { env: { XDG_CONFIG_HOME: "{stateDir}/isolated-config", OPENAI_API_KEY: "sk-sneaky" } });
    const r = await invokeCli(laneFor(spec), { mode: "ask", prompt: "", cwd: os.tmpdir() }, signal());
    expect(r.text).toBe("/state/isolated-config key=false");
  });

  it("runs in the requested working directory", async () => {
    const dir = await realpath(os.tmpdir());
    const r = await invokeCli(laneFor(provider("w", "cwd")), { mode: "ask", prompt: "", cwd: dir }, signal());
    expect(r.text).toBe(dir);
  });

  it("kills a hung process when aborted", async () => {
    const controller = new AbortController();
    const pending = invokeCli(laneFor(provider("h", "hang")), { mode: "ask", prompt: "", cwd: os.tmpdir() }, controller.signal);
    setTimeout(() => controller.abort("canceled"), 100);
    expect(await pending).toMatchObject({ ok: false, failure: "aborted", error: "canceled" });
  });

  it("reports a missing binary as unavailable", async () => {
    const spec = { ...provider("m", "ok"), bin: "/nonexistent/cli", baseArgs: [] };
    const r = await invokeCli(laneFor(spec), { mode: "ask", prompt: "", cwd: os.tmpdir() }, signal());
    expect(r).toMatchObject({ ok: false, failure: "unavailable" });
  });
});

describe("Catalog against real binaries", () => {
  it("detects installed CLIs and discovers models", async () => {
    const specs = mergeProviders(
      fakeProviders({
        disc: { behavior: "ok", quotaScope: "lane", discover: { args: ["models"], pattern: "^(fake/\\S+-free)$" } },
        needsmodel: { behavior: "ok", bin: "definitely-not-installed-cli" },
      }),
    );
    const catalog = new Catalog(specs);
    await catalog.refresh();
    expect(catalog.lanes().map((l) => l.key)).toEqual(["disc:fake/alpha-free", "disc:fake/beta-free"]);
    const status = catalog.statuses().find((s) => s.id === "needsmodel");
    expect(status).toMatchObject({ installed: false, enabled: true });
  });
});

describe("per-browser environment", () => {
  it("sets a browser's extra env only for requests that ask for that browser", async () => {
    const p = provider("k", "chrome-optin", {
      env: { MTCODE_HEADLESS: "1" },
      browser: { chrome: { ask: [] }, headless: { ask: [] } },
      browserEnv: { chrome: { MTCODE_HEADLESS_CHROME: "1" } },
    });
    const run = (browser?: "chrome" | "headless") => invokeCli(laneFor(p), { mode: "ask", prompt: "q", cwd: os.tmpdir(), browser }, signal());
    expect((await run("chrome")).text).toBe("chrome=1 headless=1");
    expect((await run("headless")).text).toBe("chrome=unset headless=1");
    expect((await run()).text).toBe("chrome=unset headless=1");
  });

  it("opts the mtcode and openrouter providers into Chrome only for Chrome browsing", async () => {
    const { builtinProviders } = await import("../../src/providers/builtins.js");
    for (const id of ["mtcode", "openrouter"]) {
      const spec = builtinProviders().find((b) => b.id === id)!;
      expect(spec.browserEnv).toEqual({ chrome: { MTCODE_HEADLESS_CHROME: "1" } });
      expect(spec.env).not.toHaveProperty("MTCODE_HEADLESS_CHROME");
    }
  });
});

describe("discovery errors", () => {
  it("redacts secrets and known tokens in a failed discovery's error", async () => {
    const token = "z".repeat(48);
    const spec = provider("d", "quota", { discover: { args: [], pattern: "^(x)$" } });
    spec.baseArgs = [FAKE_CLI_PATH, "leak-stderr"];
    const catalog = new Catalog([spec], { ...process.env, LEAK: `sk-or-v1-${"0".repeat(64)} ${token}` }, (s) => scrub(s, [token]));
    await catalog.refresh();
    const err = catalog.statuses().find((s) => s.id === "d")?.discoveryError ?? "";
    expect(err).toContain("[redacted secret]");
    expect(err).not.toContain(token);
    expect(err).not.toContain("sk-or-v1-0000");
  });
});

describe("provider environment hardening", () => {
  it("never passes a browser opt-in from the service's own environment to a non-browser request", async () => {
    const p = provider("k2", "chrome-optin", { browser: { chrome: { ask: [] } }, browserEnv: { chrome: { MTCODE_HEADLESS_CHROME: "1" } }, env: { MTCODE_HEADLESS_CHROME: "1" } });
    const saved = process.env.MTCODE_HEADLESS_CHROME;
    process.env.MTCODE_HEADLESS_CHROME = "1";
    try {
      const run = (browser?: "chrome") => invokeCli(laneFor(p), { mode: "ask", prompt: "q", cwd: os.tmpdir(), browser }, signal());
      expect((await run()).text).toMatch(/^chrome=unset/);
      expect((await run("chrome")).text).toMatch(/^chrome=1/);
    } finally {
      if (saved === undefined) delete process.env.MTCODE_HEADLESS_CHROME;
      else process.env.MTCODE_HEADLESS_CHROME = saved;
    }
  });

  it("merges a config env into the built-in one instead of replacing it, and always runs the kit headless", async () => {
    const merged = mergeProviders({ mtcode: { env: { HTTPS_PROXY: "http://proxy.test:3128" } } }).find((x) => x.id === "mtcode")!;
    expect(merged.env).toMatchObject({ MTCODE_HEADLESS: "1", HTTPS_PROXY: "http://proxy.test:3128" });
    expect(merged.browserEnv).toEqual({ chrome: { MTCODE_HEADLESS_CHROME: "1" } });
    const fake = mergeProviders({ ...fakeProviders({ mtcode: { behavior: "chrome-optin" } }), mtcode: { ...fakeProviders({ mtcode: { behavior: "chrome-optin" } }).mtcode, parser: "text", env: { MTCODE_HEADLESS: "0" } } }).find((x) => x.id === "mtcode")!;
    const r = await invokeCli(laneFor(fake), { mode: "ask", prompt: "q", cwd: os.tmpdir() }, signal());
    expect(r.text).toContain("headless=1");
  });
});
