import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertStrongToken } from "../../src/shared/auth.js";

describe("assertStrongToken", () => {
  it("accepts tokens from the token command", () => {
    for (let i = 0; i < 200; i++) {
      const t = randomBytes(32).toString("hex");
      expect(assertStrongToken("T", t)).toBe(t);
    }
  });

  it("refuses short, repetitive, spaced and non-ASCII tokens, naming the token command", () => {
    for (const weak of [undefined, "", "a".repeat(31), "x".repeat(64), "abcabc".repeat(10), "0123456789abcdef 0123456789abcdef", "0123456789abcdefghijklmnopqrstuvé", "0123456789abcdefghijklmnopqrstuv\t"]) {
      expect(() => assertStrongToken("SWITCHBOARD_TOKEN", weak)).toThrow(/SWITCHBOARD_TOKEN.*node dist\/cli\.js token/s);
    }
  });
});
