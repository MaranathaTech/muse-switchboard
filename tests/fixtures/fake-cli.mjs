// Stands in for a provider CLI. argv[2] picks the behavior; the prompt arrives on stdin.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [behavior, ...rest] = process.argv.slice(2);

if (rest.includes("models")) {
  process.stdout.write("fake/alpha-free\nfake/beta-free\nother/paid\n");
  process.exit(0);
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  switch (behavior) {
    case "ok":
      process.stdout.write(`\u001b[1manswer from ${process.env.FAKE_NAME ?? "fake"}: ${input.trim()} args=${rest.join(" ")}\u001b[0m\n`);
      return;
    case "claude-json":
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: `json: ${input.trim()}`, session_id: "sess-1", total_cost_usd: 0 }));
      return;
    case "edit-then-quota":
      // Edits the tree (in write mode only), then fails as a rate-limited CLI would.
      if (rest.includes("--write")) writeFileSync("agent-edit.txt", "half done\n");
      process.stderr.write("Error: 429 Too Many Requests. Please retry after 30s\n");
      process.exit(1);
      return;
    case "quota":
      process.stderr.write("Error: 429 Too Many Requests. Please retry after 30s\n");
      process.exit(1);
      return;
    case "auth":
      process.stderr.write("Not logged in. Please run /login\n");
      process.exit(1);
      return;
    case "env":
      process.stdout.write(
        ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "SWITCHBOARD_TOKEN", "HOME"].map((k) => `${k}=${k in process.env}`).join(" "),
      );
      return;
    case "xdg":
      process.stdout.write(`${process.env.XDG_CONFIG_HOME} key=${"OPENAI_API_KEY" in process.env}`);
      return;
    case "leak-stderr":
      process.stderr.write(`discovery failed: ${process.env.LEAK ?? ""}\n`);
      process.exit(1);
      return;
    case "chrome-optin":
      process.stdout.write(`chrome=${process.env.MTCODE_HEADLESS_CHROME ?? "unset"} headless=${process.env.MTCODE_HEADLESS ?? "unset"}`);
      return;
    case "cwd":
      process.stdout.write(process.cwd());
      return;
    case "grandchild": {
      // Starts a helper that inherits stdout (so the pipe stays open), then exits.
      const h = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "inherit" });
      if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(h.pid));
      h.unref();
      process.stdout.write("done\n");
      process.exit(0);
      return;
    }
    case "orphan": {
      // Starts a helper with its own stdio, then hangs until killed.
      const h = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });
      if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(h.pid));
      h.unref();
      setTimeout(() => {}, 600_000);
      return;
    }
    case "slow":
      setTimeout(() => process.stdout.write(`slow answer: ${input.trim()}`), 400);
      return;
    case "hang":
      setTimeout(() => {}, 60_000);
      return;
    default:
      process.stderr.write(`unknown behavior ${behavior}\n`);
      process.exit(3);
  }
});
