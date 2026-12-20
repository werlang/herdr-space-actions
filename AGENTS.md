# herdr-space-actions

Source of truth for the Herdr **space** actions plugin:

- `mods/spaces-plus` — clone of `spaces` that opens `space-menu` on right-click, shows the pin icon, shows under each space the branch, merge/unpushed/dirty color on the space name, and push/pull commit arrows, sorts the list via the header button (alphabetical, priority, uncommitted changes, unpushed commits, or last activity), and filters it from the header search.
- `mods/changes-plus` — clone of the `changes` panel that reads the pinned space's fixed location: shows changes for the pinned project and the Git Graph button opens the graph in the same project, even if a terminal ran `cd` into another repository. Follows space switches immediately, even when the new space has no focused terminal.
- `mods/agents-plus` — clone of the `agents` panel: lists agents and regular terminals in the same sections (Needs you, Done, Working, Idle) or grouped by space, with an All/Agents/Terminals filter; a terminal shows its running command and idle shells fold into an "N idle shells" row. Clicking a row (including a sub-agent) selects the space before showing the pane, so the project in the spaces list and the Changes/Files panels follow along. Chat View (a mod pane in the same tab) keeps the selected terminal's agent: `focused().agent` does not apply to mod panes, so `selection.js` resolves the tab's terminal agent.
- `mods/space-menu` — menu with **Pin space / Unpin space**, **Open in VS Code**, **Open in Finder/Explorer** (per OS), Rename, worktree, and Close.
- `mods/space-pin` — the **New tab** placeholder tab that keeps a pinned space alive when all terminals/agents close and offers terminal/agent shortcuts for the space. While `agent-chat` is installed it also offers an **Agent Chat** shortcut (`C`), replacing the placeholder with a fresh unattached chat tab (`tab.new { mod: "agent-chat", name: "Agent Chat", props: { agnostic: true } }`).
- `mods/new-menu-plus` — `+` button menu that opens terminals, agents, and an **Agent Chat** tab (`C`) in the space's location (or pinned location) instead of the focused terminal's `cwd`. **Agent Chat** is shown while `agent-chat` is installed (and, in right-group mode, while `file-editor` advertises `rightGroupChats: true`): in the main strip it runs `tab.new { mod: "agent-chat", name: "Agent Chat", props: { agnostic: true } }`, and in the right group it queues `{ space, name, mod: "agent-chat", props: { agnostic: true } }` in `tabs.rightGroupRequests` for `file-editor`. Either way the chat starts an unattached conversation that spawns its harness only on the first prompt.
- `mods/worktree-plus` — clone of the `worktree` dialog styled to match the plugin's modals (New, Open, and Remove worktree); opens in the space's location.

## `newTerminal` command

`spaces-plus` handles `spaces-plus.newTerminal` via `nextCommand()`: it opens a terminal tab in the pinned space's fixed location (or in the focused terminal's `cwd` if the space is not pinned). Bind `cmd+t` to it when Herdr would otherwise use the space's creation folder, in layouts without `herdr-tab-actions`:

```json
"cmd-t": "spaces-plus.newTerminal"
```

Only works while `spaces-plus` is mounted in the current layout; in layouts without it, keep `tab.new`.

### New tab and focus

With `herdr-tab-actions` mounted, `cmd+t` should point to `tabs-ref.newTab`: it opens or selects the `space-pin` `New tab` tab. `spaces-plus.newTerminal` remains the shortcut to open a terminal in the pinned location. Without `tabs-ref`, use `spaces-plus.newTerminal` (or `tab.new`).

After creating or selecting the placeholder, the visible `space-pin` instance receives focus via the 50 ms timer; `T`/Enter opens a terminal, `C` opens Agent Chat when `agent-chat` is installed, and `1`–`9` opens the agent. `focus()` is never called in `render()`, and each instance only acts when `props().space` is the active space.

## Independent mods

No mod in this repo has a required dependency on any other mod (in this repo or another). Every integration is optional: the mod checks `mods/<name>/mod.json` in the live folder (`readTextFile(`${appHome()}/mods/<name>/mod.json`)`) and, if the other mod is absent, falls back to Herdr's built-in equivalent or hides the feature:

- `spaces-plus`: without `space-menu`, opens Herdr's `menu` (`{ tab: "space", target: { id } }`); without `space-pin`, `ensurePinTabs` does not create a placeholder. Re-checks every 5 s. Without `spaces-plus` installed on a desktop paired with Whistl, `herdr-app` preserves unknown per-space fields (including `"spaces-plus"`), so Whistl pins continue working in a degraded mode (the desktop sidebar does not show pins).
- `space-menu`: without `space-pin`, hides **Pin space** (keeps **Unpin** for already-pinned spaces) and does not create a placeholder; without `worktree-plus`, opens Herdr's `worktree` (same props).
- `space-pin`: without `agent-chat`, hides the **Agent Chat** shortcut.
- `new-menu-plus`: without `worktree-plus`, opens Herdr's `worktree`; without `agent-chat`, hides the **Agent Chat** row; in right-group mode it also hides that row when `file-editor`'s `mod.json` lacks `rightGroupChats: true` (older builds only read terminal requests from `tabs.rightGroupRequests`). When the caller passes `splitGroup: true`, the menu shows **Add Split Group to the Right** for the configured `file-editor-group` layout block.
- `changes-plus`: without `git-graph`, hides the Git Graph button. Re-checks every 5 s.

Icons come only from the mod's own folder or from shipped mods (`workspace-chrome`, `pane`); never from another custom mod. Follow the same pattern when adding a new integration.

## Publishing boundary

The tab bar and tab behavior (`cmd+t`/New tab, `cmd+1..9`, `cmd+w`, and hiding/showing the placeholder) belong to the `herdr-tab-actions` repo (`tabs-ref`). This repo owns the spaces panel, pinning, and the `space-pin` placeholder UI. `ensurePinTabs` in `spaces-plus` is a fallback for background spaces and for layouts without `tabs-ref`.

## Sorting spaces

The `spaces-plus` header has a sort button that opens a popup with:

- **Manual order** — Herdr's own order, with drag-to-reorder;
- **Alphabetical**;
- **Priority** — blocked (needs action), idle, done, then working and spaces without status;
- **Uncommitted changes** — most dirty files first;
- **Unpushed commits** — most commits to push first;
- **Last activity** — most recent state change first.

Below the modes, the **Keep pinned spaces first** toggle keeps pinned spaces at the top of any sort mode. Stored in `shared("spaces.pinned_first")`, it does not affect manual order where dragging stays in control. A repository row also counts as pinned when one of its worktrees is pinned.

The chosen mode is stored in `shared("spaces.sort")`. Sorting is visual only: it does not call `space.move`, so `cmd+1..9`, `space.next`, and `space.prev` keep the model order. Worktrees stay nested under the main checkout; the main row aggregates its worktrees (highest priority, sum of changes/commits, most recent activity), so an urgent worktree bubbles up with its repo. Drag-to-reorder appears only in manual mode.

## Searching spaces

The same header has a magnifier button that swaps the title for a focused text field. Typing filters rows by space name (case-insensitive): the matching lives in `mods/spaces-plus/search.js` as pure logic (`matchingSpaces`), which keeps a matching worktree's main checkout row above it as context. While filtering, machine groups with no match are hidden, folding is ignored, and the local machine keeps no group header. The sort and new-space buttons hide to give the field room. `×` or `Escape` closes the field, clears the query, and focuses the panel again; a narrow sidebar rail hides the button. The field is `InputState`/`Input` from `gpui-base`, created in `init` with the panel's own focus handle (`cx.focus_handle()`).

## Rule: always update Herdr's live folder

Herdr loads mods from `~/.config/herdr-app/mods/<name>`. After **any** change here:

```sh
./sync.sh
```

The script copies `spaces-plus`, `changes-plus`, `space-menu`, `space-pin`, `new-menu-plus`, `agents-plus`, and `worktree-plus` to the live folder and runs `herdr-app check` on them. Do not edit the live folder directly.

## Tests

Agent list selection lives in `mods/agents-plus/selection.js`, the spaces header search filter in `mods/spaces-plus/search.js`, and space pin document reconciliation in `mods/spaces-plus/pin-sync.js` (pure logic, no `herdr` imports):

```sh
node --test test/*.test.js
```

## Layout wiring

The personal layout points the `spaces`, `agents`, and `changes` blocks to the clones:

```json
{
  "id": "spaces",
  "type": "block",
  "content": { "mod": "spaces-plus" }
}
```

```json
{
  "id": "agents",
  "type": "block",
  "content": { "mod": "agents-plus" }
}
```

```json
{
  "id": "changes",
  "type": "block",
  "content": { "mod": "changes-plus" }
}
```

Herdr's original `spaces`, `agents`, and `changes` remain untouched.

## Pin

Pin state uses the core `herdr-app` document as the single source of truth via `"spaces-plus": { "pinned": true | false }` inside each space object (preserving any unknown keys inside `"spaces-plus"` and on the space object), mirrored to/from `shared("spaces.pinned")`. While `pinned` is `true`, `spaces-plus` also writes `"spaces-plus": { "locked_folder": "/abs/path" }` from `shared("spaces.pinned_locations")[sharedId]` (machine-qualified shared ids map to raw ids in each machine's document); other clients such as the Whistl phone app read it to start agents in the pinned folder. Absent, blank, or non-string `locked_folder` reads as no folder. Unpinning deletes `locked_folder` in the same CAS write that sets `pinned: false`, and pin and folder changes for the same space go out in one `doc.set`. `spaces-plus` keeps a per-machine baseline of the last synced folder, initialised from that machine's current `shared("spaces.pinned_locations")`, so two desktops with different local folders on one core converge on one value instead of overwriting each other every 2 s; a pending push keeps the previous baseline until the write commits. A pinned space whose document has no `locked_folder` pushes its local folder once (self-heal), and a pin arriving from the document adopts the document's folder when present, else `place(space, ps)` (pushed back on the same or next round). `spaces-plus` polls each active machine every 2 s via `exec` + `hc connect` (and pushes local changes immediately with CAS). When the `"spaces-plus"` field has never existed on a space (e.g., desktop without Whistl), `spaces-plus` falls back to `shared("spaces.pinned")`; explicit `false` is respected so remote unpins stick. When Whistl runs against a desktop without `spaces-plus`, `herdr-app` preserves the unknown field and Whistl pinning keeps working (degraded: desktop sidebar does not show the pin, and nothing updates its `locked_folder`).

When pinning, the mod freezes the space's location at that moment and creates a `New tab` tab using the `space-pin` mod; it is what remains when all terminals/agents close. Terminals running `cd` inside a pinned space do not alter its location or git branch/status; only unpinned spaces follow terminal `cd`. When unpinning, the placeholder tab is closed and the space resumes following terminal `cd`. The menu's **Close** item still closes the space explicitly.

> If you want the placeholder tab to be hidden automatically while other tabs exist in the space, install the `herdr-tab-actions` (`tabs-ref`) package.

## Skill

The `herdr-publish` skill is in `.agents/skills/herdr-publish/SKILL.md`. It covers validation, sync, `RECIPE.md`/`preview.png`, and publishing to `herdr.dev/mods` with the `herdr-mod` topic.
