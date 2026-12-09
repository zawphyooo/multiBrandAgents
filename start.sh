#!/bin/sh
# Start MultiBrand Agents on macOS (or any POSIX shell). Usage: ./start.sh   (double-click works if renamed to start.command)
# Opens the single-use sign-in link in your default browser; set MBA_NO_BROWSER=1 to skip that.
set -eu
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 24 or newer is required: https://nodejs.org/" >&2
  exit 1
fi
major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 24 ]; then
  echo "Node.js 24 or newer is required (found $(node --version)): https://nodejs.org/" >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo "Note: git was not found. Planning works without it; implementation runs and the git history panel need git." >&2
fi
if [ "${MBA_NO_BROWSER:-}" != "1" ]; then
  MBA_OPEN_BROWSER=1
  export MBA_OPEN_BROWSER
fi
exec node src/server.js "$@"
