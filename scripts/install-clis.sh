#!/usr/bin/env bash
# Install any missing AI CLIs that the switchboard can drive. Each one then needs a one-time sign-in
# with your own account (shown at the end) - no API keys. Works on Linux and macOS (bash 3.2+).
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib.sh
. "$APP_DIR/scripts/lib.sh"
OS="$(os_name)"

missing=()
need_npm() { tool_wanted "$1" || return 0; command -v "$1" >/dev/null 2>&1 || missing+=("$2"); }
need_npm gemini @google/gemini-cli
need_npm qwen @qwen-code/qwen-code
need_npm codex @openai/codex
need_npm copilot @github/copilot

[[ "${NO_AI_TOOLS:-0}" == 1 ]] && exit 0
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "Installing: ${missing[*]}"
  npm install -g "${missing[@]}"
else
  echo "npm CLIs: nothing to install (installed or skipped)."
fi

[[ "${SKIP_VENDOR_HINTS:-0}" == 1 ]] && exit 0

echo
echo "Also supported, from vendor installers (scripts/setup.sh offers to run these for you):"
vendor_tools | while IFS='|' read -r bin label cmd; do
  command -v "$bin" >/dev/null 2>&1 && continue
  printf '  %-9s %s\n            %s\n' "$bin" "$label" "${cmd:-install it from the vendor website}"
done

echo
echo "Then sign in to each:  node dist/cli.js login"
