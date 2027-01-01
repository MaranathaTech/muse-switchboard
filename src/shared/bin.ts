import { access, constants } from "node:fs/promises";
import path from "node:path";

/** Find an executable the way a shell would: as a path if it has a slash, otherwise on PATH. */
export async function resolveBin(bin: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const candidates = bin.includes("/") ? [bin] : (env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, bin));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try the next PATH entry
    }
  }
  return undefined;
}
