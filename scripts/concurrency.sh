#!/usr/bin/env bash
# Usage: scripts/concurrency.sh <admin-checkout> [<commit>] [-- concurrency.mts args...]
# Five temp detached admin worktrees with a marker patch, tsb linked into a temp npm prefix,
# then scripts/concurrency.mts. Everything it created is removed on exit, also on failure.
set -euo pipefail

admin="${1:?usage: $0 <admin-checkout> [<commit>] [-- driver args...]}"
shift
commit="main"
if [ $# -gt 0 ] && [ "$1" != "--" ]; then commit="$1"; shift; fi
[ "${1:-}" = "--" ] && shift
admin="$(cd "$admin" && pwd)"
repo="$(cd "$(dirname "$0")/.." && pwd)"

# The tsb-e2e. prefix is what redactEvidence strips from evidence.
root="$(mktemp -d -t tsb-e2e)"
router_before="free"
if lsof -nP -iTCP:9000 -sTCP:LISTEN >/dev/null 2>&1; then router_before="busy"; fi
worktrees=()
router_watcher=""

router_pid() {
  { curl -fsS --max-time 2 "http://127.0.0.1:9000/__tsb/health" 2>/dev/null || true; } | node -e '
    let body = ""
    process.stdin.on("data", (chunk) => (body += chunk)).on("end", () => {
      try { const pid = JSON.parse(body).pid; if (Number.isInteger(pid)) console.log(pid) } catch {}
    })'
}

# Records the pid of the first router seen after a free start, so cleanup never stops a later one.
watch_router_start() {
  while [ ! -s "$root/router-started.pid" ]; do
    pid="$(router_pid)"
    if [ -n "$pid" ]; then echo "$pid" > "$root/router-started.pid"; else sleep 1; fi
  done
}

owned_slugs() {
  node -e '
    const fs = require("fs"), path = require("path"), os = require("os")
    const home = process.env.TSB_HOME || path.join(os.homedir(), ".tsb")
    const root = fs.realpathSync(process.argv[1])
    const slugs = new Set()
    for (const dir of ["stacks", "rooms"]) {
      let names = []
      try { names = fs.readdirSync(path.join(home, dir)) } catch {}
      for (const name of names.filter((n) => n.endsWith(".json"))) {
        try {
          const record = JSON.parse(fs.readFileSync(path.join(home, dir, name), "utf8"))
          if (record.worktreePath && path.resolve(record.worktreePath).startsWith(root)) slugs.add(record.slug)
        } catch {}
      }
    }
    console.log([...slugs].join("\n"))
  ' "$root"
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +eu
  for wt in "${worktrees[@]}"; do
    if [ -n "$(owned_slugs)" ]; then tsb stop --dir "$wt" --purge 2>/dev/null && echo "cleanup: tsb stop --dir $wt --purge"; fi
  done
  for slug in $(owned_slugs); do
    echo "cleanup: tsb stop $slug --purge"
    tsb stop "$slug" --purge
  done
  [ -n "$router_watcher" ] && kill "$router_watcher" 2>/dev/null
  sleep 5
  started_pid="$(cat "$root/router-started.pid" 2>/dev/null)"
  if [ "$router_before" = "free" ] && [ -n "$started_pid" ] && [ "$(tsb ls --json)" = "[]" ] && [ "$(router_pid)" = "$started_pid" ]; then
    echo "cleanup: stopping the router this run started (pid $started_pid)"
    tsb router stop
  elif [ "$router_before" = "free" ] && [ -n "$(router_pid)" ]; then
    echo "cleanup: leaving the router running: stacks remain or it is not the one this run started"
  fi
  for wt in "${worktrees[@]}"; do
    git -C "$admin" worktree remove --force "$wt" || { sleep 5; git -C "$admin" worktree remove --force "$wt"; }
  done
  if [ -n "${TSB_CONC_KEEP_LOGS:-}" ]; then cp -R "$root/logs/." "$TSB_CONC_KEEP_LOGS/"; fi
  rm -rf "$root"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export npm_config_prefix="$root/npm-prefix"
export PATH="$root/npm-prefix/bin:$PATH"
(cd "$repo" && npm link --no-audit --no-fund >/dev/null)
command -v tsb

for n in 1 2 3 4 5; do
  wt="$root/wt-c$n"
  git -C "$admin" -c core.hooksPath=/dev/null worktree add --quiet --detach "$wt" "$commit"
  worktrees+=("$wt")
  node -e '
    const fs = require("fs")
    const [wt, n] = process.argv.slice(1)
    const marker = `TSB-CONC-${n}`
    const storyFile = `${wt}/tools/storybook-host/modules/telehealth/App.stories.tsx`
    const anchor = "  name: \x27App (room from STORYBOOK_WHEREBY_ROOM_URL)\x27,\n  args: { breakoutSessions: false },\n"
    const story = fs.readFileSync(storyFile, "utf8")
    if (!story.includes(anchor)) throw new Error("App story anchor not found")
    const decorator = `  decorators: [(Story) => (<><div id="tsb-e2e-marker" style={{ position: \x27fixed\x27, top: 0, right: 0, zIndex: 99999, background: \x27yellow\x27, padding: 4, font: \x27bold 14px monospace\x27 }}>${marker}</div><Story /></>)],\n`
    fs.writeFileSync(storyFile, story.replace(anchor, anchor.replace(")\x27,", `) ${marker}\x27,`) + decorator))
    const pkgFile = `${wt}/remotes/telehealth-remote/package.json`
    const pkg = fs.readFileSync(pkgFile, "utf8")
    fs.writeFileSync(pkgFile, pkg.replace(/"version": "([^"]+)"/, (_, version) => `"version": "${version}-tsb-conc-${n}"`))
  ' "$wt" "$n"
  git -C "$wt" status --short
  (cd "$wt" && HUSKY=0 pnpm install --frozen-lockfile --reporter=silent)
done

mkdir -p "$root/logs"
if [ "$router_before" = "free" ]; then
  watch_router_start &
  router_watcher=$!
fi
(cd "$repo" && node scripts/concurrency.mts --logs "$root/logs" --worktrees "${worktrees[@]}" "$@")
