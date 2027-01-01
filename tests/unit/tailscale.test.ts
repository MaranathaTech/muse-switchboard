import { describe, expect, it } from "vitest";
import { MAC_APP_CLI, tailscaleBin } from "../../src/shared/tailscale.js";

const found = (paths: string[]) => async (bin: string) => (paths.includes(bin) ? bin : undefined);

describe("tailscaleBin", () => {
  it("honors TAILSCALE_BIN", async () => {
    expect(await tailscaleBin({ TAILSCALE_BIN: "/opt/ts" }, "darwin", found([]))).toBe("/opt/ts");
  });

  it("uses tailscale from PATH when present", async () => {
    expect(await tailscaleBin({}, "darwin", async (b) => (b === "tailscale" ? "/usr/local/bin/tailscale" : undefined))).toBe(
      "/usr/local/bin/tailscale",
    );
  });

  it("falls back to the CLI inside Tailscale.app on macOS", async () => {
    expect(await tailscaleBin({}, "darwin", found([MAC_APP_CLI]))).toBe(MAC_APP_CLI);
  });

  it("falls back to plain 'tailscale' elsewhere so errors name the command", async () => {
    expect(await tailscaleBin({}, "linux", found([MAC_APP_CLI]))).toBe("tailscale");
    expect(await tailscaleBin({}, "darwin", found([]))).toBe("tailscale");
  });
});
