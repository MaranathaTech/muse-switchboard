import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

/** Plain http sends the worker's token unencrypted: only loopback and Tailscale (already encrypted) may use it. */
function plainHttpAllowed(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === "https:") return true;
  if (u.protocol !== "http:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || /^127\./.test(host) || host.endsWith(".ts.net")) return true;
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(host);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

const peerSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "name: lowercase letters, digits and dashes"),
  url: z
    .string()
    .regex(/^https?:\/\/\S+$/, "url: an http(s) URL ending in /mcp")
    .refine(plainHttpAllowed, "url: use https, or plain http only for loopback or tailnet addresses (127.x, localhost, *.ts.net, 100.64.0.0/10)"),
  token: z.string().min(32, "token: at least 32 characters (the worker's SWITCHBOARD_TOKEN)"),
  /** The worker is signed in to different accounts, so its quotas are its own. */
  separateAccounts: z.boolean().optional(),
});
export type PeerConfig = z.infer<typeof peerSchema>;

/** The name and URL checks alone, so `fleet add` can refuse before it reads the token or sends it anywhere. */
export function checkPeerAddress(name: string, url: string): void {
  const parsed = peerSchema.pick({ name: true, url: true }).safeParse({ name, url });
  if (!parsed.success) throw new Error(`Not added: ${z.prettifyError(parsed.error)}`);
}
const fleetSchema = z.array(peerSchema);

export function fleetFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "muse-switchboard", "fleet.json");
}

/** The workers this hub may send work to. A missing file is an empty fleet. */
export async function readFleet(file: string): Promise<PeerConfig[]> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    // Never the message's excerpt of the file: it holds the workers' tokens.
    const at = /position (\d+)/.exec(String(err))?.[1];
    throw new Error(`fleet file ${file} is not valid JSON${at ? ` (position ${at})` : ""}`);
  }
  const parsed = fleetSchema.safeParse(json);
  if (!parsed.success) throw new Error(`Invalid fleet file ${file}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Tokens live here, so the file is written 0600. */
export async function writeFleet(file: string, peers: PeerConfig[]): Promise<void> {
  const parsed = fleetSchema.safeParse(peers);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  await writePrivateJson(file, parsed.data);
}

export async function writePrivateJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, file);
}
