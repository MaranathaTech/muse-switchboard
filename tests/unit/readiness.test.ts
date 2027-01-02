import { describe, expect, it } from "vitest";
import { formatReadiness, readiness, wantsSignIn, type ProbeOutcome } from "../../src/providers/readiness.js";
import type { ProviderStatus } from "../../src/providers/catalog.js";

const status = (id: string, over: Partial<ProviderStatus> = {}): ProviderStatus => ({
  id,
  label: id.toUpperCase(),
  tier: "subscription",
  enabled: true,
  installed: true,
  modes: ["ask"],
  models: [],
  login: `sign in to ${id}`,
  install: `install ${id}`,
  ...over,
});

const specs: Record<string, { bin: string; loginArgs?: string[] }> = {
  claude: { bin: "claude", loginArgs: ["auth", "login"] },
  gemini: { bin: "gemini", loginArgs: [] },
  ollama: { bin: "ollama" },
  mtcode: { bin: "mtcode" },
};
const spec = (id: string) => specs[id];

describe("wantsSignIn", () => {
  const failed = (failure: string): ProbeOutcome => ({ id: "gemini", ok: false, failure, error: "boom" });

  it("offers sign-in to any signed-out tool that has a sign-in command", () => {
    expect(wantsSignIn(failed("auth"), spec("gemini"), false)).toBe(true);
    expect(wantsSignIn(failed("auth"), spec("mtcode"), false)).toBe(false);
  });

  it("offers a tool installed this run its sign-in on any failure it could fix", () => {
    expect(wantsSignIn(failed("error"), spec("gemini"), true)).toBe(true);
    expect(wantsSignIn(failed("timeout"), spec("gemini"), true)).toBe(true);
    expect(wantsSignIn(failed("error"), spec("gemini"), false)).toBe(false);
  });

  it("never offers sign-in for a passing tool, a missing binary or a quota limit", () => {
    expect(wantsSignIn({ id: "gemini", ok: true }, spec("gemini"), true)).toBe(false);
    expect(wantsSignIn(failed("unavailable"), spec("gemini"), true)).toBe(false);
    expect(wantsSignIn(failed("quota"), spec("gemini"), true)).toBe(false);
  });
});

describe("readiness", () => {
  it("lists installed tools as ready or needing the user, with the command that fixes each", () => {
    const rows = readiness(
      [status("claude"), status("gemini"), status("mtcode"), status("codex", { installed: false }), status("qwen", { enabled: false })],
      [
        { id: "claude", ok: true },
        { id: "gemini", ok: false, failure: "auth", error: "Please sign in\nmore lines" },
        { id: "mtcode", ok: false, failure: "error", error: "no provider key" },
      ],
      spec,
    );
    expect(rows).toEqual([
      { id: "claude", ready: true },
      { id: "gemini", ready: false, reason: "auth: Please sign in", fix: "gemini   (sign in to gemini)" },
      { id: "mtcode", ready: false, reason: "error: no provider key", fix: "sign in to mtcode" },
    ]);
  });

  it("reports an installed tool with nothing to test, like Ollama without models", () => {
    const rows = readiness([status("ollama", { login: "pull models with `ollama pull <model>`" })], [], spec);
    expect(rows).toEqual([{ id: "ollama", ready: false, reason: "no models yet", fix: "pull models with `ollama pull <model>`" }]);
  });

  it("says why model discovery failed when it did", () => {
    const rows = readiness([status("ollama", { discoveryError: "could not connect to ollama app" })], [], spec);
    expect(rows[0]).toMatchObject({ ready: false, reason: "no models found: could not connect to ollama app" });
  });

  it("formats a table with ready tools first and the fix under each problem", () => {
    const lines = formatReadiness([
      { id: "gemini", ready: false, reason: "auth: signed out", fix: "gemini" },
      { id: "claude", ready: true },
    ]);
    expect(lines).toEqual(["Ready:      claude", "Needs you:", "  gemini     auth: signed out", "             fix: gemini"]);
  });

  it("says so when nothing is installed", () => {
    expect(formatReadiness([])).toEqual(["No AI tools are installed yet."]);
  });
});
