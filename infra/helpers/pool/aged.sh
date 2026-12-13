#!/usr/bin/env bash
# aged.sh <bundle> <initramfs> <work-dir> <port> [seconds]   (as root, on a node)
#
# Start a hand-run pool manager (run-dev.sh) on a golden snapshot that looks
# <seconds> (default 10800) older to its guests: start it once to make a fresh
# golden, stop it, age the golden (age_snapshot.py), restart reusing it, and
# print a guest's /proc/uptime as proof (≈ seconds + real age).
set -eu
bundle=$1 initramfs=$2 wd=$3 port=$4 secs=${5:-10800}
here=$(cd "$(dirname "$0")" && pwd)
pidf="$wd.pid"
stop() { [ -f "$pidf" ] && kill "$(cat "$pidf")" 2>/dev/null || true
         for _ in $(seq 30); do curl -s -m 1 "http://127.0.0.1:$port/health" >/dev/null || return 0; sleep 0.5; done
         echo "manager on $port did not stop" >&2; exit 1; }
up() { for _ in $(seq 60); do curl -s -m 1 "http://127.0.0.1:$port/health" | grep -q '"ready":true' && return 0; sleep 0.5; done
       echo "manager on $port not ready (see $wd.log)" >&2; exit 1; }
stop
setsid nohup bash "$here/run-dev.sh" "$bundle" "$initramfs" "$wd" "$port" > "$wd.log" 2>&1 < /dev/null & up; stop
python3 "$here/age_snapshot.py" "$wd/golden" "$wd.deps/kata-guest-kernel/vmlinux" "$secs" --write | tail -1
REUSE=1 setsid nohup bash "$here/run-dev.sh" "$bundle" "$initramfs" "$wd" "$port" > "$wd.log" 2>&1 < /dev/null & up
grep -E "reusing" "$wd.log"
curl -s -m 60 -X POST -H "Content-Type: application/json" -d '{"command":["cat","/proc/uptime"]}' "http://127.0.0.1:$port/exec"; echo
