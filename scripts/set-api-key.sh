#!/bin/sh
# Update the API key MBA reads on macOS (default variable MBA_ANTHROPIC_API_KEY in ~/.zshenv).
# Usage: ./scripts/set-api-key.sh [VARIABLE_NAME]
# The key is typed hidden, never echoed, never passed as an argument and never written to shell history.
# Do not use ANTHROPIC_API_KEY here: Claude Code would then bill that key instead of your claude.ai login.
set -eu
name=${1:-MBA_ANTHROPIC_API_KEY}
case "$name" in
  [A-Za-z_]*) ;;
  *) echo "Invalid variable name: $name" >&2; exit 1 ;;
esac
if printf '%s' "$name" | grep -q '[^A-Za-z0-9_]'; then echo "Invalid variable name: $name" >&2; exit 1; fi
if [ "$name" = "ANTHROPIC_API_KEY" ]; then
  echo "Refusing ANTHROPIC_API_KEY on macOS: Claude Code would switch to API billing. Use MBA_ANTHROPIC_API_KEY (the default)." >&2
  exit 1
fi
printf 'New value for %s (input hidden, empty = remove): ' "$name"
stty -echo 2>/dev/null || true
IFS= read -r key || key=""
stty echo 2>/dev/null || true
printf '\n'
case "$key" in *"'"*) echo "The key must not contain a single quote." >&2; exit 1 ;; esac
file="$HOME/.zshenv"
touch "$file"
chmod 600 "$file"
tmp=$(mktemp "$HOME/.zshenv.XXXXXX")
grep -v "^export $name=" "$file" > "$tmp" || true
if [ -n "$key" ]; then
  printf "export %s='%s'\n" "$name" "$key" >> "$tmp"
fi
chmod 600 "$tmp"
mv "$tmp" "$file"
unset key
if [ -n "$(sed -n "s/^export $name=.*/x/p" "$file")" ]; then
  echo "Saved $name in ~/.zshenv. Restart MBA from a new terminal (./start.sh) to use it."
else
  echo "Removed $name from ~/.zshenv. Restart MBA to apply."
fi
