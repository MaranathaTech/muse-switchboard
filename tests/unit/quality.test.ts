import { describe, expect, it } from "vitest";
import { laneQuality, modelSizeB } from "../../src/router/quality.js";
import type { ProviderSpec } from "../../src/providers/types.js";

const provider = (over: Partial<ProviderSpec> = {}) =>
  ({ id: "p", quality: { code: 6, reasoning: 6, fast: 6, private: 2, default: 6 }, ...over }) as ProviderSpec;

describe("modelSizeB", () => {
  it("reads the total parameter count from a model id, ignoring active-parameter counts", () => {
    expect(modelSizeB("liquid/lfm-3-1.7b:free")).toBe(1.7);
    expect(modelSizeB("google/gemma-4-26b-a4b-it:free")).toBe(26);
    expect(modelSizeB("nvidia/nemotron-3-ultra-550b-a55b:free")).toBe(550);
    expect(modelSizeB("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free")).toBe(30);
    expect(modelSizeB("qwen3.5:9b")).toBe(9);
    expect(modelSizeB("gemma4:e4b")).toBe(4);
    expect(modelSizeB("ministral-3:14b")).toBe(14);
  });

  it("returns undefined when the id gives no size", () => {
    for (const id of ["z-ai/glm-5.3:free", "prime-intellect/intellect-4:free", "opencode/deepseek-v4.1-flash-free", "moonshotai/kimi-k3.1-pro"])
      expect(modelSizeB(id), id).toBeUndefined();
  });
});

describe("laneQuality", () => {
  it("keeps the provider's scores for a model of unknown size, or no model", () => {
    expect(laneQuality(provider(), "z-ai/glm-5.3:free")).toEqual(provider().quality);
    expect(laneQuality(provider())).toEqual(provider().quality);
  });

  it("lowers tiny models and raises very large ones, but never their fast or private scores", () => {
    expect(laneQuality(provider(), "liquid/lfm-3-1.7b:free")).toEqual({ code: 3, reasoning: 3, fast: 6, private: 2, default: 3 });
    expect(laneQuality(provider(), "x/y-9b")).toMatchObject({ code: 5, default: 5 });
    expect(laneQuality(provider(), "x/y-31b")).toMatchObject({ code: 6, default: 6 });
    expect(laneQuality(provider(), "x/y-120b")).toMatchObject({ code: 7, default: 7 });
    expect(laneQuality(provider(), "nvidia/nemotron-3-ultra-550b-a55b:free")).toMatchObject({ code: 8, fast: 6, default: 8 });
    expect(laneQuality(provider({ quality: { default: 9.5 } }), "x/y-550b").default).toBe(10);
  });

  it("applies modelQuality overrides by glob, in order, over the computed scores", () => {
    const p = provider({ modelQuality: { "z-ai/*": { code: 9 }, "*:free": { writing: 4 }, "z-ai/glm-5.3:free": { code: 8.5 } } });
    expect(laneQuality(p, "z-ai/glm-5.3:free")).toMatchObject({ code: 8.5, writing: 4, default: 6 });
    expect(laneQuality(p, "liquid/lfm-3-1.7b:free")).toMatchObject({ code: 3, writing: 4 });
    expect(laneQuality(p, "other/model")).toEqual(p.quality);
  });
});
