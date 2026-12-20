# Space Actions & Persistent Workspaces

Right-click a **space** in Herdr's sidebar for **Pin space**, **Open in VS Code** and **Open in Finder/Explorer**, alongside the usual rename/worktree/close items. View git branch and dirty worktree status directly in the spaces list, and sort spaces intelligently.

![Space Actions](preview.png)

## What you see

The spaces sidebar gains a small pin icon on pinned rows. Right-clicking a space opens a compact menu with a header showing the space name, then:

- **Pin space** / **Unpin space** — pinned rows show the pin icon.
- **Open in VS Code** — opens the space's folder in a new VS Code window.
- **Open in Finder** / **Open in Explorer** / **Open in File Manager** — reveals the space's folder in the system file manager (hidden for remote spaces).
- separator
- **Rename**
- **New worktree** / **Open worktree** (and **Remove worktree** for a linked worktree)
- separator
- **Close**

The menu is keyboard-navigable: ↑/↓ move, Enter runs, Esc closes.

The spaces header has a sort button: **Manual order** (drag to reorder), **Alphabetical**, **Priority** (blocked, idle, done, then others), **Uncommitted changes**, **Unpushed commits**, and **Last activity**. The mode is stored in `shared("spaces.sort")`; sorting is visual and does not reorder Herdr's model. A **Keep pinned spaces first** toggle below the modes floats pinned spaces above the rest in every sorted mode (not manual order) and is stored in `shared("spaces.pinned_first")`.

Each space in a Git repo shows a secondary line with the branch name and push/pull counters (`↑`/`↓`); the space name is red for merge conflicts, green for commits still to push (matching `↑n`), and orange for staged, modified, or untracked files, with the counts in its tooltip.

## How it behaves

- Pinning stores the space id in `shared("spaces.pinned")`, locks its location in `shared("spaces.pinned_locations")`, mirrors it to the core `herdr-app` document as `"spaces-plus": { "pinned": true, "locked_folder": "/abs/path" }` (deleted in the same write when unpinned) so other clients such as the Whistl phone app start agents in the right folder, and creates a **New tab** placeholder backed by `space-pin`. It opens a small New tab screen with Terminal, installed-agent, and (when `agent-chat` is installed) **Agent Chat** shortcuts (`T`/Enter, `1`–`9`, `C`). If every terminal/agent in the space closes, the placeholder tab remains, so the space stays.
- After pinning, the space's location is fixed: terminal `cd` commands do not alter the space's location or its sidebar git info. Only unpinned spaces follow terminal `cd`.
- The **Changes** panel (`changes-plus`) keeps showing the pinned project's changes, and its Git Graph button opens the graph for that same project, even when a terminal in the space has `cd`'d elsewhere.
- Opening a new terminal or agent via the UI `+` button (`new-menu-plus`) opens directly in the space's folder (or fixed pinned location), rather than the current directory of the focused terminal. Its **Agent Chat** row (`C`) opens a fresh standalone `agent-chat` tab (`props: { agnostic: true }`) — an unattached conversation that spawns its harness only on the first prompt — when `agent-chat` is installed; in the split group the same row opens an Agent Chat tab inside `file-editor`'s right group through `tabs.rightGroupRequests` when `file-editor` advertises `rightGroupChats: true`, and stays hidden otherwise.
- `spaces-plus.newTerminal`, optionally bound to `cmd+t` when `herdr-tab-actions` is not mounted, starts a terminal tab in the pinned location; unpinned spaces keep Herdr's default.
- With `herdr-tab-actions` mounted, `cmd+t` should point at `tabs-ref.newTab` instead: it opens or selects the **New tab** placeholder, and the tab bar owns hiding/showing it.
- Clicking an agent in the **Agents** panel (`agents-plus`) selects that agent's space before showing its pane, so the Spaces list and the Changes/Files panels follow the agent. Sub-agent rows select the parent's space before peeking. A chat view beside the agent's terminal keeps that agent selected while the chat pane has the keyboard.
- The placeholder tab shows the new-tab icon, the space name, the folder, and a menu with **Terminal**, installed agents, and (when `agent-chat` is installed) **Agent Chat** (`T`/Enter, `1`–`9`, `C`).
- Unpinning closes the placeholder tab and unlocks its location to follow terminal `cd` again. If it was the only tab, the space closes normally.
- **Close** still closes the space explicitly; the pin protects against an empty space, not against Close.
- **Open in VS Code** runs `code -n <folder>` locally. For a remote space it runs `code --remote ssh-remote+<target> -n <folder>`, resolving the SSH target from `hc machine ls --json`.
- **Open in Finder** (macOS), **Open in Explorer** (Windows) or **Open in File Manager** (Linux) runs `open`, `explorer` or `xdg-open` on the same folder. Remote spaces hide the item because their folder is not local.
- For pinned spaces, the folder is the fixed pinned location. For unpinned spaces, the folder is the first live terminal's current folder, else the space's creation folder.

## Built from

- `mods/spaces-plus/` — clone of the shipped `spaces`; right-click opens `space-menu`, rows show `pin.svg` for pinned ids, displays git status/branch, supports smart sorting, and answers `spaces-plus.newTerminal`.
- `mods/space-menu/` — the popup menu, items, icons, keyboard handling, pin toggle, VS Code launch, and worktree/close actions.
- `mods/space-pin/` — the New tab placeholder pane; `tab.new { mod: "space-pin", props: { space } }` keeps an empty pinned space alive and offers terminal/agent shortcuts plus **Agent Chat** (`C`) when `agent-chat` is installed.
- `mods/new-menu-plus/` — the `+` menu clone ensuring new terminals and agents launch in the space's folder instead of the focused terminal's `cd` folder; its optional **Agent Chat** row opens a harness-agnostic `agent-chat` tab in the main strip or, in the split group, a tab inside `file-editor`'s right group.
- `mods/changes-plus/` — clone of the shipped `changes` panel; reads `shared("spaces.pinned_locations")` for the active space.
- `mods/agents-plus/` — clone of the shipped `agents` panel; row clicks run `space.select` for the agent's space before `pane.focus`.
- `shared("spaces.pinned")` — app-wide pinned space ids.
- `shared("spaces.pinned_locations")` — locked locations for pinned spaces.

## Watch out

- **Each mod works alone.** The seven mods are designed together, but none needs another, and none needs a mod from another repo. Optional mods are looked for in the live `mods/` folder (every few seconds for panels, once per popup), so installing or turning one off applies live:
  - `spaces-plus` without `space-menu`: right-click opens Herdr's own `menu`. Without `space-pin`: pinned spaces keep their folder and sort order but get no placeholder.
  - `space-menu` without `space-pin`: **Pin space** is hidden (**Unpin space** still shows for a space pinned earlier). Without `worktree-plus`: the worktree items open Herdr's own `worktree` dialog.
  - `new-menu-plus` without `worktree-plus`: same fallback to Herdr's `worktree` dialog. Without `agent-chat`: the **Agent Chat** row is hidden. In the split group the row also needs `file-editor` with `rightGroupChats: true`.
  - `changes-plus` without `git-graph` (`herdr-git-graph`): the Git Graph button is hidden.
  - `space-pin` without `agent-chat`: the **Agent Chat** shortcut is hidden.
  - `agents-plus` and `worktree-plus` use no other custom mod.
- The pinned placeholder is a real tab named **New tab**. If using the companion mod [`herdr-tab-actions`](https://github.com/werlang/herdr-tab-actions) (`tabs-ref`), it is hidden automatically while other tabs exist; otherwise, it stays visible as a tab.
- Tab-bar behavior (`cmd+t`/New tab, `cmd+1..9`, `cmd+w`, hiding the placeholder) belongs to `herdr-tab-actions`. This repo owns the placeholder UI and the pinned-folder launch.
- If the user closes the placeholder tab itself and no other tabs remain, the space closes.
- The `code` CLI must be in `PATH`; without it the action reports a notification instead of opening VS Code.
- Do not rename `spaces-plus`, `space-menu`, `space-pin`, `new-menu-plus`, `changes-plus`, or `agents-plus`.

## Done when

- `herdr-app check` passes for all 6 mods.
- Right-clicking a space shows Pin/Unpin, Open in VS Code, and Open in Finder/Explorer, plus the existing items.
- The spaces header sort menu offers Manual order, Alphabetical, Priority, Uncommitted changes, Unpushed commits, and Last activity, plus a Keep pinned spaces first toggle for the sorted modes.
- Pinning adds the New tab placeholder and the row pin icon; closing all terminals/agents leaves the space.
- Unpinning removes the placeholder; if the space is empty it closes normally.
- Open in VS Code opens the right folder.
- Open in Finder/Explorer opens the right folder in the system file manager.
- `herdr-app status` reports no errors.
