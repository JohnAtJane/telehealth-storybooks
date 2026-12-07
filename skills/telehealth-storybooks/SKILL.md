---
name: telehealth-storybooks
description: Use when you need the telehealth Storybook of your own admin-app-module-federation worktree, for e2e or browser checks, screenshots, design comparison or video-call stories, or need several branches' Storybooks running side by side, and `tsb` is installed.
---

# Telehealth Storybook per worktree (tsb)

`tsb` runs one Storybook and telehealth-remote stack per worktree at `http://<slug>.localhost:9000`, each with its own locked jane-dev Whereby room. This skill is the agent contract in tsb's `AGENTS.md`, plus troubleshooting. When they differ, `AGENTS.md` wins.

Recipes for common jobs are in tsb's `USE-CASES.md`.

`<worktree>` below is your worktree root: `git rev-parse --show-toplevel`.

## Prerequisites

`tsb` on PATH, a Whereby key for `jane-dev`, and `pnpm install` run in the worktree. If any is missing, point the user to the Install section of tsb's README; do not install it yourself.

## Flow

1. `tsb doctor --dir <worktree>`. Fix every `FAIL` before continuing; each prints its fix.
2. `tsb start --detach --dir <worktree>`. It builds, waits until the stack is ready (up to 5 minutes), then exits 0. Give the command a 10-minute timeout. If the stack already runs for this worktree, it prints `tsb: <slug> is already running at <url>` and exits 0.
3. `tsb url --dir <worktree>` prints your Storybook URL. `tsb url --dir <worktree> --story <story-id>` prints a story iframe URL. Story ids are in `<url>/index.json`; list the telehealth ones by title:
   ```bash
   curl -s <url>/index.json | node -pe 'Object.values(JSON.parse(require("fs").readFileSync(0, "utf8")).entries).filter((e) => e.title.startsWith("Telehealth Remote/")).map((e) => e.id + "  " + e.name).join("\n")'
   ```
   If your browser blocks `*.localhost` (Claude in Chrome under some organization policies), use `tsb url --localhost --dir <worktree>` (or `tsb url --localhost --dir <worktree> --story <story-id>`) instead: it prints the same stack's `http://localhost:<port>` URL. Grant camera and microphone to that origin; the browser asks once per stack port. A restart reuses the port while it is free; if something else took it, the stack gets a new port and the browser asks for camera permission again, so always use the URL `tsb url --localhost` prints now. Never use `127.0.0.1:<port>`: the router does not route it.
   In the user's own Chrome, the pre-call page asks for the camera only after its request-access button is pressed, and Chrome shows the prompt only on the tab in front: for several new stacks, press the button on each stack's App story and ask the user to allow each tab in turn. Agents running at once share that Chrome's window and tab group: never touch another agent's tabs, and `gif_creator` allows one recording per group, so skip yours if one is already active.
4. Do the work against that URL only.
5. When finished: `tsb stop --dir <worktree>`. The room is kept for next time.

`tsb ls --json` lists every running stack (`slug`, `url`, `localUrl`, `branch`, `worktreePath`, `roomUrl`). `branch` is `null` for a detached worktree: match your stack by worktree path. Several worktrees, sessions or agents can each run their own stack at once.

## Guardrails

- Use only the URL `tsb url` prints for your worktree. `localhost:8008` and other stacks' URLs serve other branches' code.
- Never run root `pnpm start` while any tsb stack runs: both use port 9000. A tsb router holding 9000 is normal.
- `hostRoomUrl` carries the room key. Never print it, its `roomKey`, or the Whereby API key in output, logs, commits, PRs or screenshots. No step needs it: the App story already joins as host.
- Browser automation uses fake media only. Never a real camera or microphone.
- Stop only a stack you started. If `tsb start` said `already running` and you did not start it earlier, another session owns it: use it, leave it running.
- Never kill processes you did not start. `tsb router stop` stops routing for every stack: only when told.
- `tsb stop --dir <worktree> --purge` deletes the room: only when told.

## Video calls

- Capture the guest `roomUrl` (not secret) into a variable: `GUEST="$(tsb room --dir <worktree> --json | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).roomUrl')"`. Never run `tsb room` without that pipe: its full output includes the secret `hostRoomUrl`.
- The App story ("App (room from STORYBOOK_WHEREBY_ROOM_URL)") opens the pre-call screen as host of your stack's room. Click its Join button (`Join video call`) to enter the call. The first load after a start can take about 65 s (remote compile): wait up to 120 s.
- A second participant opens the same story iframe URL plus `&roomUrl=<encodeURIComponent($GUEST)>` in another browser context. The guest page shows "You're almost there", not "Ready to join?": wait for the `Enter waiting room` button and click it. Rooms are locked: the host tab then shows an admit button (role `button`, name `[missing "en.views.telehealth.call.admit.action" translation]`) that lets the guest in.
- Count participants as `[data-testid="participant-tile"][role="group"]` elements, never `video` elements (there can be more). Names are not unique: the self tile is labelled "Your video".
- The console error "Store does not have a valid reducer" is expected in Storybook. Ignore it.
- Remote assets (`/telehealth-remote/*`, `mf-manifest.json`) load from bare `http://localhost:9000`. The router routes them to the right stack by the page's Origin or Referer, also from a `localhost:<port>` page. This is expected.
- Storybook has no monolith translations, so in-call labels render as keys such as `[missing "en.views.telehealth.call.admit.action" translation]`.
- Playwright: use your own install, for example in a scratch directory `npm init -y && npm i playwright && npx playwright install chromium`. Then:
  ```js
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
  const context = await browser.newContext()
  await context.grantPermissions(['camera', 'microphone'], { origin: '<url>' })
  ```
  Granting camera and microphone to the stack origin is required: without it the host never reaches "Ready to join?". Give each participant its own context.

## Troubleshooting

| Symptom | Do |
|---|---|
| `tsb: command not found` | tsb is not installed. Ask the user; do not fall back to `pnpm start` on your own. |
| doctor `FAIL` on port 9000 | A non-tsb listener (root `pnpm start`) holds it. Ask before stopping it. A tsb router on 9000 is normal: doctor reports it ok. |
| doctor `warn`: Node does not match the admin repo engines | tsb still runs. Mention it; `nvm install 24` (or `nvm use 24`) matches the repo. |
| doctor `warn` on the Whereby key | The stack falls back to the worktree's `.env.local` room, which tsb does not lock. Tell the user. |
| `tsb start` exits 1 | It prints the failure and `tsb: see <log>` (under `~/.tsb/logs/`). Read the log before retrying. |
| Not ready within 5 minutes | It exits 1 and leaves the supervisor running. Read the log, then `tsb stop --dir <worktree>` before retrying. |
| `tsb url` exits 1, or your URL shows an error page listing live stacks | Your stack is not running. Run `tsb start --detach --dir <worktree>` again. |
| `already starting ... waiting for it` | Another `tsb start` holds the slug. It waits for that one; do not start a second. |
| Branch switched in the worktree | `tsb url` and `tsb stop --dir <worktree>` still find the running stack. The next `tsb start` uses a new slug, URL and room. |
| Editing a story file drops the call | Story hot reload remounts the App. Rejoin. |
| Edited a component, nothing re-renders | Component-level HMR does not apply in this Storybook setup, also on plain `pnpm start`. Reload the story tab; a story remount is not enough. |
| `<slug>.localhost` is blocked by the browser or its policy | Use `tsb url --localhost --dir <worktree>`. Do not try `127.0.0.1`. |
| CSS `url()` image answers 421 | Known: its `Referer` is bare `localhost:9000`, so the router cannot tell the stack. Not your code. |
