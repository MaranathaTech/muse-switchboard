import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpServer, defaultOrigins, originAllowed } from "../../src/mcp/httpServer.js";
import type { Switchboard } from "../../src/service.js";
import { parseAllowedOrigins } from "../../src/config.js";

const TOKEN = "t0k3n-".repeat(8);
let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function serve(allowedOrigins?: string[]): Promise<string> {
  server = createHttpServer({} as Switchboard, { token: TOKEN, maxPromptChars: 1000, allowedOrigins });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

describe("Origin allow-list (round 21)", () => {
  it("narrows the default to this machine's tailnet when its suffix is known", () => {
    const mine = defaultOrigins("tailaff259.ts.net");
    expect(originAllowed("https://thinkstation.tailaff259.ts.net", mine)).toBe(true);
    expect(originAllowed("https://stranger.tail0000.ts.net", mine)).toBe(false);
    expect(originAllowed("http://localhost:5173", mine)).toBe(true);
    expect(originAllowed(undefined, mine)).toBe(true);
    const unknown = defaultOrigins(undefined);
    expect(originAllowed("https://stranger.tail0000.ts.net", unknown)).toBe(true);
    expect(originAllowed("https://ts.net.evil.com", unknown)).toBe(false);
  });

  it("parses SWITCHBOARD_ALLOWED_ORIGINS as hosts, with *. wildcards", () => {
    expect(parseAllowedOrigins(undefined)).toBeUndefined();
    expect(parseAllowedOrigins(" Muse.Example.com , *.corp.example ,")).toEqual(["muse.example.com", "*.corp.example"]);
    expect(parseAllowedOrigins("https://muse.example.com/path")).toEqual(["muse.example.com"]);
  });

  it("uses the override instead of the defaults, and logs the rejected Origin host", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (lines.push(String(chunk)), true));
    try {
      const base = await serve(["muse.example.com"]);
      expect((await fetch(`${base}/health`, { headers: { origin: "https://muse.example.com" } })).status).toBe(200);
      expect((await fetch(`${base}/health`, { headers: { origin: "http://localhost:3000" } })).status).toBe(403);
      expect((await fetch(`${base}/health`, { headers: { origin: `https://${"x".repeat(300)}.evil.example/p?q=1` } })).status).toBe(403);
      expect((await fetch(`${base}/health`)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      spy.mockRestore();
    }
    const rejected = lines.filter((l) => l.includes('"status":403')).map((l) => JSON.parse(l));
    expect(rejected.map((l) => l.rejectedOrigin)).toEqual(["localhost", expect.stringMatching(/^x{100}$/)]);
    expect(lines.join("")).not.toContain("q=1");
  });
});
