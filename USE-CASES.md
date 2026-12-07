# tsb use cases

Recipes for agents and scripts. `AGENTS.md` holds the rules: read it first. When this file and `AGENTS.md` differ, `AGENTS.md` wins.

`<worktree>` is your worktree root (`git rev-parse --show-toplevel`). Every recipe starts with `tsb start --detach --dir <worktree>` and uses only the URL `tsb url` prints for that worktree.

## When to use tsb

Use it when you need the telehealth Storybook of your own branch:
- Browser checks, e2e runs, screenshots or design comparisons of `telehealth-remote` stories.
- Video-call stories, including a second participant.
- Several branches, sessions or agents at once, each on its own code and Whereby room.

Don't use it for:
- Other remotes. A stack serves only `telehealth-remote`; use root `pnpm start` (port 8008) when no tsb stack runs.
- Flows that need the monolith or a backend that MSW doesn't mock.
- Real network drops between participants. Simulate them in your own Playwright context instead (`context.setOffline`).

## 1. Check your branch in a browser

1. `tsb url --dir <worktree> --story <story-id>` prints the story iframe URL. Story ids are in `<url>/index.json`.
2. Open it, act, assert.
3. To prove the page serves your branch, assert on a string or behavior that only your diff adds.
4. After editing a component, reload the tab: component-level HMR doesn't apply.

## 2. Run several agents in parallel

One worktree, one stack, one agent. Before dispatching, the coordinating session does the steps that need the user, once:
1. Start every stack: `tsb start --detach --dir <worktree>` per worktree.
2. In a real Chrome, grant camera and microphone per stack origin (`tsb url --localhost --dir <worktree>`), as `AGENTS.md` describes. Each port asks once.
3. Give each agent its worktree path. It resolves its own URL with `tsb url`.

While they run:
- Stacks, ports and rooms are isolated. The machine is not: the real camera, the shared Chrome window and tab group, and system-wide tools such as a screen reader are shared. Serialize those (for example with a `mkdir` lock) or use fake media in Playwright.
- Each agent stops only its own stack.

## 3. Compare a story with a design

1. Open the story URL, resize to the design frame's width, and screenshot.
2. Storybook has no monolith translations, so labels render as `[missing "en.views.…" translation]`. Resolve keys against the English copy before calling copy a mismatch.

## 4. Two-person video call

1. Host: open the App story ("App (room from STORYBOOK_WHEREBY_ROOM_URL)"), wait for "Ready to join?", click `Join video call`. The first load after a start can take about 65 s.
2. Guest: capture the keyless guest URL with the `GUEST=` form in `AGENTS.md`, then open the same story URL with `&roomUrl=<encodeURIComponent($GUEST)>` in another browser context. Click `Enter waiting room`.
3. Host: click the admit button. Count participants by `[data-testid="participant-tile"][role="group"]`.
4. The guest URL is not secret. The host URL and its `roomKey` are: never print them.

## 5. Automated e2e with Playwright

```js
const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
const context = await browser.newContext()
await context.grantPermissions(['camera', 'microphone'], { origin })
```

`origin` is the origin of the URL `tsb url --localhost --dir <worktree>` prints. Grant before opening the page, or the host never reaches "Ready to join?". Use one context per participant.

## 6. Make your own skill or script tsb-aware

Resolve the Storybook base URL once, falling back to root `pnpm start` when tsb isn't installed or no stack runs:

```bash
SB=$(command -v tsb >/dev/null && tsb url --localhost --dir "$PWD" 2>/dev/null) || SB=http://localhost:8008; echo "$SB"
```

- Only take the tsb branch when the story under test is in `telehealth-remote`.
- If `$SB/index.json` doesn't answer and tsb is installed, run `tsb start --detach --dir "$PWD"` (allow 10 minutes) and resolve again. Never fall back to `pnpm start` while a tsb router holds port 9000.
- For room secrets in redaction or leak checks, read them inside one command from `tsb room --dir "$PWD" --json`, never into output or files.
