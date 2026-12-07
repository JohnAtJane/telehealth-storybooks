#!/usr/bin/env bash
# Usage: scripts/clean-room.sh [--allow-port-busy] <admin-checkout>
# Installs tsb from a fresh clone into temp dirs and runs `tsb doctor` against a temp admin worktree.
set -euo pipefail

allow_port_busy=0
admin=""
for arg in "$@"; do
  case "$arg" in
    --allow-port-busy) allow_port_busy=1 ;;
    -*) echo "unknown option: $arg" >&2; exit 2 ;;
    *) admin="$arg" ;;
  esac
done
if [ -z "$admin" ] || [ ! -d "$admin/.git" -a ! -f "$admin/.git" ]; then
  echo "usage: $0 [--allow-port-busy] <admin-app-module-federation checkout>" >&2
  exit 2
fi
admin="$(cd "$admin" && pwd)"
repo="$(cd "$(dirname "$0")/.." && pwd)"

pnpm_store="$(cd "$admin" && pnpm store path)"

tmp="$(mktemp -d)"
worktree="$(mktemp -d)/wt"
cleanup() {
  git -C "$admin" worktree remove --force "$worktree" >/dev/null 2>&1 || true
  rm -rf "$tmp" "$(dirname "$worktree")"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$tmp/home" "$tmp/tsb-home" "$tmp/prefix" "$tmp/bin"
printf '#!/bin/sh\nexit 44\n' > "$tmp/bin/security"
chmod +x "$tmp/bin/security"

export HOME="$tmp/home"
export TSB_HOME="$tmp/tsb-home"
export WHEREBY_API_KEY=
export npm_config_prefix="$tmp/prefix"
export npm_config_store_dir="$pnpm_store"
export PATH="$tmp/bin:$tmp/prefix/bin:$PATH"

echo "== clone, install and test tsb"
git clone --quiet "$repo" "$tmp/tsb"
(cd "$tmp/tsb" && npm ci --no-audit --no-fund && npm test && npm link)

echo "== temp admin worktree and dependencies"
git -C "$admin" -c core.hooksPath=/dev/null worktree add --quiet --detach "$worktree" HEAD
(cd "$worktree" && pnpm install --frozen-lockfile --ignore-scripts)

echo "== tsb doctor"
doctor_status=0
output="$(tsb doctor --dir "$worktree")" || doctor_status=$?
echo "$output"

unexpected="$(echo "$output" | grep '^FAIL' || true)"
if [ "$allow_port_busy" = 1 ]; then
  unexpected="$(echo "$unexpected" | grep -v '^FAIL  Port ' || true)"
fi
if [ "$allow_port_busy" = 1 ] && ! echo "$output" | grep -q '^ok    Node >= '; then
  echo "clean-room FAILED: doctor output lacks the Node check line" >&2
  exit 1
fi
if [ -n "$unexpected" ]; then
  echo "clean-room FAILED:" >&2
  echo "$unexpected" >&2
  exit 1
fi
if [ "$doctor_status" -ne 0 ] && [ "$allow_port_busy" != 1 ]; then
  echo "clean-room FAILED: tsb doctor exited $doctor_status" >&2
  exit 1
fi
if ! echo "$output" | grep -q '^warn  Whereby API key'; then
  echo "clean-room FAILED: expected the Whereby key check to warn with an empty environment" >&2
  exit 1
fi
echo "clean-room OK"
