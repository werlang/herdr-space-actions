# Herdr Space Actions

Right-click a **space** in Herdr's sidebar for extra actions and turn your spaces into persistent project workspaces:

- **Pin space / Unpin space** — the space stays even when every terminal and agent in it is closed, backed by a lightweight placeholder tab (`space-pin`).
- **Open in VS Code** — opens the space's current folder in VS Code (supports local projects and remote SSH machines).
- **Open in Finder / Explorer / File Manager** — reveals the space's current folder in the system file manager (macOS, Windows, or Linux).
- **Fixed project locations** — running `cd` inside terminals does not change the space's project directory or git status.
- **Git status inline** — view branch name, a status color on the space name (merge conflicts, unpushed commits, local changes), and push/pull commit arrows directly under each space row.
- **Smart sorting** — sort spaces by manual order, alphabetical, priority (blocked/idle/done agents), uncommitted changes, unpushed commits, or last activity.
- **Search** — click the magnifier in the header and type to filter the list by space name; matching worktrees keep their main checkout row as context.
- **Context synchronization** — clicking an agent in `agents-plus` automatically selects that agent's space; `changes-plus` keeps diffs focused on the space repo; `new-menu-plus` launches new terminals and agents directly in the space root.

The menu preserves existing space capabilities: Rename, New worktree / Open worktree / Remove worktree, and Close.

![Herdr Space Actions](preview.png)

## Git state in the spaces list

Each space that lives in a git repository grows a second, smaller line under its name:

- the checked-out branch, prefixed by the repository name when the space name does not already say it (main and master stay visible);
- the space name tinted by git state: red for a merge with conflicts, green for commits still to push (matching the `↑n` arrow), orange for staged, modified, or untracked files (hover the name to see every count);
- green `↑n` for commits still to push and red `↓n` for commits still to pull.

Clean rows show no tint and no arrows. Non-repository spaces keep the compact single-line row.

## Sorting the spaces list

The **Spaces** header has a sort button that opens a popup with:

- **Manual order** — Herdr's own order; drag rows to reorder.
- **Alphabetical** — A to Z by space name.
- **Priority** — a blocked agent (needs you), then idle, then done, then working or quiet spaces.
- **Uncommitted changes** — the most dirty files first.
- **Unpushed commits** — the most commits still to push first.
- **Last activity** — the most recent state change first.

Below the modes, **Keep pinned spaces first** keeps pinned spaces at the top of any sorted mode. It is stored in `shared("spaces.pinned_first")` and has no effect on manual order, where dragging stays in charge. A repository row also counts as pinned when one of its worktrees is pinned.

The choice is stored in `shared("spaces.sort")` and persisted. Sorting is visual: it never calls `space.move`, so `cmd+1..9`, `space.next`, and `space.prev` keep following Herdr's model order. Worktrees stay nested under their main checkout; the main row aggregates worktree numbers so an urgent worktree lifts its whole repository into view.

## Searching the spaces list

The **Spaces** header has a magnifier button. Clicking it replaces the title with a text field and focuses it; typing filters the list by space name (case-insensitive) as you go. A matching worktree keeps its main checkout row above it, so the tree row never appears without its repository. Machine groups with no match disappear, and folding is ignored while the filter is active.

Close the field with the **×** button or `Escape`; both clear the query and restore the full list. The sort and new-space buttons hide while the field is open to leave it room, and a narrow sidebar rail shows no search button.

## Pin behavior

Pinning stores the authoritative state in the core `herdr-app` document under each space object as `"spaces-plus": { "pinned": true | false }` and mirrors it with `shared("spaces.pinned")`. While pinned, `spaces-plus` also mirrors the locked location from `shared("spaces.pinned_locations")` into `"spaces-plus": { "locked_folder": "/abs/path" }` so other clients (the Whistl phone app) start agents in the right folder; unpinning deletes `locked_folder` in the same CAS write that sets `pinned: false`. Pin and folder changes for the same space go out together, and a per-machine baseline of the last synced folder lets two desktops with different local folders converge on one value instead of overwriting each other every 2 s (a document pinned without a folder self-heals once from the local location; a pin arriving with a folder adopts it). `spaces-plus` polls each active machine every 2 s via `exec` + `hc connect` (and writes immediately on local pin toggles with CAS), locks the space's location into `shared("spaces.pinned_locations")`, and adds a **New tab** placeholder backed by `space-pin`. It is not a terminal: it is a small New tab screen with Terminal, installed-agent, and (when `agent-chat` is installed) **Agent Chat** shortcuts (`T`/Enter, `1`–`9`, `C`). If every terminal and agent in the space closes, the placeholder tab is still there, so the space remains. The sidebar row shows a pin icon while it is pinned.

- **Desktop without Whistl:** when the `"spaces-plus"` field has never existed on a space, `spaces-plus` falls back to `shared("spaces.pinned")` so local pinning behaves identically.
- **Whistl without `spaces-plus`:** `herdr-app` preserves unknown per-space fields (including `"spaces-plus"` and `"locked_folder"`) across writes and restarts, so Whistl's space pins keep syncing through the `herdr-app` document; the desktop simply does not render the pin icon or placeholder tab, and nothing updates `locked_folder` there (degraded, no data loss).

After pinning, the space's location is fixed: running `cd` in terminals inside the space does not change its tracked location, git repo, branch status, or VS Code target folder. Only unpinned spaces follow terminal `cd`.

Opening a new terminal or agent via the UI `+` button (`new-menu-plus`) opens directly in the space's folder (or fixed pinned location), rather than the current directory of the focused terminal. The same menu has an **Agent Chat** row (`C`) that opens a fresh standalone `agent-chat` tab (`props: { agnostic: true }`), starting an unattached conversation that spawns its harness only on the first prompt; in the split group (`file-editor`'s right-hand group) it opens an Agent Chat tab inside that group instead, when `file-editor` advertises `rightGroupChats`. The row is hidden when `agent-chat` is not installed, and in right-group mode when the installed `file-editor` cannot host it.

> **Tip:** If you also want this placeholder tab hidden automatically while other tabs exist in the space, install [`herdr-tab-actions`](https://github.com/werlang/herdr-tab-actions) (`tabs-ref`).

### Where `cmd+t` starts

Herdr's built-in `tab.new` starts a terminal in the space's creation folder. Pinning does not rewrite it.

- With [`herdr-tab-actions`](https://github.com/werlang/herdr-tab-actions) mounted, bind `cmd+t` to `tabs-ref.newTab`. It opens or selects the **New tab** placeholder, whose menu starts terminals and agents; the tab bar also owns hiding the placeholder while other tabs exist.
- Without `tabs-ref`, bind `cmd+t` to `spaces-plus.newTerminal`. It starts a terminal in the pinned folder for pinned spaces and keeps Herdr's default for unpinned ones. It works while `spaces-plus` is mounted in the layout.

```json
"cmd-t": "tabs-ref.newTab"
```

(or `"cmd-t": "spaces-plus.newTerminal"` when `tabs-ref` is not mounted)

## Agents and Changes panes

- **`agents-plus`** is a clone of the shipped **Agents** panel. It lists agents and plain terminals in the same Priority sections or space groups: a working terminal shows the command it runs, a finished one stays in Done until you look at it, and idle shells fold into one **N idle shells** row per group. The **Show** filter in the sort popup switches between All, Agents, and Terminals; clicking any row selects its space before focusing the pane, so the Spaces list highlight and the Changes/Files panels follow it. Sub-agent rows select the parent agent's space before peeking at the sub-agent terminal. A chat view split beside the agent's terminal (`agent-chat`, `tabs-ref`'s **Original / Chat** toggle) keeps that agent selected while the chat pane has the keyboard.
- **`changes-plus`** is a clone of the shipped **Changes** panel that reads the pinned folder: in a pinned space it shows that project's changes and its Git Graph button opens the graph on the same project, no matter where the focused terminal has `cd`'d.

## Open in VS Code

- Local space: `code -n <folder>`.
- Remote space: `code --remote ssh-remote+<target> -n <folder>`, where `<target>` comes from `hc machine ls --json`.

For pinned spaces, the folder is the fixed pinned location. For unpinned spaces, the folder is the first live terminal's current folder, else the space's creation folder.

## Open in Finder / Explorer

The action follows the host system:

- macOS: `open <folder>` (Finder).
- Windows: `explorer <folder>` (File Explorer).
- Linux: `xdg-open <folder>` (default file manager).

It is hidden for remote spaces, since their folder lives on another machine. The same folder rules as **Open in VS Code** apply (pinned location first).

## Each mod works alone

Install all seven for the full feature, or only the ones you want: no mod here needs another, or a mod from another repo.

| Mod | Without its optional companion |
|---|---|
| `spaces-plus` | no `space-menu`: right-click opens Herdr's own menu · no `space-pin`: pinned spaces keep their folder and order, but no placeholder tab · without `spaces-plus` installed, `herdr-app` preserves `"spaces-plus"` fields (including `locked_folder`, no longer updated) so Whistl pins still work (desktop sidebar just omits pins) |
| `space-menu` | no `space-pin`: **Pin space** is hidden (Unpin still shows for spaces pinned earlier) · no `worktree-plus`: Herdr's own worktree dialog |
| `new-menu-plus` | no `worktree-plus`: Herdr's own worktree dialog · no `agent-chat`: the **Agent Chat** row is hidden · in the right group, no `file-editor` `rightGroupChats`: the row is hidden |
| `changes-plus` | no [`git-graph`](https://github.com/werlang/herdr-git-graph): the Git Graph button is hidden |
| `space-pin` | no `agent-chat`: the **Agent Chat** shortcut is hidden |
| `agents-plus`, `worktree-plus` | standalone |

Optional mods are detected from `~/.config/herdr-app/mods/`, so installing or turning one off applies live.

## Requirements

- Herdr app.
- VS Code only for the **Open in VS Code** action: install the `code` command in `PATH`.
- Remote spaces additionally need VS Code Remote SSH and an SSH target known to Herdr.

## Install

Sync the mods into `~/.config/herdr-app/mods/`, then point a **personal layout** at the clones:

```json
{
  "id": "spaces",
  "type": "block",
  "content": { "mod": "spaces-plus" }
}
```

```json
{
  "id": "changes",
  "type": "block",
  "content": { "mod": "changes-plus" }
}
```

```json
{
  "id": "agents",
  "type": "block",
  "content": { "mod": "agents-plus" }
}
```

If using a shipped layout, clone it first:

```sh
herdr-app do layout.clone --name main --as my-layout
```

After wiring, run:

```sh
herdr-app check ~/.config/herdr-app/mods/spaces-plus
herdr-app check ~/.config/herdr-app/mods/changes-plus
herdr-app check ~/.config/herdr-app/mods/space-menu
herdr-app check ~/.config/herdr-app/mods/space-pin
herdr-app check ~/.config/herdr-app/mods/new-menu-plus
herdr-app check ~/.config/herdr-app/mods/agents-plus
herdr-app status
```

## Repository

Source of truth for the mods. After edits:

```sh
./sync.sh
```

## Publish

This repo is an app-mod repo. To share it on `herdr.dev/mods`:

- keep `mods/spaces-plus`, `mods/changes-plus`, `mods/space-menu`, `mods/space-pin`, `mods/new-menu-plus`, `mods/agents-plus`, and `mods/worktree-plus` at the root;
- keep `RECIPE.md` and `preview.png`;
- add the topic `herdr-mod`;
- make the repository public.

## License

MIT © 2026 [Pablo Werlang](https://github.com/werlang). See [`LICENSE`](LICENSE).
