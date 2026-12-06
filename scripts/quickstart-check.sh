#!/usr/bin/env bash
# Quick-start check: run the lines of the README quick start in a new empty agent folder, and measure the time.
#
# Usage: scripts/quickstart-check.sh <pi command>
#
# The script reads the code block under "## Quick start" in README.md. It runs the "pi install" line, then starts a new pi
# process in place of /reload, and runs /smart-compaction in print mode with a dummy key (no model request). The time is
# the time of the commands, not the time of a person who reads the README.
set -euo pipefail

pi="${1:?usage: scripts/quickstart-check.sh <pi command>}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
version="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$repo/package.json")"

block="$(awk '/^## Quick start$/ { s = 1; next } s && /^```/ { if (inb) exit; inb = 1; next } s && inb { print }' "$repo/README.md")"
install_line="$(printf '%s\n' "$block" | grep '^pi install ' || true)"
[ -n "$install_line" ] || { echo "quick start: FAIL: no \"pi install\" line in the quick start of README.md." >&2; exit 1; }
printf '%s\n' "$block" | grep -qx '/reload' || { echo "quick start: FAIL: no /reload line in the quick start of README.md." >&2; exit 1; }
printf '%s\n' "$block" | grep -qx '/smart-compaction' || { echo "quick start: FAIL: no /smart-compaction line in the quick start of README.md." >&2; exit 1; }
source_spec="${install_line#pi install }"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export PI_CODING_AGENT_DIR="$tmp/agent"
now() { python3 -c 'import time; print(time.time())'; }

t0="$(now)"
"$pi" install "$source_spec" >"$tmp/install.txt" 2>&1 || { echo "quick start: FAIL: pi install exited with an error." >&2; cat "$tmp/install.txt" >&2; exit 1; }
t1="$(now)"
# /reload: a new pi process loads the installed package.
status=0
"$pi" -p --no-session --model anthropic/claude-haiku-5-5 --api-key dummy-no-requests "/smart-compaction" >"$tmp/out.txt" 2>"$tmp/err.txt" || status=$?
t2="$(now)"

if [ "$status" -ne 0 ] || ! cat "$tmp/out.txt" "$tmp/err.txt" | grep -q "smart-compaction $version"; then
	echo "quick start: FAIL: /smart-compaction did not show \"smart-compaction $version\" (exit $status)." >&2
	cat "$tmp/out.txt" "$tmp/err.txt" >&2
	exit 1
fi
if grep -q -e "Extension error" -e "Failed to load" "$tmp/err.txt"; then
	echo "quick start: FAIL: stderr has a load error." >&2
	cat "$tmp/err.txt" >&2
	exit 1
fi
python3 -c "import sys; a, b, c = map(float, sys.argv[1:]); print(f'quick start: install {b - a:.1f} s, status {c - b:.1f} s, total {c - a:.1f} s (automated, not a human time)')" "$t0" "$t1" "$t2"
