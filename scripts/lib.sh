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

# Env values are written double-quoted, so `node --env-file` (launchd) keeps a "#" in a path, as systemd
# does. Neither reader unescapes \" or \\ the same way, so '"', '\' and control characters are refused.
# Node does the check and the writing; readers (env_value, systemd, node) strip the quotes.
ENV_VALUE_CHECK='
  const bad = (key, value) => /[\u0000-\u001f\u007f"\\]/.test(value)
    ? key + " must not contain a line break, a control character, a double quote or a backslash" : "";
'

# Sets KEY=value in the env file: the first line for KEY is replaced in place and any later duplicates are
# removed (readers take the last line, so a leftover duplicate would win).
set_env_value() {
  node -e "$ENV_VALUE_CHECK"'
    const fs = require("fs");
    const [file, key, value] = process.argv.slice(1);
    const why = bad(key, value);
    if (why) { console.error("set_env_value: " + why); process.exit(1); }
    const line = key + "=\"" + value + "\"";
    const lines = (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").split("\n").filter((l, i, all) => !(l === "" && i === all.length - 1));
    let done = false;
    const kept = [];
    for (const l of lines) {
      if (!l.startsWith(key + "=")) kept.push(l);
      else if (!done) { kept.push(line); done = true; }
    }
    if (!done) kept.push(line);
    fs.writeFileSync(file, kept.join("\n") + "\n", { mode: 0o600 });
  ' "$ENV_FILE" "$1" "$2"
}

# write_new_env_file <token>: the first env file, 0600, from the installer's settings (ALLOWED_ROOTS and
# the SWITCHBOARD_* opt-ins in the environment, PATH from this shell). Nothing is written if a value is unsafe.
write_new_env_file() {
  (
    umask 077
    node -e "$ENV_VALUE_CHECK"'
      const fs = require("fs");
      const [file, token, roots, write, memories, browser, autoUpdate, path] = process.argv.slice(1);
      const values = [
        ["SWITCHBOARD_TOKEN", token], ["SWITCHBOARD_HOST", "127.0.0.1"], ["SWITCHBOARD_PORT", "8790"],
        ["ALLOWED_ROOTS", roots], ["SWITCHBOARD_ALLOW_WRITE", write], ["SWITCHBOARD_MEMORIES", memories],
        ["SWITCHBOARD_BROWSER", browser], ["SWITCHBOARD_AUTO_UPDATE", autoUpdate],
      ];
      for (const [k, v] of [...values, ["PATH", path]]) {
        const why = bad(k, v);
        if (why) { console.error("write_new_env_file: " + why); process.exit(1); }
      }
      const q = ([k, v]) => k + "=\"" + v + "\"";
      fs.writeFileSync(file, [
        ...values.map(q),
        "# Services start with a minimal PATH. This is the PATH of the shell that ran the installer,",
        "# so every AI CLI you can run here is visible to the service. (On macOS the launchd agent",
        "# carries PATH itself; this line is ignored there.)",
        q(["PATH", path]),
      ].join("\n") + "\n", { mode: 0o600, flag: "wx" });
    ' "$ENV_FILE" "$1" "${ALLOWED_ROOTS:-$HOME}" "${SWITCHBOARD_ALLOW_WRITE:-0}" "${SWITCHBOARD_MEMORIES:-0}" \
      "${SWITCHBOARD_BROWSER:-off}" "${SWITCHBOARD_AUTO_UPDATE:-1}" "$PATH"
  )
}

# switchboard_port: the port the service listens on (SWITCHBOARD_PORT, else the env file, else 8790).
switchboard_port() {
  local p="${SWITCHBOARD_PORT:-$(env_value SWITCHBOARD_PORT)}"
  printf '%s\n' "${p:-8790}"
}

# serve_443_state <tailscale bin> <port>: who owns this machine's HTTPS port 443 "/" handler.
#   none | ours | ours-funnel | other <proxy>
# Other ports (another app's :8443 Funnel, say) are not ours and never count.
serve_443_state() {
  "$1" serve status --json 2>/dev/null | node -e '
    const port = process.argv[1];
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let j = {};
      try { j = JSON.parse(s) || {}; } catch {}
      const ours = new RegExp("^(https?://)?(127\\.0\\.0\\.1|localhost|\\[::1\\]):" + port + "/?$");
      let state = "none";
      for (const [hostPort, site] of Object.entries(j.Web || {})) {
        if (!hostPort.endsWith(":443")) continue;
        const h = ((site || {}).Handlers || {})["/"];
        if (!h) continue;
        const target = h.Proxy || h.Path || h.Text || "a non-proxy handler";
        if (h.Proxy && ours.test(h.Proxy)) { state = (j.AllowFunnel || {})[hostPort] ? "ours-funnel" : "ours"; break; }
        state = "other " + target;
      }
      console.log(state);
    });
  ' "$2"
}

# current_publish_mode <tailscale bin> [port]: "funnel" if Tailscale publishes this switchboard (443 "/"
# proxying to its port, with Funnel on) on the internet, otherwise "tailnet".
current_publish_mode() {
  if [[ "$(serve_443_state "$1" "${2:-$(switchboard_port)}")" == ours-funnel ]]; then echo funnel; else echo tailnet; fi
}

# unpublish_switchboard <tailscale bin> <port>: turns off Funnel and Serve on 443, only when 443 "/" is
# this switchboard. Never `serve reset`, which would also remove other apps' config.
unpublish_switchboard() {
  local state
  state="$(serve_443_state "$1" "$2")"
  case "$state" in
    ours-funnel) "$1" funnel --https=443 off >/dev/null 2>&1 || true; "$1" serve --https=443 off >/dev/null 2>&1 || true; echo "Unpublished (Funnel and Serve on 443 turned off)." ;;
    ours) "$1" serve --https=443 off >/dev/null 2>&1 || true; echo "Unpublished (Serve on 443 turned off)." ;;
    other*) echo "Port 443 serves another app (${state#other }), so it was left alone." ;;
    *) ;;
  esac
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

# The AI tools' binaries, from install-clis.sh, vendor_tools and the mtcode kit.
KNOWN_TOOLS="gemini qwen codex copilot claude opencode agy grok ollama mtcode"

# present_tools: the known AI tools on PATH, space-separated.
present_tools() {
  local t found=""
  for t in $KNOWN_TOOLS; do
    if command -v "$t" >/dev/null 2>&1; then found="$found $t"; fi
  done
  printf '%s\n' "${found# }"
}

# new_tools "<before>" "<after>": provider ids for tools in after but not before, comma-separated.
# The mtcode kit backs two providers (mtcode and openrouter).
new_tools() {
  local t ids=""
  for t in $2; do
    case " $1 " in *" $t "*) continue ;; esac
    ids="$ids,$t"
    if [[ "$t" == mtcode ]]; then ids="$ids,openrouter"; fi
  done
  printf '%s\n' "${ids#,}"
}

# gpu_memory_gb: whole GB a GPU can give local models (the largest NVIDIA or AMD card, or 70% of an
# Apple Silicon Mac's unified memory); prints nothing without one. SB_SYSFS replaces /sys in tests.
gpu_memory_gb() {
  local best=0 n f bytes
  if command -v nvidia-smi >/dev/null 2>&1; then
    for n in $(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | tr -d ' '); do
      case "$n" in '' | *[!0-9]*) continue ;; esac
      n=$(((n + 512) / 1024))
      if ((n > best)); then best=$n; fi
    done
  fi
  for f in "${SB_SYSFS:-/sys}"/class/drm/card*/device/mem_info_vram_total; do
    [[ -r "$f" && "$(cat "$(dirname "$f")/vendor" 2>/dev/null)" == 0x1002 ]] || continue
    bytes="$(cat "$f")"
    case "$bytes" in '' | *[!0-9]*) continue ;; esac
    n=$(((bytes + 536870912) / 1073741824))
    if ((n > best)); then best=$n; fi
  done
  if [[ "$(uname -s)" == Darwin ]] && command -v sysctl >/dev/null 2>&1 && [[ "$(sysctl -n hw.optional.arm64 2>/dev/null)" == 1 ]]; then
    bytes="$(sysctl -n hw.memsize 2>/dev/null)"
    case "$bytes" in '' | *[!0-9]*) ;; *)
      n=$((bytes / 1073741824 * 7 / 10))
      if ((n > best)); then best=$n; fi
      ;;
    esac
  fi
  if ((best > 0)); then echo "$best"; fi
}

# ollama_model_for <GB>: "tag|download size" of the largest model that fits with room for its context,
# or nothing below 4 GB. Tags and sizes checked against registry.ollama.ai on 2027-01-01.
ollama_model_for() {
  local gb="${1:-0}"
  case "$gb" in '' | *[!0-9]*) gb=0 ;; esac
  if ((gb >= 100)); then echo "qwen3.5:122b|81.4 GB"
  elif ((gb >= 28)); then echo "qwen3.5:35b|22.1 GB"
  elif ((gb >= 22)); then echo "qwen3.5:27b|17.5 GB"
  elif ((gb >= 9)); then echo "qwen3.5:9b|6.6 GB"
  elif ((gb >= 6)); then echo "qwen3.5:4b|3.3 GB"
  elif ((gb >= 4)); then echo "qwen3.5:2b|2.7 GB"
  fi
}

# ollama_models_state: "some", "none", or "down" when the Ollama server does not answer.
ollama_models_state() {
  local list
  list="$(ollama list 2>/dev/null)" || { echo down; return 0; }
  if [[ -n "$(printf '%s\n' "$list" | tail -n +2 | tr -d '[:space:]')" ]]; then echo some; else echo none; fi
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
