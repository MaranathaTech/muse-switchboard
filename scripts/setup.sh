#!/usr/bin/env bash
# One-command setup for muse-switchboard on Linux or macOS.
#
#   scripts/setup.sh                 installs every dependency and AI tool; asks about settings, sudo and publishing
#   scripts/setup.sh --yes           accept every default without asking
#   scripts/setup.sh --roots=DIR[,DIR] --allow-write --memories=all|SOURCE[,SOURCE] --browser=all|headless|chrome --no-auto-update --funnel|--no-publish
#   (publishes on your tailnet only unless --funnel is given; a re-run keeps an existing Funnel publish
#   unless --tailnet is given)
#   scripts/setup.sh --no-ai-tools | --skip-tools=ID[,ID] | --no-mtcode | --no-deps
#                                    opt out of installing AI tools, some of them, the mtcode kit, or dependencies
#   scripts/setup.sh --worker        a spare machine for your hub: same install, then it joins the hub by itself
#   scripts/setup.sh --hub=NAME      the same, naming the hub (its Tailscale machine name)
#
# Safe to re-run: every step checks what is already done.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib.sh
. "$APP_DIR/scripts/lib.sh"
cd "$APP_DIR"

YES=0
WORKER=0
HUB=""
PUBLISH=""
ROOTS=""
WRITE=""
MEMORIES=""
BROWSER=""
AUTO_UPDATE=""
NO_DEPS=0
NO_MTCODE=0
export NO_AI_TOOLS=0 SKIP_TOOLS=""
for arg in "$@"; do
  case "$arg" in
    --yes | -y) YES=1 ;;
    --worker) WORKER=1 ;;
    --hub=*) WORKER=1; HUB="${arg#--hub=}" ;;
    --funnel) PUBLISH=funnel ;;
    --tailnet) PUBLISH=tailnet ;;
    --no-publish) PUBLISH=none ;;
    --roots=*) ROOTS="${arg#--roots=}" ;;
    --allow-write) WRITE=1 ;;
    --memories=*) MEMORIES="${arg#--memories=}" ;;
    --browser=*) BROWSER="${arg#--browser=}" ;;
    --no-auto-update) AUTO_UPDATE=0 ;;
    --no-ai-tools) NO_AI_TOOLS=1 ;;
    --skip-tools=*) SKIP_TOOLS="${arg#--skip-tools=}" ;;
    --no-mtcode) NO_MTCODE=1 ;;
    --no-deps) NO_DEPS=1 ;;
    -h | --help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 2 ;;
  esac
done

INTERACTIVE=0
if [[ $YES == 0 && -t 0 ]]; then INTERACTIVE=1; fi

# ask "Question" y|n  -> returns 0 for yes. Non-interactive runs take the default.
ask() {
  local default="$2" hint reply
  if [[ "$default" == y ]]; then hint="[Y/n]"; else hint="[y/N]"; fi
  if [[ $INTERACTIVE == 0 ]]; then
    [[ "$default" == y ]]
    return
  fi
  read -r -p "$1 $hint " reply || reply=""
  reply="$(printf '%s' "${reply:-$default}" | tr '[:upper:]' '[:lower:]')"
  [[ "$reply" == y* ]]
}

step() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

step "1/7 Dependencies"
OS="$(os_name)"
if [[ "$OS" == unsupported ]]; then echo "Only Linux and macOS are supported." >&2; exit 1; fi
command -v curl >/dev/null 2>&1 || { echo "curl is required to download anything; install it with your package manager." >&2; exit 1; }
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac

node_ok() { command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; }
if ! node_ok; then
  if [[ $NO_DEPS == 1 ]]; then echo "Node.js 22+ is required (--no-deps given): https://nodejs.org" >&2; exit 1; fi
  echo "Installing Node.js 22 into your home folder..."
  install_node22
  hash -r
  node_ok || { echo "Node.js 22 could not be installed." >&2; exit 1; }
fi

if ! command -v git >/dev/null 2>&1; then
  if [[ $NO_DEPS == 1 ]]; then
    echo "git is missing (needed for updates and the mtcode kit)."
  elif [[ "$OS" == macos ]] && ! command -v brew >/dev/null 2>&1; then
    echo "git is missing: installing Apple's command line tools (a system dialog opens)."
    xcode-select --install 2>/dev/null || true
  else
    ask "git is missing. Install it with the system package manager (may ask for your password)?" y && install_pkg git || echo "git was not installed."
  fi
fi

if TS="$(tailscale_bin 2>/dev/null)"; then
  echo "Tailscale: $TS"
elif [[ $NO_DEPS == 1 || $PUBLISH == none ]]; then
  TS=""
  echo "Tailscale not found. Install it from https://tailscale.com/download to publish the switchboard."
else
  if [[ "$OS" == macos ]]; then
    if command -v brew >/dev/null 2>&1; then brew install --cask tailscale || true
    else echo "Install Tailscale from the Mac App Store or https://tailscale.com/download, then re-run setup."; fi
  elif ask "Install Tailscale with its official installer (asks for your password)?" y; then
    curl -fsSL https://tailscale.com/install.sh | sh || echo "Tailscale install failed."
  fi
  TS="$(tailscale_bin 2>/dev/null || true)"
  [[ -n "$TS" ]] && echo "Tailscale installed. Sign in once with: sudo tailscale up (or the Tailscale app)."
fi

if ! command -v gh >/dev/null 2>&1 && [[ $NO_DEPS == 0 ]]; then
  if ask "Install the GitHub CLI with the system package manager, so failed updates can file bug reports (may ask for your password)?" y; then
    install_pkg gh || echo "GitHub CLI not installed; bug reports for failed updates will be skipped."
  fi
fi
echo "OS: $OS, Node $(node --version)"

step "2/7 Building and testing"
npm ci --no-audit --no-fund
npm run build
npm test

step "3/7 AI tools"
TOOLS_BEFORE="$(present_tools)"
if [[ $NO_AI_TOOLS == 1 ]]; then
  echo "Skipped (--no-ai-tools)."
else
  SKIP_VENDOR_HINTS=1 scripts/install-clis.sh
  # fd 3 carries the tool list so vendor installers can still use the terminal.
  while IFS='|' read -r bin label cmd <&3; do
    tool_wanted "$bin" || { echo "  $bin: skipped"; continue; }
    command -v "$bin" >/dev/null 2>&1 && { echo "  $bin: installed"; continue; }
    if [[ "$bin" == ollama && -z "$(ollama_model_for "$(gpu_memory_gb)")" ]]; then
      echo "  ollama: skipped, no GPU with 4 GB or more was found (local models would be too slow here)"
      continue
    fi
    if [[ -z "$cmd" ]]; then
      echo "  $bin ($label): install it from the vendor's website"
      continue
    fi
    echo "  Installing $label: $cmd"
    bash -c "$cmd" </dev/null || echo "  $bin install failed; continuing"
  done 3< <(vendor_tools)
  # Vendor installers usually put binaries in ~/.local/bin.
  case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac

  if [[ $NO_MTCODE == 1 ]] || ! tool_wanted mtcode; then
    echo "  mtcode: skipped"
  elif command -v mtcode >/dev/null 2>&1; then
    echo "  mtcode: installed (it updates itself)"
  elif command -v git >/dev/null 2>&1; then
    KIT_DIR="${MTCODE_KIT_DIR:-$HOME/.local/share/muse-switchboard/opencode-kit}"
    echo "  Installing the mtcode kit into $KIT_DIR (it asks for a provider key the first time)"
    if [[ -d "$KIT_DIR/.git" ]] || git clone -q https://github.com/MaranathaTech/opencode-kit.git "$KIT_DIR"; then
      if [[ $INTERACTIVE == 1 ]]; then (cd "$KIT_DIR" && ./install-mtcode.sh) || echo "  mtcode install did not finish; run $KIT_DIR/install-mtcode.sh"
      else echo "  Run $KIT_DIR/install-mtcode.sh from a terminal to finish: it needs a provider key."; fi
    else
      echo "  Could not clone the mtcode kit."
    fi
  else
    echo "  mtcode: needs git; skipped"
  fi
fi
# Ollama needs a model before it can answer: suggest one that fits the GPU, and download it only on a yes.
if tool_wanted ollama && command -v ollama >/dev/null 2>&1; then
  OLLAMA_STATE="$(ollama_models_state)"
  if [[ $OLLAMA_STATE == down && "$OS" == macos ]] && command -v brew >/dev/null 2>&1 && brew list ollama >/dev/null 2>&1; then
    if ask "Start the Ollama server now and at login? (runs: brew services start ollama)" y; then
      brew services start ollama || true
      sleep 3
      OLLAMA_STATE="$(ollama_models_state)"
    fi
  fi
  GPU_GB="$(gpu_memory_gb)"
  PICK="$(ollama_model_for "$GPU_GB")"
  case "$OLLAMA_STATE" in
    some) echo "  ollama: has models" ;;
    down) echo "  ollama: installed, but its server is not answering. Start it (the Ollama app, or on Linux: sudo systemctl start ollama)${PICK:+, then run: ollama pull ${PICK%%|*}}" ;;
    none)
      if [[ -z "$PICK" ]]; then
        echo "  ollama: no models yet, and no GPU with 4 GB or more was found, so none is suggested (models would run slowly on the CPU)"
      else
        echo "  ollama: no models yet. For ${GPU_GB} GB of GPU memory, ${PICK%%|*} fits (${PICK#*|} download)."
        if [[ $INTERACTIVE == 1 ]] && ask "Download ${PICK%%|*} now?" y; then
          ollama pull "${PICK%%|*}" || echo "  The download did not finish; run: ollama pull ${PICK%%|*}"
        else
          echo "  To add it later: ollama pull ${PICK%%|*}"
        fi
      fi
      ;;
  esac
fi
# Tools installed by this run have never been set up: sign-in offers them more than a signed-out check.
NEW_TOOLS="$(new_tools "$TOOLS_BEFORE" "$(present_tools)")"

step "4/7 Signing in"
if command -v gh >/dev/null 2>&1 && ! gh auth status >/dev/null 2>&1 && [[ $INTERACTIVE == 1 ]]; then
  if ask "Sign in to the GitHub CLI, so a failed update can file its bug report?" y; then gh auth login || true; fi
fi
if [[ -n "$NEW_TOOLS" ]]; then echo "Installed now, set up next: $NEW_TOOLS"; fi
if [[ $INTERACTIVE == 1 ]]; then
  node dist/cli.js login ${NEW_TOOLS:+"--new=$NEW_TOOLS"} || true
else
  node dist/cli.js login ${NEW_TOOLS:+"--new=$NEW_TOOLS"} </dev/null || echo "Some tools need you; run: node dist/cli.js login"
fi

step "5/7 Background service"
if [[ -z "$ROOTS" ]]; then
  ROOTS="$(env_value ALLOWED_ROOTS)"
  ROOTS="${ROOTS:-$HOME}"
  if [[ $INTERACTIVE == 1 ]]; then
    read -r -p "Folders Muse may work in (comma-separated) [$ROOTS] " reply || reply=""
    ROOTS="${reply:-$ROOTS}"
  fi
fi
if [[ -z "$WRITE" ]]; then
  WRITE="$(env_value SWITCHBOARD_ALLOW_WRITE)"
  if [[ -z "$WRITE" || $INTERACTIVE == 1 ]]; then
    if ask "Allow delegated agents to edit files in those folders?" "$([[ "$WRITE" == 1 ]] && echo y || echo n)"; then
      WRITE=1
    else
      WRITE=0
    fi
  fi
fi
if [[ -z "$MEMORIES" ]]; then
  MEMORIES="$(env_value SWITCHBOARD_MEMORIES)"
  if [[ -z "$MEMORIES" || $INTERACTIVE == 1 ]]; then
    echo "Muse can read what your other AI tools remember (Claude Code, Codex, Gemini, Qwen, Copilot,"
    echo "mtcode memories and your projects' CLAUDE.md/AGENTS.md), with secrets redacted. It runs on"
    echo "Meta's servers, so those memories would leave this machine."
    if ask "Share those memories with Muse?" "$([[ -n "$MEMORIES" && "$MEMORIES" != 0 ]] && echo y || echo n)"; then
      [[ -n "$MEMORIES" && "$MEMORIES" != 0 ]] || MEMORIES=all
    else
      MEMORIES=0
    fi
  fi
fi
if [[ -z "$BROWSER" ]]; then
  BROWSER="$(env_value SWITCHBOARD_BROWSER)"
  if [[ -z "$BROWSER" || $INTERACTIVE == 1 ]]; then
    echo "Muse can have agents browse the web: in a throwaway headless browser, or in your real Chrome"
    echo "with your logins (Claude in Chrome, the mtcode kit's Chrome tools), where sites may ask you to"
    echo "approve them in Chrome."
    if ask "Allow the headless browser?" "$([[ "$BROWSER" == all || "$BROWSER" == *headless* ]] && echo y || echo n)"; then h=1; else h=0; fi
    if ask "Allow your real Chrome, with your logins?" "$([[ "$BROWSER" == all || "$BROWSER" == *chrome* ]] && echo y || echo n)"; then c=1; else c=0; fi
    case "$h$c" in 11) BROWSER=all ;; 10) BROWSER=headless ;; 01) BROWSER=chrome ;; *) BROWSER=off ;; esac
  fi
fi
if [[ -z "$AUTO_UPDATE" ]]; then
  AUTO_UPDATE="$(env_value SWITCHBOARD_AUTO_UPDATE)"
  if [[ -z "$AUTO_UPDATE" || $INTERACTIVE == 1 ]]; then
    echo "Updates can install automatically while nothing is running. Each one is backed up first, tested,"
    echo "and rolled back (with a bug report) if anything breaks."
    if ask "Install switchboard updates automatically?" "$([[ "$AUTO_UPDATE" == 0 ]] && echo n || echo y)"; then AUTO_UPDATE=1; else AUTO_UPDATE=0; fi
  fi
fi
export ALLOWED_ROOTS="$ROOTS" SWITCHBOARD_ALLOW_WRITE="$WRITE" SWITCHBOARD_MEMORIES="$MEMORIES" SWITCHBOARD_BROWSER="$BROWSER" SWITCHBOARD_AUTO_UPDATE="$AUTO_UPDATE"
if [[ -f "$ENV_FILE" ]]; then
  set_env_value ALLOWED_ROOTS "$ROOTS"
  set_env_value SWITCHBOARD_ALLOW_WRITE "$WRITE"
  set_env_value SWITCHBOARD_MEMORIES "$MEMORIES"
  set_env_value SWITCHBOARD_BROWSER "$BROWSER"
  set_env_value SWITCHBOARD_AUTO_UPDATE "$AUTO_UPDATE"
fi
if [[ $WORKER == 1 ]]; then
  # The hub is chosen once and kept: this machine's token is only ever sent there.
  if [[ -z "$HUB" ]]; then HUB="$(env_value SWITCHBOARD_HUB)"; fi
  if [[ -z "$HUB" ]]; then
    FOUND="$(node dist/cli.js fleet find-hub 2>/dev/null || true)"
    if [[ -n "$FOUND" && "$(printf '%s\n' "$FOUND" | wc -l | tr -d ' ')" == 1 ]]; then
      if ask "Work for the hub on $FOUND? It may then run tasks on this machine." y; then HUB="$FOUND"; fi
    elif [[ -n "$FOUND" ]]; then
      echo "Several of your machines run a switchboard: $(printf '%s' "$FOUND" | tr '\n' ' '). Choose the hub with --hub=<name>."
    fi
  fi
  if [[ -n "$HUB" ]]; then set_env_value SWITCHBOARD_HUB "$HUB"; fi
fi
SKIP_BUILD=1 scripts/install-service.sh

if [[ "$OS" == linux && "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != yes ]]; then
  if ask "Keep the service running while you are logged out? (runs: sudo loginctl enable-linger $USER)" y; then
    sudo loginctl enable-linger "$USER" || echo "Could not enable lingering; the service stops when you log out."
  fi
fi

URL=""
step "6/7 Publishing with Tailscale"
if [[ -z "$PUBLISH" ]]; then
  PUBLISH=tailnet
  if [[ -n "$TS" && "$(current_publish_mode "$TS")" == funnel ]]; then
    PUBLISH=funnel
    echo "Keeping the existing public (Funnel) publish; pass --tailnet to switch to tailnet only."
  fi
fi
# Another app already on port 443 "/" is replaced only if the user says so (never with --yes).
REPLACE_ARG=""
OWNER_443=""
if [[ -n "$TS" && $PUBLISH != none ]]; then OWNER_443="$(serve_443_state "$TS" "$(switchboard_port)")"; fi
if [[ -z "$TS" ]]; then
  echo "Skipped: Tailscale is not installed."
elif [[ $PUBLISH == none ]]; then
  echo "Skipped (--no-publish)."
elif [[ $OWNER_443 == other* ]] && ! ask "Port 443 on this machine already serves ${OWNER_443#other } (another app). Replace it with the switchboard?" n; then
  echo "Skipped publishing, so the other app keeps port 443. To publish anyway: scripts/publish.sh --$PUBLISH --replace"
elif ask "Publish the switchboard on $([[ $PUBLISH == funnel ]] && echo "the public internet" || echo "your tailnet") for Muse (token-protected)?" y; then
  if [[ $OWNER_443 == other* ]]; then REPLACE_ARG="--replace"; fi
  if scripts/publish.sh "--$PUBLISH" ${REPLACE_ARG:+"$REPLACE_ARG"}; then
    DNS="$("$TS" status --json | node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s).Self.DNSName.replace(/\.$/, "")));
    ')"
    URL="https://$DNS/mcp"
  else
    echo "Publishing failed. If Tailscale printed an approval link, open it, then re-run scripts/publish.sh --$PUBLISH."
  fi
fi

step "7/7 Final check"
node dist/cli.js probe || true

echo
echo "Setup complete."
if [[ $WORKER == 1 && -n "$HUB" ]]; then
  echo "This machine is a worker for $HUB."
  node --env-file="$ENV_FILE" dist/cli.js fleet join || true
  exit 0
fi
if [[ $WORKER == 1 ]]; then
  # Same rule as the service's default SWITCHBOARD_MACHINE_NAME: short hostname, lowercase, no ".local".
  NAME="$(hostname 2>/dev/null | sed 's/\.local$//; s/\..*//')"
  NAME="$(printf '%s' "$NAME" | LC_ALL=C tr 'A-Z' 'a-z' | LC_ALL=C tr -c 'a-z0-9-' '-' | tr -s '-' | sed 's/^-//; s/-$//')"
  echo "No hub was chosen. Once it is running, re-run: scripts/setup.sh --hub=<its Tailscale machine name>"
  echo "Or add this machine by hand. On your hub, run:"
  echo "  node dist/cli.js fleet add $NAME ${URL:-https://<this machine>.<tailnet>.ts.net/mcp}"
  echo "and paste this machine's token when it asks (SWITCHBOARD_TOKEN in $ENV_FILE)."
  echo "Move it between machines privately (a password manager or your own clipboard), never through a chat."
  exit 0
fi
echo "Connect Muse: in a Muse chat, ask it to"
echo "  \"Create a custom connector for the MCP server at ${URL:-https://<machine>.<tailnet>.ts.net/mcp} using"
echo "   Streamable HTTP with bearer token authentication, ask me for the token through the secure"
echo "   credential prompt, then list its tools.\""
echo "Then paste the short prompt in docs/muse-orchestrator-prompt.md into Muse as a saved instruction;"
echo "it tells Muse to fetch the full, self-updating brief from the switchboard."
echo "The token is SWITCHBOARD_TOKEN in $ENV_FILE. Only enter it in Muse's secure credential prompt."
# A token kept from an older install may predate the strength rules: the service still runs with it.
if ! env_value SWITCHBOARD_TOKEN | node -e '
  let t = ""; process.stdin.on("data", (d) => (t += d)).on("end", () =>
    import(process.argv[1]).then((m) => { try { m.assertStrongToken("SWITCHBOARD_TOKEN", t.trim()); } catch { process.exit(1); } }));
' "$APP_DIR/dist/shared/auth.js"; then
  echo "Warning: SWITCHBOARD_TOKEN in $ENV_FILE is weak. Replace it with the output of: node dist/cli.js token"
  echo "then restart the service and give Muse the new token."
fi

CLIP=""
if command -v pbcopy >/dev/null 2>&1; then CLIP="pbcopy"
elif command -v wl-copy >/dev/null 2>&1; then CLIP="wl-copy"
elif command -v xclip >/dev/null 2>&1; then CLIP="xclip -selection clipboard"
fi
if [[ -n "$CLIP" && $INTERACTIVE == 1 ]] && ask "Copy the token to your clipboard now?" y; then
  env_value SWITCHBOARD_TOKEN | tr -d '\n' | $CLIP && echo "Token copied."
fi
