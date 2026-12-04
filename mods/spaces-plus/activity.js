// Last-activity tracking for spaces-plus.
// Counts real work in a space — agent state changes, terminal commands,
// opening/closing tabs, and git worktree changes — while ignoring plain
// space/tab focus clicks.

/**
 * Latest Herdr-reported state-change timestamp across a space's tabs.
 * @param {{ tabs?: Array<{ changed_at?: number | null, working_since?: number | null }> }} w
 * @returns {number}
 */
export function tabActivityAt(w) {
  let max = 0;
  for (const tab of w.tabs ?? []) {
    if (tab.changed_at && tab.changed_at > max) max = tab.changed_at;
    if (tab.working_since && tab.working_since > max) max = tab.working_since;
  }
  return max;
}

/**
 * Fingerprint of a space's tabs and terminal panes, excluding focus/active flags
 * so simply clicking a space does not count as activity.
 * @param {{ tabs?: Array<{ id: string, status?: string | null }> }} w
 * @param {Array<{ terminal: string | null, pane: string, status?: string | null, title?: string, cwd?: string | null, program?: { key?: string, name?: string } }>} spacePanes
 * @returns {string}
 */
export function spaceFingerprint(w, spacePanes) {
  const tabs = (w.tabs ?? [])
    .map((t) => `${t.id}:${t.status ?? ""}`)
    .sort()
    .join(",");
  const terms = spacePanes
    .filter((p) => p.terminal !== null)
    .map((p) => `${p.pane}:${p.status ?? ""}:${p.program?.key ?? ""}:${p.program?.name ?? ""}:${p.title ?? ""}:${p.cwd ?? ""}`)
    .sort()
    .join("|");
  return `${tabs}#${terms}`;
}

/**
 * Fingerprint of a space's git status. Returns null when git info is not yet loaded.
 * @param {{ branch?: string | null, ahead?: number, behind?: number, conflicts?: number, staged?: number, unstaged?: number, untracked?: number } | null | undefined} g
 * @returns {string | null}
 */
export function gitFingerprint(g) {
  if (!g) return null;
  return `${g.branch ?? ""}|${g.ahead ?? 0}|${g.behind ?? 0}|${g.conflicts ?? 0}|${g.staged ?? 0}|${g.unstaged ?? 0}|${g.untracked ?? 0}`;
}

/**
 * Create an in-memory activity tracker seeded with persisted timestamps.
 * @param {Record<string, number>} [initial] persisted `{ [spaceId]: timestampMs }`
 */
export function createActivityTracker(initial = {}) {
  /** @type {Record<string, number>} */
  const timestamps = {};
  for (const [id, ts] of Object.entries(initial)) {
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) timestamps[id] = ts;
  }
  const prevSnap = new Map();
  const prevGit = new Map();
  let initialized = false;

  return {
    /**
     * Inspect current spaces, panes, and git map; update timestamps when real
     * activity occurred. Returns true if any timestamp changed.
     * @param {Array<any>} sp spaces()
     * @param {Array<any>} ps panes()
     * @param {Record<string, any>} gitBySpace map of space.id -> git status object (or null/undefined)
     * @param {number} [now]
     * @returns {boolean}
     */
    update(sp, ps, gitBySpace, now = Date.now()) {
      const panesByTab = new Map();
      for (const p of ps) {
        let list = panesByTab.get(p.tab);
        if (!list) {
          list = [];
          panesByTab.set(p.tab, list);
        }
        list.push(p);
      }

      let changed = false;
      for (const w of sp) {
        const spacePanes = [];
        for (const t of w.tabs ?? []) {
          const list = panesByTab.get(t.id);
          if (list) spacePanes.push(...list);
        }
        const snap = spaceFingerprint(w, spacePanes);
        const git = gitFingerprint(gitBySpace[w.id]);
        const tabTs = tabActivityAt(w);

        let bump = false;
        if (!prevSnap.has(w.id)) {
          // Existing spaces at startup establish a baseline without bumping;
          // spaces created after startup count as new activity.
          if (initialized) bump = true;
        } else if (prevSnap.get(w.id) !== snap) {
          bump = true;
        }
        prevSnap.set(w.id, snap);

        if (git !== null) {
          if (prevGit.has(w.id) && prevGit.get(w.id) !== git) bump = true;
          prevGit.set(w.id, git);
        }

        const prevTs = timestamps[w.id] ?? 0;
        const nextTs = Math.max(prevTs, tabTs, bump ? now : 0);
        if (nextTs > prevTs) {
          timestamps[w.id] = nextTs;
          changed = true;
        }
      }

      initialized = true;
      return changed;
    },

    /**
     * Last activity timestamp (ms) for a space.
     * @param {any} w
     * @returns {number}
     */
    at(w) {
      return Math.max(timestamps[w.id] ?? 0, tabActivityAt(w));
    },

    /**
     * Plain object suitable for JSON persistence in localStorage.
     * @returns {Record<string, number>}
     */
    data() {
      return { ...timestamps };
    },
  };
}
