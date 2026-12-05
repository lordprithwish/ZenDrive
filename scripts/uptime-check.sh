#!/usr/bin/env bash
# Uptime check: hits /api/health and messages Telegram when it goes down or
# comes back. Run it every minute from cron on a machine other than the server
# (same idea as pg-backup.sh: a check on the box that died can't report it).
#
#   * * * * * TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... /path/to/uptime-check.sh
#
#   HEALTH_URL          default https://api.darkdrive.zenux.live/api/health
#   TELEGRAM_BOT_TOKEN  the bot the API already runs
#   TELEGRAM_CHAT_ID    your chat with it (message the bot, then read
#                       https://api.telegram.org/bot<token>/getUpdates)
#   UPTIME_STATE        state file (default ~/.cache/darkdrive-uptime)
#
# Alerts after 2 failed checks in a row, so one dropped request doesn't page you,
# and once more when it recovers. Nothing is sent while the state is unchanged.
set -uo pipefail

url="${HEALTH_URL:-https://api.darkdrive.zenux.live/api/health}"
state="${UPTIME_STATE:-$HOME/.cache/darkdrive-uptime}"
: "${TELEGRAM_BOT_TOKEN:?}" "${TELEGRAM_CHAT_ID:?}"
mkdir -p "$(dirname "$state")"

fails=$(cat "$state" 2>/dev/null || echo 0)
[[ "$fails" =~ ^[0-9]+$ ]] || fails=0

send() {
  curl -s -m 10 -o /dev/null "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
    --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$1"
}

# -f: a 503 from the health route is a failure, not just a refused connection.
if body=$(curl -sSf -m 10 "$url" 2>&1); then
  ((fails >= 2)) && send "DarkDrive is back up ($url)"
  echo 0 > "$state"
else
  fails=$((fails + 1))
  ((fails == 2)) && send "DarkDrive is DOWN: $url — ${body:-no response}"
  echo "$fails" > "$state"
fi
