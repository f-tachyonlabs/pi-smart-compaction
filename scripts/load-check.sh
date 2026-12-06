#!/usr/bin/env bash
# Load check: start real pi with this package only, and run /smart-compaction in print mode.
#
# Usage: scripts/load-check.sh <repo> <pi command>
#
# pi uses a new empty agent folder, so no other package and no settings of the user load. The key is a dummy value:
# /smart-compaction sends no model request. The check passes when the output has the version line and stderr has no load error.
set -euo pipefail

repo="${1:?usage: scripts/load-check.sh <repo> <pi command>}"
pi="${2:?usage: scripts/load-check.sh <repo> <pi command>}"
repo="$(cd "$repo" && pwd)"
version="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$repo/package.json")"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

timeout_cmd=()
if command -v timeout >/dev/null 2>&1; then
	timeout_cmd=(timeout 120)
elif command -v gtimeout >/dev/null 2>&1; then
	timeout_cmd=(gtimeout 120)
fi

status=0
# The form ${a[@]+"${a[@]}"} gives nothing for an empty array, also with set -u in bash 3.2 (macOS /bin/bash).
PI_CODING_AGENT_DIR="$tmp/agent" ${timeout_cmd[@]+"${timeout_cmd[@]}"} "$pi" -p --no-session -ne -e "$repo" \
	--model anthropic/claude-haiku-5-5 --api-key dummy-no-requests "/smart-compaction" \
	>"$tmp/out.txt" 2>"$tmp/err.txt" || status=$?

fail() {
	echo "load check: FAIL: $1" >&2
	echo "--- stdout" >&2
	cat "$tmp/out.txt" >&2
	echo "--- stderr" >&2
	cat "$tmp/err.txt" >&2
	exit 1
}

[ "$status" -eq 0 ] || fail "pi exited with status $status."
# In print mode, pi sends the stdout writes of extensions to stderr, so that stdout has only the model output.
cat "$tmp/out.txt" "$tmp/err.txt" | grep -q "smart-compaction $version" || fail "the output has no \"smart-compaction $version\"."
if grep -q -e "Extension error" -e "Failed to load" "$tmp/err.txt"; then
	fail "stderr has a load error."
fi
echo "load check: pass (smart-compaction $version, $("$pi" --version 2>/dev/null | head -1))"
