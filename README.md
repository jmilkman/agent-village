# Agent Village

A pixel-art village that shows your Claude Code agents running in [Herdr](https://herdr.dev).
Each house is a group of agents. Agents that are working walk out to their house's pen;
idle agents wait at home. The sidebar shows every session, what it's doing, and lets you
reply, stop, focus, or remove it.

![Agent Village: slimes for working agents in pens below their houses, one waiting beside the player, and a sidebar with the sessions and a conversation](docs/screenshot.png)

*Example sessions. Art: [Mystic Woods](https://game-endeavor.itch.io/mystic-woods) by Game Endeavor
and [Cute Fantasy](https://kenmi-art.itch.io/cute-fantasy-rpg) by Kenmi.*

## Set it up

You need Linux or WSL, Node 20+, `unzip`, [Herdr](https://herdr.dev) and Claude Code.

1. Download the free version of [Mystic Woods](https://game-endeavor.itch.io/mystic-woods), which
   has the map, slimes and props. Optionally add the free version of
   [Cute Fantasy](https://kenmi-art.itch.io/cute-fantasy-rpg) for the houses; without it the page
   draws its own.
2. Copy the settings file: `cp village.config.json village.local.json`
3. In `village.local.json`, point `assetZip` and `houseZip` at your downloads and set up your houses.
   Git ignores this file. Paths can start with `~/`.
4. Start Herdr (`herdr`), then the server:

```bash
npm start            # or: node server.js
```

Open <http://127.0.0.1:4777>.

On first start the server unzips the sprites into `assets/`. Both packs are for non-commercial use
and can't be redistributed, so they aren't included here and `assets/` is git-ignored.
Don't commit it. Each house's roof is recoloured to its `roof` colour.

To run the tests: `npm install && npm test`.

## Houses

`village.local.json` lists the houses. An agent belongs to the first house whose
`titles` keywords appear in its session name, or whose `match` strings appear in its
working folder (both case-insensitive); a house with neither catches everything else.

```json
{ "name": "Notes", "match": ["/notes"], "dir": "~/projects/notes", "roof": "#e2b93b" },
{ "name": "Games", "titles": ["modpack", "minecraft"], "dir": "...", "roof": "#8e2f2f" }
```

Session names like `manual-modpack-update-bisecthosting` are shown as
"Manual modpack update bisecthosting"; the original name stays in the inspector.

`dir` is where **+ New** starts an agent for that house (created if it's missing).
New agents open as a tab in the Herdr workspace named by `herdrWorkspace` (default `agents`).

## How it works

- `server.js` (no dependencies) polls every 2s:
  - `claude agents --json`: one slime per background session (what `claude agents`
    dispatches), with its transcript found by session id. `working` / `blocked` / `done`
    map to working / needs you / idle.
  - `herdr agent list`: Claude agents running in Herdr panes, matched to their transcript
    by session title. Panes that are only views onto background sessions are skipped:
    the `claude agents` dashboard, and `claude attach <id>` tabs (found by their command
    line), as are panes showing a session that's already listed.
- Subagents a session has running (`<session>/subagents/agent-*.meta.json` without
  `finished`) show as mini slimes trailing it; hover one to see its task.
- Background sessions: Send, Stop and Open in Herdr go through a Herdr tab running
  `claude attach <id>` in the `herdrWorkspace` workspace, opened on first use and reused
  (Send → `agent prompt`, Stop → `agent send-keys esc`, Open → `agent focus`). Remove runs
  `claude rm <id>` and closes that tab. Closing the tab yourself doesn't stop the session.
- From the transcript it reads the last messages, the current tool, the step count,
  and ticket or PR ids (`ABC-123`, `repo#45`) for the chips.
- For Herdr-pane agents, buttons map to Herdr: Send → `agent prompt`, Stop → `agent send-keys esc`,
  Open in Herdr → `agent focus`, Remove → `pane close`, + New → `tab create` + `agent start`.
- It listens on 127.0.0.1 only, and POSTs need an `X-Village` header so other sites
  can't drive your agents.
- "Finished today" counts working → idle transitions and is stored in `data/`.
