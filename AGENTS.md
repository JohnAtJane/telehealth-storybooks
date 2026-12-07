# Using tsb from an agent

Instructions for any coding agent working in an admin-app-module-federation worktree.
To make your agent read this in every session, add this line to `~/.claude/CLAUDE.md`
(adjust the path to where you cloned tsb):

```
@~/tools/telehealth-storybooks/AGENTS.md
```

For recipes (parallel agents, video calls, Playwright, making your own skill tsb-aware), see `USE-CASES.md`.

## Running telehealth Storybook (tsb)

Each worktree runs its own isolated Storybook and telehealth-remote stack through `tsb`.
Never run root `pnpm start` while any tsb stack is running: both use port 9000.
A tsb router holding port 9000 is normal, not a conflict.

### Start your stack
1. `tsb doctor --dir <worktree>` - fix every FAIL before continuing.
2. `tsb start --detach --dir <worktree>` - waits until the stack is ready, then exits.
   If it is already running for this worktree, it prints the existing stack and exits 0.
   Unless you started it earlier, it belongs to another session: use it, but do not stop it.
3. `tsb url --dir <worktree>` - prints this worktree's Storybook URL.
   `tsb url --dir <worktree> --story <story-id>` prints a direct story iframe URL.
   Story ids are in `<url>/index.json`. List the telehealth ones by title:
   `curl -s <url>/index.json | node -pe 'Object.values(JSON.parse(require("fs").readFileSync(0, "utf8")).entries).filter((e) => e.title.startsWith("Telehealth Remote/")).map((e) => e.id + "  " + e.name).join("\n")'`

Only use the URL that `tsb url` prints for your worktree. Never use `localhost:8008`
or another stack's URL: those serve other branches' code.

If your browser blocks `*.localhost` (Claude in Chrome under some organization policies),
use `tsb url --localhost --dir <worktree>` or `tsb url --localhost --dir <worktree> --story <story-id>`
instead: it prints this stack's `http://localhost:<port>` URL. It serves the same stack.
Grant camera and microphone to that origin; the browser asks once per stack port. A restart reuses
the port while it is free; if something else took it, the stack gets a new port and the browser
asks for camera permission again. Always use the URL `tsb url --localhost` prints now.
Never use `127.0.0.1:<port>`: the router does not route it.

In the user's own Chrome (Claude in Chrome), the pre-call page asks for the camera only after its
request-access button is pressed, and Chrome shows the prompt only on the tab in front. With several
new stacks, open each stack's App story, press that button, and ask the user to bring each tab to the
front and click Allow. Check with `navigator.permissions.query` until both read `granted`.
Agents running at once in one Chrome share its window and tab group:
- Every tab listing shows the other agents' tabs, including their guest `roomUrl`. Never use, copy or close them.
- `resize_window` resizes the shared window. `gif_creator` allows one recording per tab group:
  if one is already active, it belongs to another agent. Never stop or export it.
- They also share the one real camera, so a live preview can go black. Never assert on live video there.

### Video calls
- Capture the guest `roomUrl` (not secret) into a variable:
  `GUEST="$(tsb room --dir <worktree> --json | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).roomUrl')"`.
  Never run `tsb room` without that pipe: its full output includes the secret `hostRoomUrl`.
- The App story ("App (room from STORYBOOK_WHEREBY_ROOM_URL)") opens the pre-call screen
  as host of your stack's room. Click its Join button (`Join video call`) to enter the call.
  The first load after a start can take about 65 s (remote compile): wait up to 120 s for it.
- A second participant opens the same story iframe URL with `&roomUrl=<encodeURIComponent($GUEST)>`
  in another browser context. The guest page shows "You're almost there", not "Ready to join?":
  wait for the `Enter waiting room` button and click it. Rooms are locked: the host tab
  then shows an admit button (role `button`, name `[missing "en.views.telehealth.call.admit.action" translation]`) that lets the guest in.
- Count participants as `[data-testid="participant-tile"][role="group"]` elements, never `video`
  elements (there can be more). Names are not unique: the self tile is labelled "Your video".
- Storybook has no monolith translations, so in-call labels render as keys such as
  `[missing "en.views.telehealth.call.admit.action" translation]`.
- `hostRoomUrl` contains a room key. Never print it or its `roomKey` in output, logs, commits,
  PRs or screenshots. No step needs it: the App story already joins as host.
- In browser automation, use fake media only. With Playwright (your own install, for example
  `npm i playwright && npx playwright install chromium` in a scratch directory):
  launch Chromium with `args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']`
  and grant the context `['camera', 'microphone']` for your stack's origin.
  Never use a real camera or microphone.
- Granting `['camera', 'microphone']` to the stack origin is required: without it the host
  never reaches "Ready to join?".
- The console error "Store does not have a valid reducer" is expected in Storybook. Ignore it.
- Remote assets (`/telehealth-remote/*`, `mf-manifest.json`) load from bare `http://localhost:9000`.
  The router routes them to the right stack by the page's Origin or Referer, also from a
  `localhost:<port>` page. This is expected.

### Inspect and stop
- `tsb ls --json` lists every running stack (`slug`, `url`, `localUrl`, `branch`, `worktreePath`, `roomUrl`).
  `branch` is `null` for a detached worktree: match your stack by `worktreePath`, not branch.
- When you are finished: `tsb stop --dir <worktree>`. This keeps the room for next time.
- Only use `tsb stop --dir <worktree> --purge` when told to: it deletes the room.
- Only stop your own stack. Never kill processes or stop stacks you did not start.
- Only use `tsb router stop` when told to: it stops routing for every stack.

### If something fails
- A doctor `warn` about the Whereby key means the stack uses the worktree's `.env.local` room, which tsb does not lock.
- An error page at your URL means your stack is not running: run `tsb start --detach` again.
- A start failure prints a log path under `~/.tsb/logs/`. Read it before retrying.
- Port 9000 busy: only a non-tsb listener (root `pnpm start`) is a conflict. Ask before stopping it.
  A tsb router on 9000 is normal and `tsb doctor` reports it ok.
- Edited a component and the story does not change: reload the story tab. Component-level HMR
  does not apply in this Storybook setup, even with plain `pnpm start`.
