import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveBin } from "./bin.js";

const execFileAsync = promisify(execFile);

/** The Mac App Store and standalone Tailscale apps ship their CLI inside the bundle, not on PATH. */
export const MAC_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

export async function tailscaleBin(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  resolve: (bin: string) => Promise<string | undefined> = (bin) => resolveBin(bin, env),
): Promise<string> {
  if (env.TAILSCALE_BIN) return env.TAILSCALE_BIN;
  const onPath = await resolve("tailscale");
  if (onPath) return onPath;
  if (platform === "darwin" && (await resolve(MAC_APP_CLI))) return MAC_APP_CLI;
  return "tailscale";
}

export async function tailscaleCli(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(await tailscaleBin(), args, { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}
