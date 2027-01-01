import { describe, expect, it } from "vitest";
import { classifyFailure, parseRetryAfterMs } from "../../src/providers/signals.js";

const NOW = new Date("2026-12-31T10:00:00");

describe("classifyFailure", () => {
  it.each([
    "Error: 429 Too Many Requests",
    "RESOURCE_EXHAUSTED: Quota exceeded for quota metric",
    "Claude usage limit reached. Your limit will reset at 3pm",
    "You've hit your usage limit",
    "rate_limit_error",
    "Insufficient credits",
  ])("flags %j as quota", (text) => {
    expect(classifyFailure(text)).toBe("quota");
  });

  it.each([
    "Not logged in. Please run /login",
    "401 Unauthorized",
    "Authentication required",
    "Please sign in",
    "Please set an Auth method in your /home/me/.gemini/settings.json or specify one of the following environment variables",
    "No auth type is selected. Please configure an auth type (e.g. via settings or `--auth-type`)",
  ])(
    "flags %j as auth",
    (text) => {
      expect(classifyFailure(text)).toBe("auth");
    },
  );

  it.each([
    "This model is not available in your country",
    "Model not available in your region",
    "The model `x` does not exist or you do not have access to it",
    "model not supported for your plan",
  ])("flags %j as a model this account cannot use", (text) => {
    expect(classifyFailure(text)).toBe("unsupported");
  });

  it("treats anything else as a task failure", () => {
    expect(classifyFailure("TypeError: cannot read properties of undefined")).toBe("error");
    expect(classifyFailure("")).toBe("error");
  });
});

describe("parseRetryAfterMs", () => {
  it("reads relative hints", () => {
    expect(parseRetryAfterMs("retry after 30s", NOW)).toBe(30_000);
    expect(parseRetryAfterMs("Please try again in 5 minutes.", NOW)).toBe(300_000);
    expect(parseRetryAfterMs("resets in 2 hours", NOW)).toBe(7_200_000);
    expect(parseRetryAfterMs("Retry-After: 120", NOW)).toBe(120_000);
  });

  it("reads clock-time resets as the next occurrence", () => {
    expect(parseRetryAfterMs("Your limit will reset at 3pm", NOW)).toBe(5 * 3_600_000);
    expect(parseRetryAfterMs("resets 9:30am (America/New_York)", NOW)).toBe(23.5 * 3_600_000);
    expect(parseRetryAfterMs("limit resets at 14:15", NOW)).toBe(4.25 * 3_600_000);
  });

  it("returns undefined without a hint", () => {
    expect(parseRetryAfterMs("quota exceeded", NOW)).toBeUndefined();
  });
});
