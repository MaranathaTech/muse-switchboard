import { fileURLToPath } from "node:url";
import { builtinProviders } from "../../src/providers/builtins.js";

export const FAKE_CLI = fileURLToPath(new URL("../fixtures/fake-cli.mjs", import.meta.url));
export const TOKEN = "test-token-0123456789-abcdefghijklmnop";

/** Provider overrides that disable every built-in and add fake CLIs with the given behaviors. */
export function fakeProviders(fakes: Record<string, Record<string, unknown> & { behavior: string }>) {
  const overrides: Record<string, Record<string, unknown>> = {};
  for (const b of builtinProviders()) overrides[b.id] = { enabled: false };
  for (const [id, { behavior, ...rest }] of Object.entries(fakes)) {
    overrides[id] = {
      label: `fake ${id}`,
      bin: process.execPath,
      baseArgs: [FAKE_CLI, behavior],
      tier: "free",
      modes: { ask: [], agent: ["--agent"], write: ["--write"] },
      ...rest,
    };
  }
  return overrides;
}
