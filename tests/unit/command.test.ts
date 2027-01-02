import { describe, expect, it } from "vitest";
import { buildCommand, childEnv, interpretProcess, resumable } from "../../src/providers/command.js";
import { builtinProviders } from "../../src/providers/builtins.js";
import type { ProviderSpec } from "../../src/providers/types.js";

function spec(id: string): ProviderSpec {
  const found = builtinProviders().find((p) => p.id === id);
  if (!found) throw new Error(id);
  return found;
}

describe("buildCommand", () => {
  it("sends the prompt over stdin and appends model and resume args", () => {
    const cmd = buildCommand({ spec: spec("claude"), mode: "write", prompt: "fix it", model: "opus", sessionId: "abc" });
    expect(cmd.bin).toBe("claude");
    expect(cmd.stdin).toBe("fix it");
    expect(cmd.args.slice(0, 6)).toEqual(["-p", "--output-format", "json", "--permission-mode", "auto", "--strict-mcp-config"]);
    expect(cmd.args.slice(-4)).toEqual(["--model", "opus", "--resume", "abc"]);
  });

  it("lets Claude finish coding runs unattended, but never push to a protected branch, force-push or merge", () => {
    const chrome = spec("claude").browser!.chrome!.write!;
    for (const args of [buildCommand({ spec: spec("claude"), mode: "write", prompt: "p" }).args, chrome]) {
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("auto");
      expect(args[args.indexOf("--append-system-prompt") + 1]).toMatch(/never commit or push to main, master, dev, develop, prod, production/);
      const denied = args.slice(args.indexOf("--disallowedTools") + 1);
      expect(denied).toEqual(expect.arrayContaining(["Bash(git push * main)", "Bash(git push *:main)", "Bash(git push * production)", "Bash(git push --force*)", "Bash(git push * --force*)", "Bash(gh pr merge*)"]));
    }
  });

  it("uses Claude's plan mode only for read-only delegates", () => {
    const mode = (m: "ask" | "agent" | "write") => { const { args } = buildCommand({ spec: spec("claude"), mode: m, prompt: "p" }); return args[args.indexOf("--permission-mode") + 1]; };
    expect([mode("ask"), mode("agent"), mode("write")]).toEqual(["dontAsk", "plan", "auto"]);
  });

  it("starts a new session with an id the switchboard picked, only where sessions persist", () => {
    const id = "0b9d6c1e-3f7a-4b8e-9c2d-5e6f7a8b9c0d";
    const write = buildCommand({ spec: spec("claude"), mode: "write", prompt: "p", newSessionId: id });
    expect(write.args.slice(-2)).toEqual(["--session-id", id]);
    // A resume keeps its own session; ask mode keeps none.
    expect(buildCommand({ spec: spec("claude"), mode: "write", prompt: "p", sessionId: "abc", newSessionId: id }).args).not.toContain("--session-id");
    expect(buildCommand({ spec: spec("claude"), mode: "ask", prompt: "p", newSessionId: id }).args).not.toContain("--session-id");
    expect(buildCommand({ spec: spec("opencode"), mode: "write", prompt: "p", newSessionId: id }).args).not.toContain("--session-id");
    expect(() => buildCommand({ spec: spec("claude"), mode: "write", prompt: "p", newSessionId: "-x" })).toThrow(/session id/);
  });

  it("knows which providers and modes can take a follow-up in the same session", () => {
    expect(resumable(spec("claude"), "write")).toBe(true);
    expect(resumable(spec("claude"), "ask")).toBe(false);
    expect(resumable(spec("claude"), "ask", "chrome")).toBe(false);
    expect(resumable(spec("claude"), "write", "chrome")).toBe(true);
    for (const id of ["opencode", "mtcode", "openrouter"]) expect(resumable(spec(id), "ask"), id).toBe(true);
    for (const id of ["ollama", "copilot", "codex"]) expect(resumable(spec(id), "write"), id).toBe(false);
  });

  it("puts the prompt in argv for arg-style providers without splitting it", () => {
    const cmd = buildCommand({ spec: spec("copilot"), mode: "ask", prompt: "--evil {model} flag" });
    expect(cmd.stdin).toBeUndefined();
    // A leading space keeps a prompt that starts with "-" from being read as an option.
    expect(cmd.args).toEqual(["-p", " --evil {model} flag", "-s", "--no-color"]);
  });

  it("omits model args when no model is chosen and prepends baseArgs", () => {
    const s = { ...spec("gemini"), baseArgs: ["/fake.mjs", "ok"] };
    expect(buildCommand({ spec: s, mode: "ask", prompt: "q" }).args).toEqual([
      "/fake.mjs", "ok", "--output-format", "json", "--approval-mode", "plan",
    ]);
  });

  it("puts ollama's model right after run", () => {
    const cmd = buildCommand({ spec: spec("ollama"), mode: "ask", prompt: "q", model: "qwen3:8b" });
    expect(cmd.args).toEqual(["run", "--hidethinking", "qwen3:8b"]);
  });

  it("refuses an unsupported mode", () => {
    expect(() => buildCommand({ spec: spec("ollama"), mode: "write", prompt: "q" })).toThrow(/does not support write/);
  });

  it("refuses resume for providers without resume support", () => {
    expect(() => buildCommand({ spec: spec("gemini"), mode: "ask", prompt: "q", sessionId: "x" })).toThrow(/resume/);
  });
});

describe("childEnv", () => {
  it("removes API keys and switchboard secrets but keeps everything else", () => {
    const env = childEnv({
      PATH: "/bin",
      HOME: "/home/me",
      ANTHROPIC_API_KEY: "sk-ant",
      OPENAI_API_KEY: "sk",
      GEMINI_API_KEY: "g",
      GOOGLE_API_KEY: "g",
      OPENROUTER_API_KEY: "o",
      ANTHROPIC_AUTH_TOKEN: "t",
      SWITCHBOARD_TOKEN: "secret",
      CLAUDE_CODE_OAUTH_TOKEN: "subscription-token",
    });
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/me",
      CLAUDE_CODE_OAUTH_TOKEN: "subscription-token",
      NO_COLOR: "1",
    });
  });
});

describe("mtcode provider", () => {
  it("always runs the kit headless: chat for questions, plan for read-only work, auto-build for coding", () => {
    const s = spec("mtcode");
    expect(s.env).toEqual({ MTCODE_HEADLESS: "1" });
    expect(buildCommand({ spec: s, mode: "ask", prompt: "q" }).args).toEqual(["run", "--archived", "--format", "json", "--agent", "chat"]);
    expect(buildCommand({ spec: s, mode: "agent", prompt: "q" }).args).toEqual(["run", "--archived", "--format", "json", "--agent", "plan"]);
    expect(buildCommand({ spec: s, mode: "write", prompt: "q", model: "zai/glm-5.3-flash", sessionId: "ses_1" }).args).toEqual([
      "run", "--archived", "--format", "json", "--agent", "auto-build", "-m", "zai/glm-5.3-flash", "-s", "ses_1",
    ]);
    expect(buildCommand({ spec: s, mode: "ask", prompt: "q" }).stdin).toBe("q");
  });
});

describe("openrouter free provider", () => {
  it("runs OpenRouter's free models through the mtcode kit, headless", () => {
    const s = spec("openrouter");
    expect(s).toMatchObject({ bin: "mtcode", tier: "free", quotaScope: "provider", env: { MTCODE_HEADLESS: "1" } });
    expect(buildCommand({ spec: s, mode: "ask", prompt: "q", model: "z-ai/glm-5.3:free" }).args).toEqual([
      "run", "--archived", "--format", "json", "--agent", "chat", "-m", "openrouter/z-ai/glm-5.3:free",
    ]);
    expect(buildCommand({ spec: s, mode: "write", prompt: "q" }).args).toContain("auto-build");
  });

  it("discovers only the free models, skipping the ~ aliases and paid ones", () => {
    const pattern = new RegExp(spec("openrouter").discover!.pattern);
    const lines = ["~z-ai/glm-latest:free", "z-ai/glm-5.3:free", "nvidia/nemotron-3-ultra-550b-a55b:free", "moonshotai/kimi-k3.1-pro", "~anthropic/claude-opus-latest", "  ok    OpenRouter: key works"];
    expect(lines.map((l) => pattern.exec(l)?.[1]).filter(Boolean)).toEqual(["z-ai/glm-5.3:free", "nvidia/nemotron-3-ultra-550b-a55b:free"]);
  });
});

describe("browser access", () => {
  it("runs mtcode's auto-build for headless or Chrome browsing, in ask and write", () => {
    const s = spec("mtcode");
    for (const browser of ["headless", "chrome"] as const) {
      for (const mode of ["ask", "write"] as const) {
        expect(buildCommand({ spec: s, mode, prompt: "q", browser }).args, `${browser} ${mode}`).toEqual(["run", "--archived", "--format", "json", "--agent", "auto-build"]);
      }
    }
    expect(spec("openrouter").browser?.headless?.ask).toContain("auto-build");
  });

  it("turns on Claude in Chrome, limited to its tools, and never loads the user's other MCP servers", () => {
    const ask = buildCommand({ spec: spec("claude"), mode: "ask", prompt: "q", browser: "chrome" }).args;
    expect(ask).toEqual(expect.arrayContaining(["--chrome", "--strict-mcp-config", "--allowedTools", "mcp__claude-in-chrome__*"]));
    expect(ask).not.toContain("--tools");
    expect(spec("claude").browser?.headless).toBeUndefined();
  });

  it("refuses a browser the provider does not offer for that mode", () => {
    expect(() => buildCommand({ spec: spec("claude"), mode: "ask", prompt: "q", browser: "headless" })).toThrow(/headless browser/);
    expect(() => buildCommand({ spec: spec("codex"), mode: "ask", prompt: "q", browser: "chrome" })).toThrow(/chrome browser/);
  });
});

describe("values that look like flags", () => {
  it("refuses a model or session id starting with -, so it can never become a CLI option", () => {
    expect(() => buildCommand({ spec: spec("opencode"), mode: "agent", prompt: "q", model: "--auto" })).toThrow(/model/);
    expect(() => buildCommand({ spec: spec("opencode"), mode: "agent", prompt: "q", sessionId: "--auto" })).toThrow(/session/);
  });
});

describe("prompts that cannot be passed as arguments", () => {
  it("refuses NUL bytes and measures the argument limit in bytes", () => {
    expect(() => buildCommand({ spec: spec("copilot"), mode: "ask", prompt: "line1\u0000" })).toThrow(/NUL/);
    expect(() => buildCommand({ spec: spec("copilot"), mode: "ask", prompt: "€".repeat(50_000) })).toThrow(/bytes/);
    expect(() => buildCommand({ spec: spec("claude"), mode: "ask", prompt: "line1\u0000" })).toThrow(/NUL/);
  });

  it("keeps a prompt that starts with - from being read as an option", () => {
    const args = buildCommand({ spec: spec("copilot"), mode: "ask", prompt: "- list the files" }).args;
    expect(args[args.indexOf("-p") + 1]).toBe(" - list the files");
  });
});

describe("failure classification in agent and write modes", () => {
  const proc = (stdout: string, stderr = "") => ({ exitCode: 1, stdout, stderr, aborted: undefined, spawnError: undefined }) as never;
  it("ignores the agent's own prose about its work", () => {
    const out = "Added a rate limit middleware and a 429 handler; tests failed";
    expect(interpretProcess(spec("codex"), proc(out), "write").failure).toBe("error");
    expect(interpretProcess(spec("codex"), proc(out), "agent").failure).toBe("error");
    expect(interpretProcess(spec("codex"), proc(out), "ask").failure).toBe("quota");
  });
  it("still reads quota and sign-in problems from stderr", () => {
    expect(interpretProcess(spec("codex"), proc("working…", "Error: usage limit reached, try again in 5 minutes"), "write").failure).toBe("quota");
    expect(interpretProcess(spec("codex"), proc("", "Not logged in. Please run /login"), "write").failure).toBe("auth");
  });
});
