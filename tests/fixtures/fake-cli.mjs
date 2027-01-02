// Stands in for a provider CLI. argv[2] picks the behavior; the prompt arrives on stdin.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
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
    case "conv":
    case "conv-jsonl": {
      // A CLI with sessions: --resume/-s continues one, --session-id starts one with that id. The input
      // picks the pace: [slow] answers after 1.5 s, [hang] waits until killed, [fail] exits 1.
      const flag = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
      const resumed = flag("--resume") ?? flag("-s");
      const session = resumed ?? flag("--session-id") ?? `sess-${process.pid}`;
      if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ args: rest, input })}\n`);
      const jsonl = behavior === "conv-jsonl";
      if (jsonl) process.stdout.write(`${JSON.stringify({ type: "step_start", sessionID: session })}\n`);
      const answer = () => {
        if (input.includes("[fail]")) {
          process.stderr.write("the agent crashed\n");
          process.exit(1);
        }
        const result = `turn: ${input.trim()} session=${session} resumed=${resumed ?? "no"}`;
        process.stdout.write(
          jsonl
            ? `${JSON.stringify({ type: "text", sessionID: session, part: { text: result } })}\n`
            : JSON.stringify({ type: "result", subtype: "success", is_error: false, result, session_id: session, total_cost_usd: 0 }),
        );
      };
      if (input.includes("[hang]")) setTimeout(answer, 30_000);
      else setTimeout(answer, input.includes("[slow]") ? 1500 : 0);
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
