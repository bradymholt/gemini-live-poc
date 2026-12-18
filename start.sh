#!/usr/bin/env bash
# One command to get the voice bridge running on the Pi:  ./start.sh
set -euo pipefail
cd "$(dirname "$0")"

[ -f .env ] && { set -a; . ./.env; set +a; }

if [ -z "${GEMINI_API_KEY:-}" ]; then
  read -r -s -p "Paste your Gemini API key (saved to .env on this Pi only): " GEMINI_API_KEY; echo
  umask 077
  echo "GEMINI_API_KEY=$GEMINI_API_KEY" >> .env
  export GEMINI_API_KEY
fi

command -v node >/dev/null || { echo "Node 18+ is required."; exit 1; }
command -v "${CLAUDE_BIN:-claude}" >/dev/null || echo "WARNING: 'claude' (Claude Code) not found on PATH."
[ -d node_modules ] || npm install --omit=dev --no-audit --no-fund

# Tailscale provides HTTPS (needed for microphone access) and keeps this private to your tailnet.
# Uses its own HTTPS port (default 8444) so it doesn't replace anything already served on 443.
# Ports other than 443, 8443 and 10000 can't be put on Funnel, so 8444 stays tailnet-only.
HTTPS_PORT="${HTTPS_PORT:-8444}"
if command -v tailscale >/dev/null; then
  tailscale serve --bg --https="$HTTPS_PORT" "http://127.0.0.1:${PORT:-8787}" >/dev/null 2>&1 \
    || echo "NOTE: 'tailscale serve' failed. Try: sudo tailscale set --operator=\$USER, and enable HTTPS in the Tailscale admin console (DNS tab)."
  HOST=$(tailscale status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,""))}catch{}})')
  [ -n "${HOST:-}" ] && echo "Open on your phone:  https://$HOST:$HTTPS_PORT/   (first visit: add #token=<token below> to the URL)"
else
  echo "NOTE: tailscale not found. The app is only reachable at http://127.0.0.1:${PORT:-8787} on the Pi itself."
fi

exec node server.mjs
