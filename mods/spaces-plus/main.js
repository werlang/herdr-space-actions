// Workspace spaces: the git state colors each space name, worktrees under their
// checkout, grouped by machine when more than one is known. Under a space's
// name, the repo its first terminal is in now (only where unusual) and the
// checked-out branch, with ↑/↓ counts for commits still to push or pull. Agent
// state lives in the agents list, not here. Click to switch, right-click for its
// menu, sort from the header, drag to reorder in manual order.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, closeOverlay, props, exec, hc, theme, shared, setShared, watchFolder, window, layout, nextCommand, appHome, readTextFile } from "herdr";
import { matchingSpaces } from "./search.js";
import { createActivityTracker } from "./activity.js";
import {
  readDocPins,
  reconcilePins,
  reconcileLockedFolders,
  writeDocPinsCas,
  applyCommittedDocChanges,
  applyCommittedFolderChanges,
  mergeDocChanges,
  toDocId,
  toSharedId,
} from "./pin-sync.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Whether a mod is mounted in the current layout, not merely installed on disk.
function mounted(node, mod) {
  if (!node || typeof node !== "object") return false;
  if (node.content === mod || node.mod === mod) return true;
  if (node.content && typeof node.content === "object" && node.content.mod === mod) return true;
  return (node.children ?? []).some((child) => mounted(child, mod));
}

/**
 * Optional mods this list works with; none is required.
 * - space-pin: the placeholder tab that keeps a pinned space alive.
 * - space-menu: the right-click menu with Pin space, Open in VS Code and Open in Finder/Explorer
 *   (otherwise Herdr's own `menu`).
 */
const OPTIONAL_MODS = ["space-pin", "space-menu"];

/**
 * Whether a mod is installed in the live mods folder (its manifest exists).
 * @param {string} name mod folder name
 * @returns {Promise<boolean>}
 */
function installed(name) {
  return readTextFile(`${appHome()}/mods/${name}/mod.json`).then((text) => typeof text === "string").catch(() => false);
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Where a space is now: pinned spaces keep their pinned location,
// while unpinned spaces follow their first terminal's live folder (else where made).
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const pinned = (shared("spaces.pinned") ?? []).includes(s.id);
  if (pinned) {
    const loc = (shared("spaces.pinned_locations") ?? {})[s.id];
    if (loc) return loc;
  }
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

function hasPinTab(s, ps = panes()) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.some((p) => p.mod === "space-pin" && tabs.has(p.tab));
}
// Remote space ids are qualified with `machine/`; local ids are bare.
function machineOwnsId(id, machine) {
  if (typeof id !== "string") return false;
  return machine ? id.startsWith(`${machine}/`) : !id.includes("/");
}
// A repo row carries a second, smaller line (branch and state); the rest stay
// one line tall.
const rowHeight = ({ tree, g }) => (g ? 38 : tree ? 28 : 30);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();

// Where a new terminal tab should start: a pinned space's locked folder, else
// the focused terminal's cwd (Herdr's own default), else the space's folder.
// Bound to `spaces-plus.newTerminal` so cmd+t does not ignore a pin.
function newTerminalFolder(s, ps) {
  if (!s) return undefined;
  const pinned = (shared("spaces.pinned") ?? []).includes(s.id);
  if (pinned) {
    const loc = (shared("spaces.pinned_locations") ?? {})[s.id];
    if (loc) return loc;
  }
  return ps.find((p) => p.focused && !p.mod)?.cwd || s.folder || undefined;
}
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK_WATCHED = 300000;
const FALLBACK_UNWATCHED = 120000;

// How the list is ordered. Manual keeps Herdr's own space order (and dragging);
// every other mode sorts the rows without touching the model, so the order can
// follow status or git state as it changes and come back to manual untouched.
const SORTS = [
  { id: "manual", label: "Manual order", icon: "layers", tip: "Keep Herdr's order; drag rows to reorder" },
  { id: "name", label: "Alphabetical", icon: "file-text", tip: "A to Z by space name" },
  { id: "priority", label: "Priority", icon: "circle-check", tip: "Blocked, idle, done, then everything else" },
  { id: "dirty", label: "Uncommitted changes", icon: "square-pen", tip: "Most uncommitted files first" },
  { id: "unpushed", label: "Unpushed commits", icon: "git-branch", tip: "Most commits to push first" },
  { id: "activity", label: "Last activity", icon: "clock", tip: "Most recent terminal, tab, agent, or git activity first" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("spaces.sort")) ?? SORTS[0];
// Keep pinned spaces above the rest in every sorted mode. Manual order is left
// alone: dragging is an explicit order of its own, so the toggle waits for a sort.
const pinnedFirst = () => shared("spaces.pinned_first") === true;

// What needs you first: a blocked agent, then an idle one (ready for more work),
// then one that finished while you were away; working or quiet spaces follow.
const RANK = { blocked: 3, idle: 2, done: 1 };
const rankOf = (w) => RANK[w.status] ?? 0;
const changesOf = (g) => (g ? g.conflicts + g.staged + g.unstaged + g.untracked : 0);
const unpushedOf = (g) => g?.ahead ?? 0;
// The worktree counts, in the order the old dots used to show them. The name
// takes one color from these counts (see gitTint); the tooltip lists all of them.
const GIT_STATES = [
  { key: "conflicts", one: "conflict", many: "conflicts" },
  { key: "staged", one: "staged change", many: "staged changes" },
  { key: "unstaged", one: "modified file", many: "modified files" },
  { key: "untracked", one: "untracked file", many: "untracked files" },
];
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Safely parse a JSON value from localStorage with a fallback and type guard.
 */
function readJSON(key, fallback, isValid) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const val = JSON.parse(raw);
    return isValid(val) ? val : fallback;
  } catch {
    return fallback;
  }
}

export default class Spaces extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.gitMeta = {}; // where() -> { repo, name, linked }
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' git folders: repo -> loop token
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    // Header search: a field in place of the title, filtering rows by name.
    this.searching = false;
    this.query = "";
    this.searchFocused = false;
    this.searchInput = InputState.new({ placeholder: "Filter spaces" });
    this.searchInput.on("change", (_e, cx) => { this.query = this.searchInput.value(); cx.notify(); });
    this.searchInput.on("focus", (_e, cx) => { this.searchFocused = true; cx.notify(); });
    this.searchInput.on("blur", (_e, cx) => { this.searchFocused = false; cx.notify(); });
    this.handle = cx.focus_handle();
    this.machines = [];
    this.pendingPins = new Set();
    this.pinState = new Map(); // machine -> { busy, rerun, lastSynced: Set<string>, lastSyncedFolders: Map<string, string> }
    this.pinSharedSeen = JSON.stringify(shared("spaces.pinned") ?? []);
    /** @type {Record<string, boolean>} which OPTIONAL_MODS are installed */
    this.mods = {};
    this._tabsRefMounted = mounted(layout(), "tabs-ref");
    this._tabsRefCheckedAt = Date.now();
    this.probeMods(cx);
    cx.timer.every(60000, (cx) => {
      if (!window()?.visible) return;
      this._tabsRefMounted = mounted(layout(), "tabs-ref");
      this._tabsRefCheckedAt = Date.now();
      this.probeMods(cx);
    });
    this.reconnecting = readJSON("machines.reconnecting", {}, isObject);
    for (const state of Object.values(this.reconnecting)) state.busy = false;
    this.folded = new Set(readJSON("machines.folded", [], Array.isArray));
    this.activity = createActivityTracker(readJSON("spaces.activity", {}, isObject));
    this.trackActivity(spaces(), panes(), Date.now());
    this.refreshMachines(cx);
    cx.timer.every(30000, (cx) => { if (window()?.visible) this.refreshMachines(cx); });
    // `git status` walks the whole tree, on another machine a process there:
    // only when its answer could have changed (see `due`).
    cx.timer.every(5000, (cx) => { if (window()?.visible) this.checkNew(cx); });
    cx.timer.after(100, () => this.ensurePinTabs());
    cx.timer.after(200, (cx) => this.syncPins(cx));
    cx.timer.every(20000, (cx) => { if (window()?.visible) this.syncPins(cx); });
    // A mod command instead of Herdr's built-in tab.new, so a pinned space
    // starts its terminals where it is pinned, not where the space was made.
    // Opening the New tab screen is `tabs-ref.newTab` in herdr-tab-actions;
    // keeping it here too would give `cmd-t` two competing owners.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command !== "newTerminal") continue;
        const space = spaces().find((s) => s.active);
        const folder = newTerminalFolder(space, panes());
        run("tab.new", { space: space?.id, ...(folder ? { folder } : {}) });
        cx.notify();
      }
    });
  }

  trackActivity(sp, ps, now) {
    const gitBySpace = {};
    for (const s of sp) gitBySpace[s.id] = this.git[where(s, ps)] ?? null;
    if (!this.activity.update(sp, ps, gitBySpace, now)) return false;
    try { localStorage.setItem("spaces.activity", JSON.stringify(this.activity.data())); } catch {}
    return true;
  }

  checkNew(cx) {
    const now = Date.now();
    const pinSnapshot = JSON.stringify(shared("spaces.pinned") ?? []);
    if (pinSnapshot !== this.pinSharedSeen) {
      this.pinSharedSeen = pinSnapshot;
      cx.notify();
      this.syncPins(cx);
    }
    const sp = spaces();
    const ps = panes();
    this.ensurePinTabs(sp, ps);
    const activityChanged = this.trackActivity(sp, ps, now);
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, ps);
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || (activityChanged && sortOf().id === "activity")) cx.notify();
  }

  /**
   * Ensure every open pinned space retains its space-pin placeholder tab,
   * restoring it if closed, lost after an unclean restart, or never created.
   * When `tabs-ref` is mounted, it owns the active space; this is the fallback
   * for background spaces and for layouts without herdr-tab-actions.
   */
  ensurePinTabs(sp = spaces(), ps = panes()) {
    // Without space-pin a pinned space keeps its folder and order, but has no
    // placeholder: it closes with its last tab, as in Herdr.
    if (!this.mods?.["space-pin"]) return;
    const pinnedIds = new Set(shared("spaces.pinned") ?? []);
    const pinnedLocs = shared("spaces.pinned_locations") ?? {};
    const openIds = new Set(sp.map((s) => s.id));
    for (const id of this.pendingPins) if (!openIds.has(id)) this.pendingPins.delete(id);
    const activeSpace = sp.find((candidate) => candidate.active)?.id;
    const activeTab = (sp.find((candidate) => candidate.id === activeSpace)?.tabs ?? []).find((tab) => tab.active)?.id;
    // `tabs-ref` owns the active space's tab bar, including creating and
    // hiding its placeholder. Keep this loop as the fallback for background
    // pinned spaces and for layouts that do not mount herdr-tab-actions.
    if (Date.now() - (this._tabsRefCheckedAt ?? 0) > 30000) {
      this._tabsRefMounted = mounted(layout(), "tabs-ref");
      this._tabsRefCheckedAt = Date.now();
    }
    const tabsRef = this._tabsRefMounted;
    for (const p of sp) {
      if (!pinnedIds.has(p.id)) {
        this.pendingPins.delete(p.id);
        continue;
      }
      if (tabsRef && p.id === activeSpace) {
        this.pendingPins.delete(p.id);
        continue;
      }
      const tabs = p.tabs ?? [];
      const hasRegular = tabs.some((t) => !ps.some((pane) => pane.tab === t.id && pane.mod === "space-pin"));
      if (hasRegular || hasPinTab(p, ps)) {
        this.pendingPins.delete(p.id);
        continue;
      }
      if (this.pendingPins.has(p.id)) continue;
      this.pendingPins.add(p.id);
      const loc = pinnedLocs[p.id] || place(p, ps);
      run("tab.new", { space: p.id, mod: "space-pin", name: "New tab", props: { space: p.id, folder: loc } });
      if (activeSpace) run("space.select", { id: activeSpace });
      if (activeTab) run("tab.select", { id: activeTab });
    }
  }

  /**
   * Run one JSON-RPC request through `hc connect` on a machine's core.
   * `on` omitted/null is this computer; a machine name routes the exec there.
   * @param {object} req JSON-RPC request
   * @param {string | null | undefined} on machine name, or null/undefined for local
   * @returns {Promise<any>} parsed JSON-RPC response (or an `{ error }` object)
   */
  async hcRpc(req, on) {
    const command = 'HC="${HOME}/.local/bin/hc"; [ -x "$HC" ] || HC="$(command -v hc)"; printf "%s\\n" "$1" | "$HC" connect';
    const r = await exec("sh", ["-c", command, "sh", JSON.stringify(req)], on ? { on } : {});
    if (!r) return { error: { kind: "exec", message: "no result" } };
    const raw = (r.stdout || "").trim();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (!parsed) {
      const line = raw.split("\n").find((candidate) => candidate.trim().startsWith("{")) ?? "";
      try { parsed = JSON.parse(line); } catch {}
    }
    if (r.code !== 0) {
      if (parsed?.error) return parsed;
      return { error: { kind: "exec", message: (r.stderr || raw || `exit ${r.code}`).trim() } };
    }
    if (!parsed) return { error: { kind: "parse", message: "malformed hc response" } };
    return parsed;
  }

  /**
   * Poll the `herdr-app` document of every machine with open spaces, pushing
   * local pin changes and mirroring document changes into `spaces.pinned`.
   * @param {object} cx
   */
  syncPins(cx) {
    const machines = new Set([null]);
    for (const space of spaces()) machines.add(space.machine ?? null);
    for (const machine of machines) this.syncPinsOn(machine, cx);
  }

  /**
   * Start one serialized sync for a machine; overlaps set a rerun flag.
   * @param {string | null} machine
   * @param {object} cx
   */
  syncPinsOn(machine, cx) {
    const key = machine ?? "";
    let state = this.pinState.get(key);
    if (!state) {
      const machineSpaceIds = new Set(
        spaces().filter((space) => (space.machine ?? null) === machine).map((space) => space.id),
      );
      const owned = (shared("spaces.pinned") ?? []).filter(
        (id) => machineSpaceIds.has(id) || machineOwnsId(id, machine),
      );
      const lastSyncedFolders = new Map();
      for (const [id, folder] of Object.entries(shared("spaces.pinned_locations") ?? {})) {
        if (!(machineSpaceIds.has(id) || machineOwnsId(id, machine))) continue;
        if (typeof folder === "string" && folder.trim() !== "") lastSyncedFolders.set(id, folder);
      }
      state = { busy: false, rerun: false, lastSynced: new Set(owned), lastSyncedFolders };
      this.pinState.set(key, state);
    }
    if (state.busy) {
      state.rerun = true;
      return;
    }
    state.busy = true;
    cx.spawn(async (cx) => {
      try {
        await this.runPinSync(machine, state, cx);
      } catch {
        // Offline, missing hc or malformed output: stay silent and retry next poll.
      } finally {
        state.busy = false;
        if (state.rerun) {
          state.rerun = false;
          this.syncPinsOn(machine, cx);
        }
      }
    });
  }

  /**
   * One synchronization round for a machine: read the doc, reconcile pins and
   * locked folders against shared state, write shared location/placeholder
   * updates, then CAS any doc changes (pins and folders merged by id).
   * @param {string | null} machine
   * @param {{ lastSynced: Set<string>, lastSyncedFolders: Map<string, string> }} state
   * @param {object} cx
   */
  async runPinSync(machine, state, cx) {
    const response = await this.hcRpc(
      { jsonrpc: "2.0", id: 1, method: "doc.get", params: { name: "herdr-app" } },
      machine,
    );
    if (!response || response.error || !response.result) return;
    const doc = response.result.value ?? null;
    const {
      pinned: rawPinned,
      explicit: rawExplicit,
      lockedFolders: rawLockedFolders,
    } = readDocPins(doc);
    const machineSpaces = spaces().filter((space) => (space.machine ?? null) === machine);
    const spaceIds = new Set(machineSpaces.map((space) => space.id));
    // Remote space ids are normally machine-qualified; tolerate older/raw ids too.
    const sharedIdOf = (rawId) => {
      const prefixed = toSharedId(rawId, machine);
      return machine && !spaceIds.has(prefixed) && spaceIds.has(rawId) ? rawId : prefixed;
    };
    const docIdOf = (sharedId) => {
      if (machine && !sharedId.startsWith(`${machine}/`)) return sharedId;
      return toDocId(sharedId, machine);
    };
    const docPinned = new Set([...rawPinned].map(sharedIdOf));
    const docExplicit = new Set([...rawExplicit].map(sharedIdOf));
    const docLockedFolders = new Map();
    for (const [rawId, folder] of rawLockedFolders) docLockedFolders.set(sharedIdOf(rawId), folder);
    const allShared = new Set(shared("spaces.pinned") ?? []);
    const sharedPinned = new Set(
      [...allShared].filter((id) => spaceIds.has(id) || machineOwnsId(id, machine)),
    );
    const result = reconcilePins({
      docPinned,
      docExplicit,
      sharedPinned,
      lastSyncedPinned: state.lastSynced,
      spaceIds,
    });
    state.lastSynced = new Set(result.nextLastSyncedPinned);

    const ps = panes();
    let locs = { ...(shared("spaces.pinned_locations") ?? {}) };
    let locsChanged = false;
    let added = [];
    let removed = [];
    if (result.sharedChanged) {
      const nextAll = new Set(shared("spaces.pinned") ?? []);
      for (const id of [...nextAll]) {
        if ((spaceIds.has(id) || machineOwnsId(id, machine)) && !result.sharedPinned.has(id)) nextAll.delete(id);
      }
      for (const id of result.sharedPinned) nextAll.add(id);
      const nextList = [...nextAll];
      setShared("spaces.pinned", nextList);
      this.pinSharedSeen = JSON.stringify(nextList);
      added = [...result.sharedPinned].filter((id) => !sharedPinned.has(id));
      removed = [...sharedPinned].filter((id) => !result.sharedPinned.has(id));
      for (const id of removed) {
        if (id in locs) {
          delete locs[id];
          locsChanged = true;
        }
      }
      for (const id of added) {
        const docFolder = docLockedFolders.get(id);
        if (docFolder) {
          if (locs[id] !== docFolder) {
            locs[id] = docFolder;
            locsChanged = true;
          }
          continue;
        }
        if (locs[id]) continue;
        const space = machineSpaces.find((candidate) => candidate.id === id);
        const loc = space ? place(space, ps) : undefined;
        if (loc) {
          locs[id] = loc;
          locsChanged = true;
        }
      }
    }
    const folderResult = reconcileLockedFolders({
      docLockedFolders,
      sharedPinned: result.sharedPinned,
      sharedLocations: locs,
      lastSyncedFolders: state.lastSyncedFolders,
      spaceIds,
    });
    state.lastSyncedFolders = folderResult.nextLastSyncedFolders;
    if (folderResult.sharedChanged) {
      locs = folderResult.sharedLocations;
      locsChanged = true;
    }
    if (locsChanged) setShared("spaces.pinned_locations", locs);
    if (result.sharedChanged) {
      if (removed.length) this.closeUnpinnedPinTabs(removed, ps);
      if (added.length) this.ensurePinTabs();
    }
    if (result.sharedChanged || locsChanged) cx.notify();

    const mergedChanges = mergeDocChanges(result.docChanges, folderResult.docChanges);
    if (mergedChanges.length) {
      const rawChanges = mergedChanges.map((change) => {
        const raw = { id: docIdOf(change.id) };
        if (typeof change.pinned === "boolean") raw.pinned = change.pinned;
        if (Object.prototype.hasOwnProperty.call(change, "lockedFolder")) {
          raw.lockedFolder = change.lockedFolder;
        }
        return raw;
      });
      const written = await writeDocPinsCas((req) => this.hcRpc(req, machine), rawChanges);
      if (written?.ok) {
        state.lastSynced = applyCommittedDocChanges(state.lastSynced, result.docChanges);
        state.lastSyncedFolders = applyCommittedFolderChanges(state.lastSyncedFolders, folderResult.docChanges);
      }
    }
  }

  /**
   * Close space-pin placeholder tabs for spaces unpinned in the document,
   * leaving a placeholder alone if it is the space's only tab so the desktop
   * does not close the space itself.
   * @param {Iterable<string>} ids newly unpinned space ids
   * @param {Array<any>} ps panes snapshot
   */
  closeUnpinnedPinTabs(ids, ps = panes()) {
    const unpinned = new Set(ids);
    for (const space of spaces()) {
      if (!unpinned.has(space.id)) continue;
      const tabs = space.tabs ?? [];
      const pinTabIds = new Set(
        tabs.filter((tab) => ps.some((pane) => pane.tab === tab.id && pane.mod === "space-pin")).map((tab) => tab.id),
      );
      if (!pinTabIds.size) continue;
      const hasRegular = tabs.some((tab) => !pinTabIds.has(tab.id));
      if (!hasRegular) continue;
      for (const id of pinTabIds) run("tab.close", { id });
    }
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window()?.visible && window()?.active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (!asks || this.folded.has(JSON.parse(k)[0])) continue;
        const repoKey = this.git[k]?.repo ? JSON.parse(this.git[k].repo) : null;
        const watched = repoKey && !repoKey[0] && this.watching.has(repoKey[1]);
        const fallback = watched ? FALLBACK_WATCHED : FALLBACK_UNWATCHED;
        if (now - (this.checked[k] ?? 0) > fallback) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) {
          const next = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
          if (JSON.stringify(next) !== JSON.stringify(this.machines)) {
            this.machines = next;
            cx.notify();
          }
        }
      } catch {}
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        for (const key of keys) await this.check(key, cx);
      }
      const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
      for (const repo of this.watching.keys()) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      cx.notify();
    });
  }

  /**
   * One place's git: branch, ahead/behind, its repo.
   * If rev-parse fails, marks the key unsure, preserves previous git info, and returns.
   */
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // No optional locks: a status that touched the index would wake the watch again.
      // Writes nothing under .git (index lock, fsmonitor cookie): watch() would wake on it.
      const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], { cwd, on });
      if (r.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.stderr)) this.unsure.add(key);
        delete this.gitMeta[key];
        this.git[key] = null;
        return;
      }
      let meta = this.gitMeta[key];
      if (!meta) {
        // The repo's own .git folder names it; a worktree's top differs from it.
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on });
        if (top.code !== 0 || common.code !== 0) {
          this.unsure.add(key);
          this.git[key] ??= null;
          return;
        }
        const rawRepo = common.stdout.trim();
        const name = rawRepo.endsWith("/.git") ? base(rawRepo.slice(0, -5)) : base(rawRepo).replace(/\.git$/, "");
        meta = {
          rawRepo,
          name,
          repo: JSON.stringify([on, rawRepo]),
          linked: rawRepo !== `${top.stdout.trim()}/.git`,
        };
        this.gitMeta[key] = meta;
      }
      const info = {
        name: meta.name, branch: null, ahead: 0, behind: 0,
        conflicts: 0, staged: 0, unstaged: 0, untracked: 0,
        repo: meta.repo, linked: meta.linked,
      };
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
        else if (line.startsWith("# branch.ab ")) {
          const [a, b] = line.slice(12).split(" ");
          info.ahead = Math.abs(parseInt(a, 10)) || 0;
          info.behind = Math.abs(parseInt(b, 10)) || 0;
        }
        // Porcelain v2: one line per change, its two status letters in columns 3-4.
        else if (line.startsWith("? ")) info.untracked += 1;
        else if (line.startsWith("u ")) info.conflicts += 1;
        else if (line.startsWith("1 ") || line.startsWith("2 ")) {
          if (line[2] !== ".") info.staged += 1;
          if (line[3] !== ".") info.unstaged += 1;
        }
      }
      this.git[key] = info;
      if (!on) this.watch(meta.rawRepo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  /**
   * Watch a local git repo folder for changes.
   * Tracks active loops via Map<repo, token> so stale loops terminate when a repo is revisited.
   */
  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const token = {};
    this.watching.set(repo, token);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.get(repo) === token) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.get(repo) === token) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch {
        if (this.watching.get(repo) === token) this.watching.delete(repo);
      }
    });
  }

  /**
   * Reads which OPTIONAL_MODS are installed and redraws when that changed.
   * @param {object} cx
   */
  probeMods(cx) {
    cx.spawn(async (cx) => {
      const found = await Promise.all(OPTIONAL_MODS.map(installed));
      const next = Object.fromEntries(OPTIONAL_MODS.map((name, i) => [name, found[i]]));
      if (OPTIONAL_MODS.some((name) => next[name] !== this.mods[name])) {
        this.mods = next;
        cx.notify();
      }
    });
  }

  // The header search: opening it clears any previous query and focuses the
  // field; closing it clears the filter and hands the keyboard back to the list.
  openSearch(cx) {
    this.searching = true;
    this.query = "";
    this.searchInput.set_value("");
    cx.notify();
    this.searchInput.focus();
    // The field mounts on the next frame; ask again once it is on screen.
    cx.timer.after(50, () => { if (this.searching) this.searchInput.focus(); });
  }

  closeSearch(cx) {
    this.searching = false;
    this.query = "";
    this.searchInput.set_value("");
    this.handle.focus();
    cx.notify();
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    if (this.mods["space-menu"]) openOverlay({ mod: "space-menu", kind: "popup", width: 240, height: 320, props: { space: w.id } });
    else openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  sortMenu(t) {
    const on = sortOf().id;
    const pinFirst = pinnedFirst();
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort spaces"))
      .children(SORTS.map((s) => h_flex()
        .id(`space-sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .tooltip(s.tip)
        .on_click(() => {
          setShared("spaces.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))))
      .child(div().h(1).mx(8).my(4).flex_none().bg(t.border))
      .child(h_flex()
        .id("space-sort-pinned-first")
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .tooltip("Keep pinned spaces above the rest while a sort is active")
        .on_click((_e, cx) => {
          setShared("spaces.pinned_first", !pinFirst);
          cx.notify();
        })
        .child(svg("mods/spaces-plus/pin.svg").size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child("Keep pinned spaces first"))
        .child(div()
          .size(14)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(3)
          .border_1()
          .border_color(pinFirst ? t.accent : t.border)
          .bg(pinFirst ? t.accent : t.popover)
          .when(pinFirst, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(10).flex_none().text_color(t.accent_foreground)))));
  }

  // Spaces in order, each worktree space moved under its main checkout's. With
  // a sort other than manual, the top-level rows and each repo's worktrees are
  // ordered by that key; the repo row borrows its worktrees' numbers so a dirty
  // or blocked worktree lifts the whole repo into view. `query` keeps only the
  // spaces whose name matches, plus the main checkout of a matching worktree.
  ordered(query = "") {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null })).filter((r) => this.shown.has(r.w.id));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const sort = sortOf();
    const pinnedIds = new Set(shared("spaces.pinned") ?? []);
    const pinFirst = sort.id !== "manual" && pinnedFirst();
    const kidsOf = (r) => (r.g && !r.g.linked ? list.filter((k) => nested(k) && k.g.repo === r.g.repo) : []);
    const key = new Map();
    const pin = new Map(); // 1 when the row, or a worktree under it, is pinned
    for (const r of list) {
      const kids = kidsOf(r);
      pin.set(r, pinnedIds.has(r.w.id) || kids.some((k) => pinnedIds.has(k.w.id)) ? 1 : 0);
      if (sort.id === "priority") key.set(r, Math.max(rankOf(r.w), ...kids.map((k) => rankOf(k.w))));
      else if (sort.id === "dirty") key.set(r, changesOf(r.g) + kids.reduce((n, k) => n + changesOf(k.g), 0));
      else if (sort.id === "unpushed") key.set(r, unpushedOf(r.g) + kids.reduce((n, k) => n + unpushedOf(k.g), 0));
      else if (sort.id === "activity") key.set(r, Math.max(this.activity.at(r.w), ...kids.map((k) => this.activity.at(k.w))));
      else if (sort.id === "name") key.set(r, r.w.name.toLocaleLowerCase());
      else key.set(r, r.i);
    }
    const cmp = (x, y) => {
      if (sort.id === "manual") return x.i - y.i;
      if (pinFirst) {
        const d = pin.get(y) - pin.get(x);
        if (d) return d;
      }
      const a = key.get(x), b = key.get(y);
      if (sort.id === "name") return String(a).localeCompare(String(b)) || x.i - y.i;
      return b - a || x.i - y.i;
    };
    const top = list.filter((r) => !nested(r));
    if (sort.id !== "manual") top.sort(cmp);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of top) {
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = [...kidsOf(r)];
      if (sort.id !== "manual") kids.sort(cmp);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    return matchingSpaces(out, query);
  }

  // The rows, under a header per machine once one isn't this computer. While a
  // search is active, groups with no match disappear, folding is ignored, and
  // the local computer keeps no header of its own.
  grouped(t, collapsed, query = "") {
    const rows = this.ordered(query);
    const searching = Boolean(query.trim());
    if (searching && !rows.length) {
      return [div().id("space-no-match").px(10).py(10).text_size(12).text_color(t.dim).child(`No spaces match "${query.trim()}"`)];
    }
    const draw = (r) => (collapsed ? this.compact(r, t) : this.row(r, t));
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => div().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(8).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) return loading(null) && !rows.length ? [loadingRow(null)] : rows.map(draw);
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      if (searching && !mine.length) return [];
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const folded = !searching && this.folded.has(m);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 2 : 8).gap(7).items_center().text_size(11).text_color(t.dim)
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none())
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .child(svg("mods/workspace-chrome/plus.svg").size(12)).when(!collapsed, el => el.child("New space there"));
      if (!collapsed && rebuilt) return [head];
      const body = folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : empty];
      if (searching && m === null) return body;
      return [head, ...body];
    });
  }

  // The small line under the name: the repo when the name doesn't already say
  // it, then the checked-out branch. Unlike before, main/master stay visible:
  // the branch is the one git fact a space row should always tell.
  gitText(g, tree, name) {
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const repo = tree || same(g.name) ? "" : g.name;
    const branch = g.branch ?? "detached";
    return [repo, branch].filter(Boolean).join(" \u00b7 ");
  }

  // The name takes one color, most urgent first: merging conflicts in red,
  // commits still to push in green (matching ↑n), then any local work — staged,
  // modified, or untracked — in orange. The tooltip keeps every count.
  gitTint(g, t) {
    if (!g) return undefined;
    if (g.conflicts > 0) return t.ansi1;
    if (g.ahead > 0) return t.ansi2;
    if (g.staged + g.unstaged + g.untracked > 0) return t.ansi3;
    return undefined;
  }

  gitSummary(g) {
    if (!g) return undefined;
    const parts = GIT_STATES
      .filter((s) => g[s.key] > 0)
      .map((s) => plural(g[s.key], s.one, s.many));
    return parts.length ? parts.join(", ") : undefined;
  }

  // Commits still to push or pull, right of the branch. The dots that used to
  // sit here now tint the space name instead.
  gitArrows(g, t) {
    return h_flex()
      .flex_none()
      .gap(4)
      .items_center()
      .text_size(10.5)
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).tooltip(plural(g.ahead, "commit to push", "commits to push")).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).tooltip(plural(g.behind, "commit to pull", "commits to pull")).child(`\u2193${g.behind}`)));
  }

  gitLine(g, tree, name, t) {
    const text = this.gitText(g, tree, name);
    return h_flex()
      .h(13)
      .flex_none()
      .min_w(0)
      .gap(6)
      .items_center()
      .pl(tree ? 44 : 27)
      .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).tooltip(text).child(text))
      .child(this.gitArrows(g, t));
  }

  row({ w, i, g, tree }, t) {
    const on = w.active;
    const pinned = (shared("spaces.pinned") ?? []).includes(w.id);
    const tint = this.gitTint(g, t) ?? t.foreground;
    const summary = this.gitSummary(g);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree, g }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === i && this.over !== i, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === i && this.pressed !== i, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(this.pressed < i, line => line.bottom(0))
          .when(this.pressed > i, line => line.top(0)),
      ))
      .when(this.sortId === "manual", (el) => el
        .on_mouse_down("left", () => {
          this.pressed = i;
          this.over = i;
        })
        .on_mouse_move((_e, cx) => {
          const source = spaces()[this.pressed];
          const over = source && (source.machine ?? null) === (w.machine ?? null) ? i : null;
          if (this.pressed !== null && this.over !== over) {
            this.over = over;
            cx.notify();
          }
        })
        .on_mouse_up("left", (_e, cx) => {
          const from = this.pressed;
          const over = this.over;
          this.pressed = null;
          this.over = null;
          if (from !== null && over === i && from !== i) run("space.move", { id: spaces()[from].id, index: i + 1 });
          else if (from === i) run("space.select", { id: w.id });
          cx.notify();
        }))
      .when(this.sortId !== "manual", (el) => el.on_click(() => run("space.select", { id: w.id })))
      .on_mouse_down("right", () => this.menu(w))
      .child(
        v_flex()
          .min_w(0)
          .child(
            h_flex()
              .gap(9)
              .items_center()
              .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).text_color(t.dim)))
              .child(div().flex_shrink(0).max_w(150).truncate().text_color(tint)
                .when(Boolean(summary), el => el.tooltip(summary))
                .child(w.name))
              .when(pinned, el => el.child(svg("mods/spaces-plus/pin.svg").size(11).flex_none().text_color(t.accent)))
              .when(!g, el => el.child(div().flex_1())),
          )
          .when(Boolean(g), el => el.child(this.gitLine(g, tree, w.name, t))),
      );
  }

  compact({ w, i }, t) {
    const pinned = (shared("spaces.pinned") ?? []).includes(w.id);
    return h_flex()
      .id(`space-${w.id}`)
      .h(26)
      .flex_none()
      .justify_center()
      .gap(4)
      .when(w.active, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => run("space.select", { id: w.id }))
      .child(div().text_color(w.active ? t.foreground : t.muted).child(String(i + 1)))
      .when(pinned, el => el.child(svg("mods/spaces-plus/pin.svg").size(10).flex_none().text_color(t.accent)))
      .child(div().text_color(tone(t, w.status)).child(glyph(w.status)));
  }

  render() {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const searching = !collapsed && this.searching;
    const query = searching ? this.query : "";
    const sort = sortOf();
    this.sortId = sort.id;
    if (sort.id !== "manual") {
      this.pressed = null;
      this.over = null;
    }
    const sp = spaces();
    const pinnedIds = new Set(shared("spaces.pinned") ?? []);
    const pinnedLocs = { ...(shared("spaces.pinned_locations") ?? {}) };
    let locsChanged = false;
    const ps = panes();
    for (const p of sp) {
      if (pinnedIds.has(p.id) && !pinnedLocs[p.id]) {
        const tabs = new Set((p.tabs ?? []).map((c) => c.id));
        const current = ps.find((pane) => tabs.has(pane.tab) && pane.cwd)?.cwd || p.folder;
        if (current) {
          pinnedLocs[p.id] = current;
          locsChanged = true;
        }
      }
    }
    for (const id of Object.keys(pinnedLocs)) {
      if (!pinnedIds.has(id)) {
        delete pinnedLocs[id];
        locsChanged = true;
      }
    }
    if (locsChanged) setShared("spaces.pinned_locations", pinnedLocs);
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.searching) {
          this.closeSearch(cx);
          cx.stop_propagation();
        }
      })
      .child(h_flex().h(31).pl(searching ? 10 : 16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(searching, el => el.child(h_flex().flex_1().min_w(0).h(24).pl(7).pr(2).gap(6).items_center().rounded(6)
          .border_1().border_color(this.searchFocused ? t.accent : t.input).bg(t.background)
          .on_mouse_down("left", () => this.searchInput.focus())
          .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).h_full().child(Input.new(this.searchInput).h_full().text_size(12).text_color(t.foreground)))))
        .when(!searching, el => el.child("Spaces"))
        .child(h_flex().flex_none().gap(2).items_center()
          .when(!collapsed && !searching, el => el.child(div().id("space-search").size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.openSearch(cx))
            .tooltip("Search spaces")
            .child(svg("mods/workspace-chrome/search.svg").size(14))))
          .when(!collapsed && !searching, el => el.child(div().id("space-sort").size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => openOverlay({ mod: "spaces-plus", kind: "popup", width: 240, height: 268, props: { sortMenu: true } }))
            .tooltip(`Sort spaces: ${sort.label}${pinnedFirst() && sort.id !== "manual" ? " · pinned first" : ""}`)
            .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14))))
          .when(!searching, el => el.child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(14))))
          .when(searching, el => el.child(div().id("space-search-close").size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.closeSearch(cx))
            .tooltip("Close search (Esc)")
            .child(svg("mods/workspace-chrome/x.svg").size(13))))))
      .child(v_flex().flex_1().min_h(0).px(8).pb(14).overflow_y_scrollbar().mode("always")
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(this.grouped(t, collapsed, query)));
  }
}
