#!/bin/sh
# Start MultiBrand Agents on macOS (or any POSIX shell). Usage: ./start.sh   (double-click works if renamed to start.command)
set -eu
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 24 or newer is required: https://nodejs.org/" >&2
  exit 1
fi
major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 24 ]; then
  echo "Node.js 24 or newer is required (found $(node --version))." >&2
  exit 1
fi
exec node src/server.js "$@"
