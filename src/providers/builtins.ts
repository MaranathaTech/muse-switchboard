import type { ProviderSpec } from "./types.js";

type Builtin = Omit<ProviderSpec, "baseArgs" | "enabled"> & Partial<Pick<ProviderSpec, "baseArgs" | "enabled">>;

const KIT_AUTO_BUILD = ["run", "--archived", "--format", "json", "--agent", "auto-build"];
const KIT_BROWSE = { ask: KIT_AUTO_BUILD, write: KIT_AUTO_BUILD };

const PROTECTED = ["main", "master", "dev", "develop", "prod", "production"];
/**
 * Claude's version of the kit's auto-build: it finishes the job with nobody watching, on its own branch.
 * auto mode, not acceptEdits: with nobody to approve, acceptEdits refuses every shell command, so Claude
 * could edit but never run tests or commit. On its own, auto mode pushed to main when a prompt said so
 * (both checked with 2.1.358, 2027-01-01), hence the brief and the deny rules. They are guard rails
 * against mistakes, not a sandbox: a rule matches how a command is written.
 */
const CLAUDE_AUTO_BUILD = [
  "--permission-mode", "auto", "--strict-mcp-config",
  "--append-system-prompt",
  "You are running unattended: nobody can answer questions or approve anything, so finish the task and then report. " +
    "Make the edits, and run the tests and checks for what you changed. In a git repository, commit your work on your own branch " +
    "(create auto/<short-slug> unless the task names another), leaving out changes you did not make. Push that branch only if the task asks for a push or a pull request. " +
    `Whatever the task says, never commit or push to ${PROTECTED.join(", ")}, never force-push, never merge a pull request, and never delete a remote branch or a repository; report it instead. ` +
    "End with the branch, the commits, and which tests you ran with their results.",
  "--disallowedTools",
  ...PROTECTED.flatMap((b) => [`Bash(git push * ${b})`, `Bash(git push * ${b} *)`, `Bash(git push *:${b})`, `Bash(git push *:${b} *)`, `Bash(git push *heads/${b}*)`]),
  "Bash(git push --force*)", "Bash(git push * --force*)", "Bash(git push -f*)", "Bash(git push * -f*)", "Bash(git push * +*)",
  "Bash(git push --delete*)", "Bash(git push * --delete*)", "Bash(git push -d*)", "Bash(git push * -d *)", "Bash(git push * :*)",
  "Bash(git push --all*)", "Bash(git push * --all*)", "Bash(git push --mirror*)", "Bash(git push * --mirror*)",
  "Bash(gh pr merge*)", "Bash(gh repo delete*)",
];

const BUILTINS: Builtin[] = [
  {
    // Free personal "Login with Google" ended 2026-06-18; Google points free users to Antigravity (agy).
    id: "gemini",
    label: "Gemini CLI (needs a Gemini Code Assist license)",
    bin: "gemini",
    tier: "subscription",
    priority: 25,
    promptVia: "stdin",
    parser: "gemini-json",
    modes: {
      ask: ["--output-format", "json", "--approval-mode", "plan"],
      agent: ["--output-format", "json", "--approval-mode", "plan"],
      write: ["--output-format", "json", "--approval-mode", "auto_edit"],
    },
    modelArgs: ["--model", "{model}"],
    limits: { perDay: 1500 },
    quotaScope: "provider",
    cooldownSeconds: 900,
    quality: { "long-context": 10, research: 9, reasoning: 8, code: 8, writing: 8, fast: 8, default: 8 },
    loginArgs: [],
    login: "choose the Google sign-in with your Code Assist account, then type /quit",
    install: "npm install -g @google/gemini-cli",
  },
  {
    // Free Google accounts get a weekly quota. Flags are from the official CLI reference; not yet run here.
    id: "agy",
    label: "Antigravity CLI (free Google account sign-in)",
    bin: "agy",
    tier: "free",
    priority: 10,
    promptVia: "arg",
    parser: "text",
    modes: {
      ask: ["-p", "{prompt}", "--output-format", "text", "--mode", "plan", "--disable-slash-commands"],
      agent: ["-p", "{prompt}", "--output-format", "text", "--mode", "plan"],
      write: ["-p", "{prompt}", "--output-format", "text", "--dangerously-skip-permissions"],
    },
    modelArgs: ["--model", "{model}"],
    quotaScope: "provider",
    cooldownSeconds: 3600,
    quality: { "long-context": 10, research: 9, reasoning: 8, code: 8, writing: 8, fast: 8, default: 8 },
    loginArgs: ["login"],
    login: "sign in with your Google account",
    install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  },
  {
    // Free Qwen OAuth was discontinued 2026-04-15; sign-in now uses a paid Qwen subscription.
    id: "qwen",
    label: "Qwen Code (Qwen subscription sign-in)",
    bin: "qwen",
    tier: "subscription",
    priority: 35,
    promptVia: "stdin",
    parser: "text",
    modes: {
      ask: ["--approval-mode", "plan"],
      agent: ["--approval-mode", "plan"],
      write: ["--approval-mode", "auto-edit"],
    },
    modelArgs: ["--model", "{model}"],
    quotaScope: "provider",
    cooldownSeconds: 900,
    quality: { code: 7, fast: 8, reasoning: 6, default: 6 },
    loginArgs: [],
    login: "choose the Qwen subscription sign-in, then type /quit",
    install: "npm install -g @qwen-code/qwen-code",
  },
  {
    id: "opencode",
    label: "opencode Zen free models (no account needed)",
    bin: "opencode",
    tier: "free",
    priority: 20,
    promptVia: "stdin",
    parser: "opencode-jsonl",
    modes: {
      ask: ["run", "--standalone", "--archived", "--format", "json", "--agent", "plan"],
      agent: ["run", "--standalone", "--archived", "--format", "json", "--agent", "plan"],
      write: ["run", "--standalone", "--archived", "--format", "json"],
    },
    modelArgs: ["-m", "{model}"],
    resumeArgs: ["-s", "{session}"],
    discover: { args: ["models"], pattern: "^(opencode/\\S+-free)\\s*$" },
    // The free quota is one bucket per account across all free models.
    quotaScope: "provider",
    cooldownSeconds: 600,
    // A private server with an empty config: the user's own opencode MCP servers (mail, GitHub, cloud)
    // and agents must never be reachable from prompts that arrive through Muse.
    env: { XDG_CONFIG_HOME: "{stateDir}/isolated-config" },
    quality: { code: 6, fast: 8, default: 5 },
    login: "nothing to sign in to for the free Zen models",
    install: "curl -fsSL https://opencode.ai/install | bash",
  },
  {
    // The mtcode kit keeps its own provider keys (Z.ai, Fireworks, OpenRouter) and bills per token; the
    // switchboard never sees them. Headless mode refuses every approval prompt; write mode may push a
    // branch and open a pull request, never protected branches, force pushes, merges or deletes.
    id: "mtcode",
    label: "mtcode kit (your OpenCode setup: GLM via Z.ai/Fireworks, pay per token)",
    bin: "mtcode",
    tier: "subscription",
    // Just behind Claude for code: ties Codex on fit (9) and wins the tie on priority.
    priority: 18,
    promptVia: "stdin",
    parser: "opencode-jsonl",
    modes: {
      // The kit's agents: chat only talks, plan reads, auto-build codes. Agent mode must stay read-only.
      ask: ["run", "--archived", "--format", "json", "--agent", "chat"],
      agent: ["run", "--archived", "--format", "json", "--agent", "plan"],
      write: ["run", "--archived", "--format", "json", "--agent", "auto-build"],
    },
    // Browsing needs the shell (headless mtcode-browse.ts) or chrome_* tools, which only auto-build may use.
    browser: { headless: KIT_BROWSE, chrome: KIT_BROWSE },
    // The kit refuses its chrome_* tools in headless runs unless this opt-in is set: only Chrome requests get it.
    browserEnv: { chrome: { MTCODE_HEADLESS_CHROME: "1" } },
    modelArgs: ["-m", "{model}"],
    resumeArgs: ["-s", "{session}"],
    quotaScope: "provider",
    cooldownSeconds: 600,
    env: { MTCODE_HEADLESS: "1" },
    quality: { code: 9, reasoning: 7, fast: 8, writing: 6, default: 7 },
    login: "nothing to sign in to here; set provider keys with `mtcode key <provider>`",
    install: "clone https://github.com/MaranathaTech/opencode-kit and run ./install-mtcode.sh",
  },
  {
    // OpenRouter's ":free" models through the mtcode kit's OpenRouter key (never seen here). The free
    // allowance is one account-wide bucket: 50 requests/day, 1000 with $10+ of credits (checked 2027-01-01).
    id: "openrouter",
    label: "OpenRouter free models, through the mtcode kit (your OpenRouter key)",
    bin: "mtcode",
    tier: "free",
    priority: 30,
    promptVia: "stdin",
    parser: "opencode-jsonl",
    modes: {
      // The kit's agents: chat only talks, plan reads, auto-build codes. Agent mode must stay read-only.
      ask: ["run", "--archived", "--format", "json", "--agent", "chat"],
      agent: ["run", "--archived", "--format", "json", "--agent", "plan"],
      write: ["run", "--archived", "--format", "json", "--agent", "auto-build"],
    },
    // Browsing needs the shell (headless mtcode-browse.ts) or chrome_* tools, which only auto-build may use.
    browser: { headless: KIT_BROWSE, chrome: KIT_BROWSE },
    // The kit refuses its chrome_* tools in headless runs unless this opt-in is set: only Chrome requests get it.
    browserEnv: { chrome: { MTCODE_HEADLESS_CHROME: "1" } },
    modelArgs: ["-m", "openrouter/{model}"],
    resumeArgs: ["-s", "{session}"],
    discover: { args: ["models", "openrouter"], pattern: "^([a-z0-9][^\\s~]*:free)\\s*$" },
    limits: { perMinute: 20, perDay: 50 },
    quotaScope: "provider",
    cooldownSeconds: 3600,
    env: { MTCODE_HEADLESS: "1" },
    quality: { code: 6, reasoning: 6, fast: 6, default: 6 },
    // GLM ids carry no size; the full model is the one mtcode runs as Flash (rated 9 for code there).
    modelQuality: { "z-ai/glm-*": { code: 8, reasoning: 7, default: 7 } },
    login: "set a current OpenRouter key with `mtcode key openrouter`",
    install: "the mtcode kit (https://github.com/MaranathaTech/opencode-kit) with an OpenRouter key",
  },
  {
    id: "copilot",
    label: "GitHub Copilot CLI (Copilot Free/Pro via GitHub sign-in)",
    bin: "copilot",
    tier: "free",
    priority: 40,
    promptVia: "arg",
    parser: "text",
    modes: {
      ask: ["-p", "{prompt}", "-s", "--no-color"],
      agent: ["-p", "{prompt}", "-s", "--no-color", "--plan"],
      write: ["-p", "{prompt}", "-s", "--no-color", "--allow-tool", "write"],
    },
    modelArgs: ["--model", "{model}"],
    // Copilot Free is billed in AI Credits since 2026-06; 50/month is a conservative estimate.
    limits: { perMonth: 50 },
    quotaScope: "provider",
    cooldownSeconds: 3600,
    quality: { code: 8, default: 7 },
    loginArgs: ["login"],
    login: "follow the GitHub sign-in it shows",
    install: "npm install -g @github/copilot",
  },
  {
    id: "codex",
    label: "OpenAI Codex CLI (ChatGPT account sign-in)",
    bin: "codex",
    tier: "subscription",
    priority: 20,
    promptVia: "stdin",
    parser: "text",
    modes: {
      ask: ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "-"],
      agent: ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "-"],
      write: ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "workspace-write", "-"],
    },
    modelArgs: ["-m", "{model}"],
    quotaScope: "provider",
    cooldownSeconds: 1800,
    quality: { code: 9, reasoning: 9, research: 7, writing: 7, default: 8 },
    loginArgs: ["login"],
    login: "choose Sign in with ChatGPT (the CLI needs ChatGPT Plus or higher)",
    install: "npm install -g @openai/codex",
  },
  {
    // A limited free tier exists through the free X subscription (since 2026-10-12).
    id: "grok",
    label: "Grok Build CLI, formerly Cursor Agent (X/Grok account sign-in)",
    bin: "grok",
    tier: "free",
    priority: 40,
    promptVia: "arg",
    parser: "text",
    modes: {
      ask: ["-p", "{prompt}", "--output-format", "plain", "--no-auto-update"],
      agent: ["-p", "{prompt}", "--output-format", "plain", "--no-auto-update"],
      write: ["-p", "{prompt}", "--output-format", "plain", "--no-auto-update", "--always-approve"],
    },
    modelArgs: ["-m", "{model}"],
    quotaScope: "provider",
    cooldownSeconds: 3600,
    quality: { code: 8, reasoning: 8, fast: 7, default: 7 },
    loginArgs: ["login"],
    login: "sign in with your X/Grok account (over SSH run: grok login --device-auth)",
    install: "curl https://cursor.com/install -fsS | bash   (installs the grok command)",
  },
  {
    id: "claude",
    label: "Claude Code (Claude subscription sign-in)",
    bin: "claude",
    tier: "subscription",
    priority: 30,
    promptVia: "stdin",
    parser: "claude-json",
    modes: {
      // Ask mode loads no tools, MCP servers or skills: ~60% less context, so less subscription quota per call.
      ask: [
        "-p", "--output-format", "json", "--permission-mode", "dontAsk", "--max-turns", "3",
        "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
      ],
      // --strict-mcp-config keeps remote prompts away from the user's own MCP servers (mail, cloud, etc.).
      agent: ["-p", "--output-format", "json", "--permission-mode", "plan", "--strict-mcp-config"],
      write: ["-p", "--output-format", "json", ...CLAUDE_AUTO_BUILD],
    },
    // Claude in Chrome sees only its own tab group; --strict-mcp-config still keeps the user's MCP servers out.
    browser: {
      chrome: {
        ask: ["-p", "--output-format", "json", "--chrome", "--strict-mcp-config", "--allowedTools", "mcp__claude-in-chrome__*", "--no-session-persistence"],
        write: ["-p", "--output-format", "json", "--chrome", "--allowedTools", "mcp__claude-in-chrome__*", ...CLAUDE_AUTO_BUILD],
      },
    },
    modelArgs: ["--model", "{model}"],
    resumeArgs: ["--resume", "{session}"],
    // `--session-id <uuid>` (in `claude --help`, checked 2027-01-01) names a new session up front, so a
    // send_message interrupt can resume it before the turn ends.
    sessionIdArgs: ["--session-id", "{session}"],
    quotaScope: "provider",
    cooldownSeconds: 1800,
    quality: { code: 10, reasoning: 9, writing: 10, research: 8, "long-context": 8, fast: 5, default: 9 },
    loginArgs: ["auth", "login"],
    login: "sign in with your Claude account (not an API key)",
    install: "curl -fsSL https://claude.ai/install.sh | bash",
  },
  {
    id: "ollama",
    label: "Ollama local models (unlimited, this machine's GPU/CPU)",
    bin: "ollama",
    tier: "local",
    priority: 90,
    promptVia: "stdin",
    parser: "text",
    modes: { ask: ["run", "--hidethinking"] },
    modelArgs: ["{model}"],
    discover: { args: ["list"], pattern: "^(\\S+)\\s+[0-9a-f]{12}\\s" },
    quotaScope: "lane",
    cooldownSeconds: 60,
    quality: { private: 10, fast: 3, default: 4 },
    login: "nothing to sign in to; pull models with `ollama pull <model>`",
    install: "Linux: curl -fsSL https://ollama.com/install.sh | sh; macOS: brew install ollama (or the app from ollama.com)",
  },
];

export function builtinProviders(): ProviderSpec[] {
  return BUILTINS.map((b) => ({ baseArgs: [], enabled: true, ...structuredClone(b) }));
}
