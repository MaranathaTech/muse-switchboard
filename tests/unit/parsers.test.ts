import { describe, expect, it } from "vitest";
import { parseOutput, stripAnsi } from "../../src/providers/parsers.js";

describe("parseOutput", () => {
  it("reads a Claude Code JSON result", () => {
    const out = parseOutput(
      "claude-json",
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "hi", session_id: "s1", total_cost_usd: 0.01 }),
    );
    expect(out).toEqual({ text: "hi", sessionId: "s1", costUsd: 0.01 });
  });

  it("reports a Claude Code error result", () => {
    const out = parseOutput("claude-json", JSON.stringify({ subtype: "error_max_turns", is_error: true, result: "" }));
    expect(out.error).toMatch(/error_max_turns/);
  });

  it("rejects non-JSON Claude output", () => {
    expect(parseOutput("claude-json", "Claude usage limit reached").error).toMatch(/no JSON/);
  });

  it("reads Gemini JSON and surfaces its error object", () => {
    expect(parseOutput("gemini-json", '{"response":"ok","stats":{}}')).toEqual({ text: "ok" });
    expect(parseOutput("gemini-json", '{"error":{"message":"Quota exceeded"}}').error).toBe("Quota exceeded");
  });

  it("joins opencode text parts and keeps the session id", () => {
    const lines = [
      { type: "step_start", sessionID: "ses_1", part: { type: "step-start" } },
      { type: "text", sessionID: "ses_1", part: { type: "text", text: "Hello " } },
      { type: "tool_use", sessionID: "ses_1", part: { type: "tool" } },
      { type: "text", sessionID: "ses_1", part: { type: "text", text: "world" } },
      { type: "step_finish", sessionID: "ses_1", part: { cost: 0 } },
    ];
    const out = parseOutput("opencode-jsonl", lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
    expect(out).toEqual({ text: "Hello world", sessionId: "ses_1" });
  });

  it("reports an opencode error event", () => {
    const out = parseOutput("opencode-jsonl", JSON.stringify({ type: "error", error: { data: { message: "rate limited" } } }));
    expect(out.error).toBe("rate limited");
  });

  it("treats empty output as an error", () => {
    expect(parseOutput("text", "  \n").error).toMatch(/empty/);
    expect(parseOutput("opencode-jsonl", "").error).toMatch(/empty|no text/);
  });

  it("strips ANSI codes from text output", () => {
    expect(parseOutput("text", "\u001b[32mgreen\u001b[0m\n")).toEqual({ text: "green" });
    expect(stripAnsi("\u001b[0m\u001b[1;31mx")).toBe("x");
  });
});
