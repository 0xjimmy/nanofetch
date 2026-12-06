#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
if path=$(git config --get core.hooksPath); then
  if [[ "$path" == ".githooks" ]]; then exit 0; fi
  echo "Git uses $path. Call .githooks/pre-commit from your existing pre-commit hook." >&2
  exit 1
fi
dir=$(git rev-parse --git-path hooks)
mkdir -p "$dir"
hook="$dir/pre-commit"
# A shared hooks directory can serve worktrees on different branches.
shim='#!/bin/sh
if test -x .githooks/pre-commit; then exec .githooks/pre-commit "$@"; fi'
if [[ -e "$hook" || -L "$hook" ]]; then
  if [[ -x "$hook" ]] && cmp -s "$hook" <(printf '%s\n' "$shim"); then exit 0; fi
  echo "Git already has a pre-commit hook. Add a call to .githooks/pre-commit there." >&2
  exit 1
fi
temp=$(mktemp "$dir/nanofetch-pre-commit.XXXXXXXX")
trap 'rm -f -- "$temp"' EXIT
printf '%s\n' "$shim" > "$temp"
chmod +x "$temp"
ln "$temp" "$hook"
echo "Installed the NanoFetch pre-commit hook."
