import type { ProviderSpec } from "../providers/types.js";

// "1.7b", "26b" in "26b-a4b", "9b" in "qwen3.5:9b", "e4b" (effective size): never "a4b", an active-parameter count.
const SIZE = /(?:^|[^a-z0-9.])e?(\d+(?:\.\d+)?)b(?![a-z0-9])/gi;
/** Tags a model's size says nothing about, or the opposite: small models are often the fast ones. */
const SIZE_NEUTRAL = new Set(["fast", "private"]);

/** Total parameters in billions, read from the model id, or undefined when the id does not say. */
export function modelSizeB(model: string): number | undefined {
  const sizes = [...model.matchAll(SIZE)].map((m) => Number(m[1]));
  return sizes.length ? Math.max(...sizes) : undefined;
}

function sizeDelta(b: number | undefined): number {
  if (b === undefined) return 0;
  if (b < 4) return -3;
  if (b < 10) return -1;
  if (b < 40) return 0;
  if (b < 150) return 1;
  return 2;
}

const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

/**
 * Fit scores for one lane: the provider's scores shifted by the model's size, then any
 * modelQuality entries whose glob matches the model, applied in order.
 */
export function laneQuality(provider: ProviderSpec, model?: string): Record<string, number> {
  if (!model) return provider.quality;
  const delta = sizeDelta(modelSizeB(model));
  const out: Record<string, number> = {};
  for (const [tag, score] of Object.entries(provider.quality)) {
    out[tag] = SIZE_NEUTRAL.has(tag) ? score : Math.min(10, Math.max(0, score + delta));
  }
  for (const [pattern, scores] of Object.entries(provider.modelQuality ?? {})) {
    if (glob(pattern).test(model)) Object.assign(out, scores);
  }
  return out;
}
