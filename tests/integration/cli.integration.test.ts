import { realpath } from "node:fs/promises";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { createCliInvoker } from "../../src/app.js";
import { mergeProviders } from "../../src/config.js";
import { Catalog, laneFor } from "../../src/providers/catalog.js";
import { fakeProviders } from "./helpers.js";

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
