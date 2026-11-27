#!/bin/bash
# Video Studio fuer ein Rohvideo: vorbereiten (falls noetig), Server starten, in Safari oeffnen.
# Aufruf: start.sh <rohvideo> <projektname> [--long]   (--long: YouTube, Musik je Kapitel)    Beispiel: start.sh ~/Movies/rohvideo.mov mein_short
set -e
HIER="$(cd "$(dirname "$0")" && pwd)"; P="$HOME/Renders/$2/studio"
"$HIER/prepare.py" "$1" "$P" ${3:+$3}
kill $(lsof -t -nP -iTCP:4747 -sTCP:LISTEN) 2>/dev/null || true; sleep 1
nohup "$HIER/server.py" "$P" --port 4747 > "$P/../studio_server.log" 2>&1 &
sleep 1.5; open -a Safari http://localhost:4747
echo "Video Studio: http://localhost:4747  ($P)"
