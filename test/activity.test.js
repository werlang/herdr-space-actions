import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createActivityTracker } from "../mods/spaces-plus/activity.js";

const space = (id, tabs = [{ id: `${id}-t1`, status: null, active: false, changed_at: null }], active = false) => ({
  id,
  active,
  tabs,
});

const pane = (tab, overrides = {}) => ({
  pane: `${tab}-p1`,
  terminal: `${tab}-term1`,
  tab,
  title: "zsh",
  cwd: "/repo",
  status: null,
  focused: false,
  program: { key: "shell", name: "zsh" },
  ...overrides,
});

const git = (overrides = {}) => ({
  branch: "main",
  ahead: 0,
  behind: 0,
  conflicts: 0,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  ...overrides,
});

describe("createActivityTracker", () => {
  it("preserves persisted timestamps on startup without bumping existing spaces", () => {
    const tracker = createActivityTracker({ s1: 1000, s2: 2000 });
    const sp = [space("s1"), space("s2")];
    const ps = [pane("s1-t1"), pane("s2-t1")];

    assert.equal(tracker.update(sp, ps, {}, 5000), false);
    assert.equal(tracker.at(sp[0]), 1000);
    assert.equal(tracker.at(sp[1]), 2000);
  });

  it("ignores clicking/focusing a space or pane", () => {
    const tracker = createActivityTracker({ s1: 1000 });
    const s1 = space("s1", [{ id: "s1-t1", status: null, active: false, changed_at: null }], false);
    tracker.update([s1], [pane("s1-t1", { focused: false })], {}, 2000);

    const s1Clicked = space("s1", [{ id: "s1-t1", status: null, active: true, changed_at: null }], true);
    assert.equal(tracker.update([s1Clicked], [pane("s1-t1", { focused: true })], {}, 3000), false);
    assert.equal(tracker.at(s1Clicked), 1000);
  });

  it("counts terminal commands (program, title, or cwd change) as activity", () => {
    const tracker = createActivityTracker({ s1: 1000 });
    const sp = [space("s1")];
    tracker.update(sp, [pane("s1-t1")], {}, 2000);

    assert.equal(
      tracker.update(sp, [pane("s1-t1", { program: { key: "nvim", name: "Neovim" } })], {}, 3000),
      true
    );
    assert.equal(tracker.at(sp[0]), 3000);
  });

  it("counts opening and closing tabs as activity", () => {
    const tracker = createActivityTracker({ s1: 1000 });
    const s1 = space("s1", [{ id: "t1", status: null, changed_at: null }]);
    tracker.update([s1], [pane("t1")], {}, 2000);

    const s1Added = space("s1", [
      { id: "t1", status: null, changed_at: null },
      { id: "t2", status: null, changed_at: null },
    ]);
    assert.equal(tracker.update([s1Added], [pane("t1"), pane("t2")], {}, 3000), true);
    assert.equal(tracker.at(s1Added), 3000);

    assert.equal(tracker.update([s1], [pane("t1")], {}, 4000), true);
    assert.equal(tracker.at(s1), 4000);
  });

  it("counts git worktree changes but ignores initial git load", () => {
    const tracker = createActivityTracker({ s1: 1000 });
    const sp = [space("s1")];
    const ps = [pane("s1-t1")];
    tracker.update(sp, ps, {}, 2000);

    // Initial git status arrives: establishes baseline, does not bump.
    assert.equal(tracker.update(sp, ps, { s1: git() }, 3000), false);
    assert.equal(tracker.at(sp[0]), 1000);

    // Working tree becomes dirty: counts as activity.
    assert.equal(tracker.update(sp, ps, { s1: git({ unstaged: 1 }) }, 4000), true);
    assert.equal(tracker.at(sp[0]), 4000);
  });

  it("counts agent state changes and persists across restarts", () => {
    const tracker = createActivityTracker({});
    const s1 = space("s1", [{ id: "t1", status: "idle", changed_at: null }]);
    tracker.update([s1], [pane("t1", { status: "idle" })], {}, 2000);

    const s1Working = space("s1", [{ id: "t1", status: "working", changed_at: 3500 }]);
    assert.equal(tracker.update([s1Working], [pane("t1", { status: "working" })], {}, 3000), true);
    assert.equal(tracker.at(s1Working), 3500);

    // Simulate restart with persisted data
    const restored = createActivityTracker(tracker.data());
    assert.equal(restored.at(space("s1")), 3500);
  });
});
