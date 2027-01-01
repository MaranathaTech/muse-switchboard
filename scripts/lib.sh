# Shared helpers for the install and publish scripts. Must stay compatible with macOS's bash 3.2:
# no associative arrays, no mapfile, no ${var,,}, and never expand an empty array under `set -u`.

SWITCHBOARD_LABEL="com.maranathatech.muse-switchboard"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/muse-switchboard"
ENV_FILE="$CONF_DIR/env"

os_name() {
  case "$(uname -s)" in
    Linux) echo linux ;;
    Darwin) echo macos ;;
    *) echo unsupported ;;
  esac
}

# Prints the Tailscale CLI path. The macOS apps keep it inside the app bundle rather than on PATH.
tailscale_bin() {
  local app_cli="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
  if [[ -n "${TAILSCALE_BIN:-}" ]]; then
    echo "$TAILSCALE_BIN"
  elif command -v tailscale >/dev/null 2>&1; then
    command -v tailscale
  elif [[ -x "$app_cli" ]]; then
    echo "$app_cli"
  else
    echo "Tailscale CLI not found. Install Tailscale, or set TAILSCALE_BIN." >&2
    return 1
  fi
}

# Reads one KEY=value from the env file without sourcing it.
env_value() {
  [[ -f "$ENV_FILE" ]] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}

# Sets KEY=value in the env file, replacing an existing line. Uses node (always present) for portability.
set_env_value() {
  node -e '
    const fs = require("fs");
    const [file, key, value] = process.argv.slice(1);
    let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const line = new RegExp("^" + key + "=.*$", "m");
    if (line.test(text)) text = text.replace(line, () => key + "=" + value);
    else text += (text && !text.endsWith("\n") ? "\n" : "") + key + "=" + value + "\n";
    fs.writeFileSync(file, text, { mode: 0o600 });
  ' "$ENV_FILE" "$1" "$2"
}

# Vendor-installed CLIs, one per line: bin|label|install command. Empty command = not installable here.
vendor_tools() {
  local ollama="curl -fsSL https://ollama.com/install.sh | sh"
  if [[ "$(os_name)" == macos ]]; then
    if command -v brew >/dev/null 2>&1; then ollama="brew install ollama"; else ollama=""; fi
  fi
  cat <<TOOLS
claude|Claude Code (Claude subscription)|curl -fsSL https://claude.ai/install.sh | bash
opencode|opencode (free Zen models, no account)|curl -fsSL https://opencode.ai/install | bash
agy|Antigravity CLI (free Google account)|curl -fsSL https://antigravity.google/cli/install.sh | bash
grok|Grok Build, formerly Cursor (free X account tier)|curl https://cursor.com/install -fsS | bash
ollama|Ollama (local models)|$ollama
TOOLS
}
