#!/usr/bin/env bash
# Publish the local switchboard over HTTPS with a valid *.ts.net certificate.
#
#   scripts/publish.sh            tailnet only (tailscale serve): for clients on your tailnet, such as Muse
#   scripts/publish.sh --funnel   public internet (tailscale funnel): for clients that cannot join the tailnet
#
# The switchboard itself stays bound to 127.0.0.1 either way.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib.sh
. "$APP_DIR/scripts/lib.sh"

MODE=tailnet
for arg in "$@"; do
  case "$arg" in
    --funnel) MODE=funnel ;;
    --tailnet) MODE=tailnet ;;
    -h | --help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 2 ;;
  esac
done

PORT="${SWITCHBOARD_PORT:-$(env_value SWITCHBOARD_PORT)}"
PORT="${PORT:-8790}"
TS="$(tailscale_bin)"

# The service may still be starting; give it up to 30 seconds.
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
  sleep 2
done
if ! curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null; then
  echo "Nothing answering on 127.0.0.1:$PORT. Start the service first (scripts/install-service.sh)." >&2
  exit 1
fi

if [[ $MODE == funnel ]]; then
  "$TS" funnel --bg "http://127.0.0.1:$PORT"
else
  # Turning Funnel off also drops the 443 handler, so serve re-adds it, tailnet only.
  "$TS" funnel --https=443 off >/dev/null 2>&1 || true
  "$TS" serve --bg "http://127.0.0.1:$PORT"
fi

STATUS="$("$TS" serve status --json)"
PUBLIC="$(printf '%s' "$STATUS" | node -e '
  let s = "";
  process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const allow = (s.trim() ? JSON.parse(s) : {}).AllowFunnel || {};
    console.log(Object.values(allow).some(Boolean) ? "yes" : "no");
  });
')"
if [[ $MODE == tailnet && $PUBLIC == yes ]]; then
  echo "Funnel is still on for this machine. Run \"$TS\" funnel reset, then re-run this script." >&2
  exit 1
fi

DNS="$("$TS" status --json | node -e '
  let s = "";
  process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s).Self.DNSName.replace(/\.$/, "")));
')"
echo
if [[ $MODE == funnel ]]; then
  echo "Published on the public internet (Tailscale Funnel)."
else
  echo "Published on your tailnet only. Muse's VM must be signed in to the same tailnet."
  echo "Tighten it further with a tailnet policy grant that lets only Muse's node reach this machine on 443."
fi
echo "Muse connector URL:  https://$DNS/mcp"
echo "Auth:                Bearer token = SWITCHBOARD_TOKEN from $ENV_FILE"
echo "Check:               curl https://$DNS/health"
echo "Unpublish:           \"$TS\" serve reset"
