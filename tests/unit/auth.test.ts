import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertStrongToken, checkServiceToken } from "../../src/shared/auth.js";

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

describe("tokens from older installs (round 21)", () => {
  it("keeps running with a 1.2.0-valid token that fails the new shape rules, with a warning", () => {
    for (const old of ["correct horse battery staple and more words", "x".repeat(64), "0123456789abcdefghijklmnopqrstuvé"]) {
      const r = checkServiceToken("SWITCHBOARD_TOKEN", old);
      expect(r.token).toBe(old);
      expect(r.warning).toMatch(/weak SWITCHBOARD_TOKEN; run node dist\/cli\.js token and update Muse/);
    }
  });

  it("gives no warning for a strong token and still refuses what 1.2.0 refused", () => {
    const strong = randomBytes(32).toString("hex");
    expect(checkServiceToken("SWITCHBOARD_TOKEN", strong)).toEqual({ token: strong });
    for (const bad of [undefined, "", "a".repeat(31)]) expect(() => checkServiceToken("SWITCHBOARD_TOKEN", bad)).toThrow(/at least 32/);
  });
});
