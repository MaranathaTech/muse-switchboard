import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

const peerSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "name: lowercase letters, digits and dashes"),
  url: z.string().regex(/^https?:\/\/\S+$/, "url: an http(s) URL ending in /mcp"),
  token: z.string().min(32, "token: at least 32 characters (the worker's SWITCHBOARD_TOKEN)"),
  /** The worker is signed in to different accounts, so its quotas are its own. */
  separateAccounts: z.boolean().optional(),
});
export type PeerConfig = z.infer<typeof peerSchema>;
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
  const parsed = fleetSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`Invalid fleet file ${file}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Tokens live here, so the file is written 0600. */
export async function writeFleet(file: string, peers: PeerConfig[]): Promise<void> {
  const parsed = fleetSchema.safeParse(peers);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(parsed.data, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, file);
}
