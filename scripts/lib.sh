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

# Reads one KEY=value from the env file without sourcing it. The last line wins and surrounding quotes
# are stripped, as systemd and `node --env-file` do.
env_value() {
  [[ -f "$ENV_FILE" ]] || return 0
  local v
  v="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1)"
  case "$v" in
    \"*\") v="${v#\"}"; v="${v%\"}" ;;
    \'*\') v="${v#\'}"; v="${v%\'}" ;;
  esac
  printf '%s\n' "$v"
}

# Sets KEY=value in the env file: the first line for KEY is replaced in place and any later duplicates are
# removed (readers take the last line, so a leftover duplicate would win). Values with line breaks are
# refused. Uses node.
set_env_value() {
  node -e '
    const fs = require("fs");
    const [file, key, value] = process.argv.slice(1);
    if (/[\r\n]/.test(value)) { console.error("set_env_value: " + key + " must not contain a line break"); process.exit(1); }
    const lines = (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").split("\n").filter((l, i, all) => !(l === "" && i === all.length - 1));
    let done = false;
    const kept = [];
    for (const l of lines) {
      if (!l.startsWith(key + "=")) kept.push(l);
      else if (!done) { kept.push(key + "=" + value); done = true; }
    }
    if (!done) kept.push(key + "=" + value);
    fs.writeFileSync(file, kept.join("\n") + "\n", { mode: 0o600 });
  ' "$ENV_FILE" "$1" "$2"
}

# current_publish_mode <tailscale bin>: "funnel" if Tailscale currently publishes this machine on the
# internet, otherwise "tailnet".
current_publish_mode() {
  "$1" serve status --json 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let on = false;
      try { on = Object.values(JSON.parse(s).AllowFunnel || {}).some(Boolean); } catch {}
      console.log(on ? "funnel" : "tailnet");
    });
  '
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

# tool_wanted <id>: false when NO_AI_TOOLS=1 or <id> is in SKIP_TOOLS (comma-separated).
tool_wanted() {
  [[ "${NO_AI_TOOLS:-0}" == 1 ]] && return 1
  local list
  list=",$(printf '%s' "${SKIP_TOOLS:-}" | tr -d ' '),"
  case "$list" in *",$1,"*) return 1 ;; esac
  return 0
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# install_node22: the official Node 22 build, checksum-verified, into ~/.local/share/muse-switchboard/node,
# linked into ~/.local/bin. npm's global installs then go to ~/.local too, so no sudo is needed.
install_node22() {
  local dist="${SB_NODE_DIST:-https://nodejs.org/dist/latest-v22.x}" os arch work name want dir b
  case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) echo "Node: unsupported OS $(uname -s)" >&2; return 1 ;; esac
  case "$(uname -m)" in x86_64 | amd64) arch=x64 ;; arm64 | aarch64) arch=arm64 ;; *) echo "Node: unsupported CPU $(uname -m)" >&2; return 1 ;; esac
  work="$(mktemp -d)"
  if ! curl -fsSL "$dist/SHASUMS256.txt" -o "$work/SHASUMS256.txt"; then
    rm -rf "$work"; echo "Node: could not reach $dist" >&2; return 1
  fi
  name="$(awk -v re="^node-v22\\\\.[0-9.]+-$os-$arch\\\\.tar\\\\.gz\$" '$2 ~ re { print $2; exit }' "$work/SHASUMS256.txt")"
  want="$(awk -v n="$name" '$2 == n { print $1; exit }' "$work/SHASUMS256.txt")"
  if [[ -z "$name" || -z "$want" ]]; then
    rm -rf "$work"; echo "Node: no Node 22 build for $os-$arch at $dist" >&2; return 1
  fi
  if ! curl -fsSL "$dist/$name" -o "$work/$name"; then
    rm -rf "$work"; echo "Node: download of $name failed" >&2; return 1
  fi
  if [[ "$(sha256_of "$work/$name")" != "$want" ]]; then
    rm -rf "$work"; echo "Node: $name failed its checksum; not installed" >&2; return 1
  fi
  mkdir -p "$HOME/.local/share/muse-switchboard/node" "$HOME/.local/bin"
  tar -xzf "$work/$name" -C "$HOME/.local/share/muse-switchboard/node"
  dir="$HOME/.local/share/muse-switchboard/node/${name%.tar.gz}"
  for b in node npm npx corepack; do
    if [[ -e "$dir/bin/$b" ]]; then ln -sf "$dir/bin/$b" "$HOME/.local/bin/$b"; fi
  done
  "$dir/bin/npm" config set prefix "$HOME/.local" >/dev/null
  rm -rf "$work"
  echo "Installed Node $("$dir/bin/node" --version) in $dir"
}

# install_pkg <package...>: the system package manager (brew, apt-get, dnf, pacman, zypper), with sudo on Linux.
install_pkg() {
  local sudo=""
  [[ "$(id -u)" == 0 ]] || sudo="sudo"
  if command -v brew >/dev/null 2>&1; then brew install "$@"
  elif command -v apt-get >/dev/null 2>&1; then $sudo apt-get install -y "$@"
  elif command -v dnf >/dev/null 2>&1; then $sudo dnf install -y "$@"
  elif command -v pacman >/dev/null 2>&1; then $sudo pacman -S --noconfirm "$@"
  elif command -v zypper >/dev/null 2>&1; then $sudo zypper install -y "$@"
  else
    echo "No package manager found to install: $*" >&2
    return 1
  fi
}
