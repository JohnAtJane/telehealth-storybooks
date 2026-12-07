# tsb

`tsb` runs the telehealth Storybook of any number of `admin-app-module-federation` git worktrees in parallel. Each worktree gets a stable URL, `http://<slug>.localhost:9000`, its own Storybook and telehealth-remote dev servers, and its own locked Whereby room on the `jane-dev` account. You can review several branches side by side, or let several coding agents test their own branches at once, without one stack serving another's code or call. It starts only local dev servers and changes nothing in the repo.

## Prerequisites

- macOS (the Keychain is optional; on Linux use `WHEREBY_API_KEY`). Windows is not supported (POSIX process groups).
- Node 24 (tsb itself needs >= 22.18; the admin repo wants Node 24)
- pnpm, at the major the admin repo pins in `packageManager`
- An `admin-app-module-federation` clone, with `pnpm install` run in each worktree you start

## Install

Clone tsb anywhere, for example `~/tools/telehealth-storybooks`; `<path to your tsb clone>` below means that directory:

```bash
git clone git@github.com:JohnAtJane/telehealth-storybooks.git <path to your tsb clone>
cd <path to your tsb clone>
npm ci
npm link
```

Store the Whereby API key of the `jane-dev` Whereby account in the macOS Keychain:

```bash
security add-generic-password -s tsb-whereby -a "$USER" -w <key>
```

Or export `WHEREBY_API_KEY` instead (it takes precedence, and is the option on Linux). With no key, tsb warns and falls back to the worktree's own `.env.local` room, which tsb does not lock.

Upgrading: stop all stacks (`tsb ls`, then `tsb stop <slug>` for each) before you pull or reinstall. A running supervisor keeps the old code.

## First run

From any admin worktree:

```bash
tsb doctor
```

It prints `ok`, `warn` or `FAIL` per check (Node, pnpm, the worktree, dependencies, `*.localhost` DNS, the router port and the Whereby key), with a fix for each one that is not ok, and exits 1 if a `FAIL` check is not ok. `tsb start` runs the same `FAIL` checks first and aborts if any fail.

## Daily use

### One worktree

```bash
cd <worktree>
tsb start
```

It builds the dependency packages, starts the dev servers and prints `tsb: <slug> is ready at http://<slug>.localhost:9000 and http://localhost:<port>`. Open the first URL; the second is for [browsers that block `*.localhost`](#browsers-that-block-localhost). Ctrl-C stops the stack and keeps its room.

### Several worktrees or sessions in parallel

Run `tsb start` in each worktree, each in its own terminal, or `tsb start --detach` to run it in the background. Every worktree gets its own slug (branch name plus a hash of the worktree path), URL, ports and room. `tsb ls` shows them all:

```
SLUG           BRANCH  URL                                  ROOM                                     UPTIME
feat-a-1a2b3c  feat/a  http://feat-a-1a2b3c.localhost:9000  /tsb-1a2b3c-feat-a0f8a3c2e-5b1d-4c7e-9a~  12m
```

Stop one with `tsb stop <slug>`, or `tsb stop` from inside its worktree.

### Commands

| Command | What it does |
|---|---|
| `tsb start [--dir <path>]` | Run the stack of the worktree containing `<path>` (default: current directory) in the foreground. Ctrl-C stops it. |
| `tsb start --detach [--dir <path>]` | Run it in the background and exit once it is ready. See [Agent mode](#agent-mode). |
| `tsb url [<slug> \| --dir <path>] [--localhost] [--story <id>]` | Print only the URL of the stack named by slug, or of the worktree's stack, or with `--story` its story iframe URL `<url>/iframe.html?id=<id>&viewMode=story`. `--localhost` prints its `http://localhost:<port>` URL instead (see [Browsers that block `*.localhost`](#browsers-that-block-localhost)). Exits 1 if there is no such running stack. |
| `tsb doctor [--dir <path>]` | Check Node, pnpm, the worktree, dependencies, `*.localhost` DNS, the router port and the Whereby key. Exits 1 if a `FAIL` check is not ok. |
| `tsb ls [--json]` | List running stacks: `SLUG  BRANCH  URL  ROOM  UPTIME`, or JSON (see below). |
| `tsb stop [<slug> \| --dir <path>] [--purge]` | Stop the stack named by slug, or the stack of the worktree containing `<path>` (default: current directory), including one that is still starting. SIGTERMs its supervisor, only after checking its pid still has the start time tsb recorded (a reused pid is never signalled), then waits up to 30s for it to exit (exit 1 if it has not). `--purge` also deletes its Whereby room and forgets its ports, even if the stack is not running. |
| `tsb room [<slug> \| --dir <path>] [--json]` | Print the guest and host room URLs of the stack named by slug, or of the worktree containing `<path>` (default: current directory), or JSON (see below). Works whether or not the stack is running. |
| `tsb gc` | Delete rooms whose worktree is no longer a git worktree, or whose worktree has since switched to another branch, and print their slugs. Also SIGKILLs dev servers left running by a killed supervisor (only process groups whose working directories are inside that stack's worktree), including helpers they detached into their own process group, such as the Module Federation DTS types broker on port 16322. A helper that a process outside the stack still connects to (the broker is one per machine, so another stack may be using it) is left running and retried on the next `tsb gc` or `tsb start`. Removes slug locks whose owner pid is dead, and the remembered ports of stale worktrees. `tsb start` does the same before it starts. |
| `tsb router stop` | Stop the shared router on port 9000: SIGTERM the pid its `/__tsb/health` reports, only if `~/.tsb/router.pid` names the same pid. |
| `tsb launch-config [--dir <path>]` | Add a `tsb-<slug>` entry to the main checkout's `.claude/launch.json` so Claude Code can start the stack. Refuses unless that file is gitignored, and never overwrites invalid JSON. |

Unknown commands or missing arguments print usage and exit 2.

`--dir` resolves the git worktree containing `<path>` and the slug that `tsb start` would give it. If the worktree switched branches since its stack started, `tsb url` and `tsb stop --dir <path>` still find that stack by its worktree path.

### Browsers that block `*.localhost`

Some browsers cannot open `http://<slug>.localhost:9000`, for example Claude in Chrome under an organization policy that blocks `*.localhost` but allows `http://localhost:<port>`. Every stack is also reachable at `http://localhost:<port>`, its own Storybook dev server:

```bash
tsb url --localhost --dir <worktree>
tsb url --localhost --dir <worktree> --story <story-id>
```

Both URLs work at the same time and serve the same stack. The page still loads the remote from `http://localhost:9000/telehealth-remote/...`; the router sends those requests to the stack whose Storybook port is in their `Origin` (or, only when there is no `Origin`, their `Referer`). A stack keeps its ports across restarts (they are remembered in `~/.tsb/ports/<slug>.json`, and reused while they are free), so the browser asks for camera and microphone permission once per stack port, not on every restart. `127.0.0.1:<port>` is not an alternative: the router never routes requests from it.

In a browser you drive by hand or through an extension, such as Claude in Chrome, Chrome shows the camera prompt only on the tab in front, and the pre-call page asks only after its request-access button is pressed. Allow each new stack's tab in turn. Agents that share one Chrome also share its window and tab group, so one window resize or GIF recording affects them all.

### Port 9000 conflict with `pnpm start`

The admin repo's root `pnpm start` also serves on port 9000. Run it or tsb, never both: stop `pnpm start` first. `tsb doctor` and `tsb start` fail fast if 9000 is held by anything other than a healthy tsb router. Do not move tsb to another port: Storybook loads remotes from `http://localhost:9000`, so the page would load whatever serves 9000, such as another checkout's remote.

## Using tsb from an agent

Recipes for common jobs are in [USE-CASES.md](USE-CASES.md).

[AGENTS.md](AGENTS.md) is the contract for coding agents: start with `tsb start --detach`, read the URL with `tsb url`, never use another stack's URL, keep the host room key secret, use fake media only, and stop only your own stack. To have Claude Code read it in every session, add this line to `~/.claude/CLAUDE.md` (for example `@~/tools/telehealth-storybooks/AGENTS.md`):

```
@<path to your tsb clone>/AGENTS.md
```

The same contract also ships as a Claude Code skill, with troubleshooting. Install it with a symlink, so it updates with your clone:

```bash
ln -s <path to your tsb clone>/skills/telehealth-storybooks ~/.claude/skills/telehealth-storybooks
```

### Agent mode

`tsb start --detach` checks the `FAIL` doctor checks, then starts the supervisor in its own session with its output appended to `~/.tsb/logs/<slug>.log` (directory `0700`, file `0600`, moved to `<slug>.log.1` once it reaches 5 MB). It waits until the supervisor reports ready in `~/.tsb/status/<slug>.json`, the stack file exists and the router answers `/__tsb/health`, then prints the same `tsb: <slug> is ready at <url>` line as `tsb start`, plus the supervisor pid and log path, and exits 0. The supervisor keeps running after the command exits.

- Already running for this worktree: prints `tsb: <slug> is already running at <url>` and exits 0. Already starting (another `tsb start` holds the slug): waits for that one instead of starting a second.
- Startup fails: prints the supervisor's failure line and `tsb: see <log>`, exits 1.
- Not ready within 5 minutes: exits 1 and leaves the supervisor running; `tsb stop --dir <path>` stops it.
- Ctrl-C (or SIGTERM, SIGHUP) while waiting: the stack never became ready, so tsb SIGTERMs the supervisor it started, waits for it to exit, and exits 130. A supervisor it only waited on (started by someone else) is left running.

The status file holds `slug`, `worktreePath`, `url`, `supervisorPid`, `supervisorStartedAt`, `state` (`starting`, `ready` or `failed`), `reason` and `exitCode` (failed only) and `updatedAt`. A `failed` status stays until the next start; a stopped stack removes its status.

### JSON output

The keys below are stable; new keys may be added.

`tsb ls --json` prints an array, `[]` when nothing runs:

```json
[
  {
    "slug": "feat-a-1a2b3c",
    "url": "http://feat-a-1a2b3c.localhost:9000",
    "localUrl": "http://localhost:53124",
    "branch": "feat/a",
    "worktreePath": "/path/to/worktree",
    "roomUrl": "https://jane-dev.whereby.com/tsb-1a2b3c-feat-a...",
    "supervisorPid": 12345,
    "startedAt": "2026-12-06T10:00:00.000Z"
  }
]
```

`localUrl` is the stack's `http://localhost:<port>` URL. `branch` is `null` on a detached HEAD and `roomUrl` is `null` without a tsb room.

`tsb room --dir <path> --json` (or `tsb room <slug> --json`) prints:

```json
{
  "slug": "feat-a-1a2b3c",
  "worktreePath": "/path/to/worktree",
  "roomUrl": "https://jane-dev.whereby.com/tsb-1a2b3c-feat-a...",
  "hostRoomUrl": "https://jane-dev.whereby.com/tsb-1a2b3c-feat-a...?roomKey=...",
  "endDate": "2026-12-20T10:00:00.000Z"
}
```

`hostRoomUrl` is a secret: its `roomKey` makes anyone who opens it the room host. Never put it in logs, commits, PRs or screenshots. `roomUrl` is the guest URL.

`TSB_PORT` and `TSB_HOME` override the router port and state directory (`~/.tsb`). They exist for tests only: `tsb start` refuses any `TSB_PORT` other than 9000 unless `TSB_ALLOW_TEST_PORT=1` is also set.

## Rooms

Each worktree gets its own Whereby room on `jane-dev`. tsb passes the host URL to Storybook as `STORYBOOK_WHEREBY_ROOM_URL`, so the App story joins as host.

- **Locked**, as in production: a guest on `roomUrl` knocks and waits until the host tab admits them.
- **Sticky per worktree:** stopping a stack keeps its room, so the URL, room and camera permission survive restarts.
- **14 days:** a room is created with an end date 14 days out, and replaced once that is less than 24 hours away.
- **Ownership proof:** the team shares the `jane-dev` org, so tsb reuses or deletes a meeting only after matching it against Whereby ([below](#ownership-proof)).
- **gc:** `tsb gc`, and every `tsb start`, deletes the rooms of removed worktrees and switched branches.
- **purge:** `tsb stop <slug> --purge` deletes a room on demand.

### Room lifecycle

| Event | Action |
|---|---|
| First `tsb start` in a worktree | `POST /v1/meetings` with `roomNamePrefix: "tsb-<hash>-<name>"` (the slug's 6-hex hash first, then its name part, cut to 39 characters so the hash always survives; the name part is the normalised branch name, or the worktree basename on a detached HEAD; Whereby appends a UUID directly), `roomMode: "group"`, `isLocked: true`, `endDate: now + 14d`, `fields: ["hostRoomUrl"]`. Rooms are locked, as in production: a guest on `roomUrl` knocks and waits until the host (`hostRoomUrl`, which the App story uses) admits them. Cached in `~/.tsb/rooms/<slug>.json` with `locked: true`. |
| Later `tsb start` | Reuse if the record says `locked: true`, its `hostRoomUrl` is on `jane-dev.whereby.com`, `endDate` is more than 24h away and the record matches Whereby's meeting (see below). A room Whereby no longer knows (404) or that expires within 24h is replaced. A record that does not match is not this worktree's room: it is moved to `<slug>.json.<timestamp>.bad` (never overwriting an earlier one) with a warning and a new room is created, nothing deleted. A room cached without the `locked: true` marker is deleted once it matches and replaced by a locked one (set aside instead if it does not match); if that delete fails, `tsb start` keeps the cache and falls back to the worktree's own `.env.local` room, which tsb does not lock. A host can still unlock a room from inside the call; Whereby's API does not report the lock, so tsb cannot detect it. |
| Ctrl-C / `tsb stop` | Room kept, so URL, room and permissions survive restarts. |
| `tsb stop <slug> --purge` | `DELETE /v1/meetings/{id}`, remove cache. |
| Worktree removed (`git worktree remove`) | Next `tsb start` or `tsb gc` deletes rooms whose cached `worktreePath` is no longer a git worktree (no `.git` entry). Leftover cache directories do not keep a room alive; if git cannot answer, the room is kept. |
| Branch switched in a live worktree | The slug follows the branch, so the old slug's room is no longer used. Next `tsb start` or `tsb gc` deletes a room whose worktree is alive but whose slug is neither the worktree's current slug nor held by a running stack or slug lock. If git cannot report the branch (error or timeout), the room is kept. |
| Orphan anyway (cache lost, crash) | `endDate` backstop: room expires within 14 days. |
| Malformed `~/.tsb/rooms/<slug>.json` | Next `tsb start` of that slug (gc skips it) deletes the meeting it names only if the file still has `meetingId`, `roomUrl` and `hostRoomUrl` and the record matches Whereby's meeting (see below); it drops the file if Whereby no longer knows the meeting, and otherwise moves it to `<slug>.json.<timestamp>.bad` (never overwriting an earlier one) with one warning and creates a new room. If Whereby fails transiently, the file is kept and that run falls back to the worktree's own `.env.local` room. |

### Ownership proof

The jane-dev Whereby org is shared by the team, and two teammates on the same long branch could get the same name prefix. tsb therefore reuses or deletes a meeting only when the record matches Whereby's meeting. A record filed under another slug than its file name, or with a meeting id that is not a plain id, fails without a lookup. Otherwise, before every reuse and every delete (purge, gc, replacing an unlocked room, retiring a malformed file), tsb runs `GET /v1/meetings/{id}?fields=hostRoomUrl`. A 404 means the meeting is gone, and nothing is deleted. A 200 matches only if all of these hold:

- The recorded `roomUrl` equals Whereby's exactly.
- Both `hostRoomUrl`s carry a `roomKey` JWT whose payload is a plain object naming the recorded meeting id, and whose claims other than `iat` are equal at every level. Whereby mints the JWT afresh on every request, so its issue time and signature always differ. Keys are compared in memory and never logged; Whereby error bodies are redacted.
- The room path is exactly `/<prefix><UUID v4>` for this slug's prefix, either the current hash-first one or the older `tsb-<slug>` one.

Without a match, `tsb stop --purge` refuses and names the cache file to remove by hand, `tsb gc` reports the same refusal (and skips a record filed under another slug), and `tsb start` sets the record aside.

## How it works

One router on `127.0.0.1:9000` fronts every stack. A page on `http://<slug>.localhost:9000` is routed by its subdomain. Storybook loads the remote from the bare `http://localhost:9000/telehealth-remote/...`, and those requests are routed by their `Origin` or `Referer`, which still names the slug. A page on `http://localhost:<port>` is served by that stack's Storybook dev server directly, and its remote requests are routed by the Storybook port in their `Origin` or `Referer`. A present `Origin` is final: the `Referer` is used only when there is no `Origin`. Each stack's dev servers listen on `127.0.0.1` ports that stay the same across restarts while they are free, and each stack joins its own locked room.

```mermaid
flowchart LR
  subgraph browser["Browser"]
    tabA["Tab: feat-a-1a2b3c.localhost:9000"]
    tabB["Tab: feat-b-4d5e6f.localhost:9000"]
    tabL["Tab: localhost:#lt;port of Storybook B#gt;"]
  end
  router["tsb router on 127.0.0.1:9000<br/>routes by subdomain, Origin or Referer"]
  subgraph stackA["Stack of worktree A"]
    sbA["Storybook on 127.0.0.1, free port"]
    rmA["telehealth remote on 127.0.0.1, free port"]
  end
  subgraph stackB["Stack of worktree B"]
    sbB["Storybook on 127.0.0.1, free port"]
    rmB["telehealth remote on 127.0.0.1, free port"]
  end
  roomA[("Locked jane-dev room A")]
  roomB[("Locked jane-dev room B")]
  tabA --> router
  tabB --> router
  tabL -->|page| sbB
  tabL -->|"/telehealth-remote/*"| router
  router --> sbA
  router --> rmA
  router --> sbB
  router --> rmB
  stackA -.-> roomA
  stackB -.-> roomB
```

What `tsb start` does, in order:

```mermaid
sequenceDiagram
  actor user as You or an agent
  participant cli as tsb start
  participant sup as Supervisor
  participant router as Router on 127.0.0.1:9000
  participant whereby as Whereby API
  participant servers as Dev servers
  user->>cli: tsb start, optionally with --detach
  cli->>cli: Doctor FAIL checks
  cli->>sup: Run the supervisor (in its own session with --detach)
  sup->>sup: Claim the slug lock
  sup->>sup: Stop orphaned dev servers, gc stale rooms
  sup->>router: Ensure the router runs
  sup->>sup: Build the dependency packages
  sup->>whereby: Ensure the room: reuse it with ownership proof, or create it
  whereby-->>sup: Locked room
  sup->>servers: Start Storybook and the remote on their remembered 127.0.0.1 ports, or free ones
  sup->>servers: Probe mf-manifest.json and index.json
  sup->>sup: Write the stack and status files
  sup-->>cli: Ready
  cli-->>user: tsb: #lt;slug#gt; is ready at #lt;url#gt; and #lt;localhost url#gt;
```

## Dev-server-only guard

tsb only fronts local dev servers it started itself:

- The router listens on `127.0.0.1` and proxies only to `127.0.0.1:<port>` of live tsb stacks. A remembered port never routes anything: only the ports of a live stack do.
- A stack becomes routable only after its dev servers pass a probe (the remote's `mf-manifest.json` and Storybook's `index.json`).
- It only spawns `pnpm dev` and `pnpm exec storybook dev`, with `NODE_ENV=development`, and refuses to start if `NODE_ENV=production` is set.
- Both dev servers listen on `127.0.0.1` only (`--host 127.0.0.1`), so the Storybook preview and its host room URL never reach the LAN. The remote runs with `--config src/remoteDevServer.cjs` from tsb, which loads the remote's own `rspack.config.js` unchanged except for pointing the HMR client at the page's hostname, because webpack-dev-server refuses HMR sockets whose `Host` differs from the page `Origin`.
- Rooms are only accepted on `jane-dev.whereby.com`; any other room is deleted and `tsb start` aborts.
- It builds only the dependency packages of the two dev targets (`pnpm turbo run build --filter=telehealth-remote^... --filter=storybook-host^...`), as `pnpm start` does. It never deploys, publishes or pushes, and writes no tracked repo files.

## Troubleshooting and gotchas

- **Port 9000 busy:** the reverse proxy of the repo's root `pnpm start` holds it. Run one or the other, never both.
- **A start fails:** it prints the failure and `tsb: see <log>`. The full output is in `~/.tsb/logs/<slug>.log`.
- **Error page on port 9000:** a request to `localhost:9000` with no `Origin` or `Referer` (for example typed into the address bar) shows an error page listing live stacks and both of their URLs, never another worktree's code. The same page at your slug URL means your stack is not running.
- **Camera and microphone permission** is per origin, so each slug URL, and each stack's `localhost:<port>` URL, asks once. Rooms and ports are sticky, so it will not ask again on restart. If a remembered port was taken while the stack was stopped, the stack gets a new port and the browser asks again.
- **CSS `url()` images may answer 421:** they are requested with the stylesheet's bare `localhost:9000` URL as `Referer`, so the router cannot tell which stack they belong to.
- **DTS helpers bind 127.0.0.1, so live type sync is off:** tsb preloads `src/loopbackListen.cjs` through `NODE_OPTIONS` into the remote's processes only. Any server there that names no host, such as the Module Federation DTS types broker on port 16322 and the per-remote types server, binds `127.0.0.1` instead of every interface. The DTS publisher dials the broker at the machine's LAN IPv4 address, so it cannot connect. A tsb stack runs no other remote that would consume those types, so Storybook is unaffected.
- **Component edits do not re-render:** the remote applies the hot update, but React Refresh does not re-render across the Module Federation boundary. This is pre-existing admin behaviour; plain `pnpm start` behaves the same.
- **Story edits drop the call:** a story file hot-reloads in about a second, but it remounts the App, so that tab leaves its call. Other stacks are not affected.
- **Safari is untested.**
- **Upgrading:** stop all stacks first; a running supervisor keeps the old code.

To prove an install works on a machine that is not yours, run `scripts/clean-room.sh <admin-checkout>`. It installs tsb from a fresh clone into temp dirs (temp `HOME`, `TSB_HOME` and npm prefix), adds a detached temp admin worktree, and expects every `FAIL` doctor check to pass. Add `--allow-port-busy` when a live stack already holds port 9000. It reuses your local pnpm store: it adds content and never prunes.

## Uninstall

```bash
tsb ls                       # every running stack
tsb stop <slug> --purge      # for each stack, and for each slug in ~/.tsb/rooms: stops it and deletes its room
tsb gc                       # deletes rooms of removed worktrees, stops orphaned dev servers
tsb router stop
rm ~/.claude/skills/telehealth-storybooks   # if you installed the skill
npm unlink -g tsb
rm -rf ~/.tsb
```

Also remove the `AGENTS.md` line from `~/.claude/CLAUDE.md` if you added it. Run `rm -rf ~/.tsb` last: it holds the only record of your rooms, so a room still listed there is left to expire on its own within 14 days.
