#!/bin/sh
# Serve Meridian at http://meridian (and http://meridian.localhost) on this Mac, with no port number.
#  1. Adds "meridian" to /etc/hosts so the name points at this Mac (kept across restarts).
#  2. Forwards local port 80 to $PORT (default 8790) with the macOS packet filter, inside Apple's own
#     anchor so the system rules are left alone (resets on restart: run this again).
# Asks for your Mac password. Undo everything: sh scripts/local-name.sh off
set -e
NAME=meridian
TAG="# meridian-local"
PORT=${PORT:-8790}
if [ "$1" = "off" ]; then
  sudo pfctl -a com.apple/meridian -F all 2>/dev/null || true
  sudo sed -i '' "/$TAG\$/d" /etc/hosts
  echo "Removed. Meridian is back on http://localhost:$PORT only."
  exit 0
fi
if ! grep -q "$TAG\$" /etc/hosts; then
  printf '127.0.0.1\t%s %s\n::1\t\t%s %s\n' "$NAME" "$TAG" "$NAME" "$TAG" | sudo tee -a /etc/hosts >/dev/null
  sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder 2>/dev/null || true
fi
printf '%s\n' \
  'rdr pass on lo0 inet proto tcp from any to 127.0.0.1 port 80 -> 127.0.0.1 port '"$PORT"'' \
  'rdr pass on lo0 inet6 proto tcp from any to ::1 port 80 -> ::1 port '"$PORT"'' \
  | sudo pfctl -a com.apple/meridian -f -
sudo pfctl -E 2>/dev/null || true
echo "Done. Open http://$NAME/  (or http://$NAME.localhost)"
