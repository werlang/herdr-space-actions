// New tab / agent menu clone that starts terminals and agents in the space's
// folder (or locked pinned folder) instead of the focused terminal's cd folder.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, panes, knownAgents, run, openOverlay, closeOverlay, props, window, keys, shared, setShared, appHome, readTextFile } from "herdr";

/**
 * The worktree dialog: `worktree-plus` when installed, else Herdr's own
 * `worktree` (same props). Read once per menu; the popup is short-lived.
 * @returns {Promise<string>}
 */
const worktreeMod = () => readTextFile(`${appHome()}/mods/worktree-plus/mod.json`)
  .then((text) => (typeof text === "string" ? "worktree-plus" : "worktree"))
  .catch(() => "worktree");

/**
 * Whether the optional `agent-chat` mod is installed. Its tab opens a fresh
 * harness-agnostic conversation (`props.agnostic`) with no terminal attached.
 * @returns {Promise<boolean>}
 */
const chatMod = () => readTextFile(`${appHome()}/mods/agent-chat/mod.json`)
  .then((text) => typeof text === "string")
  .catch(() => false);

/**
 * Whether `file-editor`'s right group can host standalone mod tabs such as
 * Agent Chat. Older builds only consume terminal requests from the queue.
 * @returns {Promise<boolean>}
 */
const groupChats = () => readTextFile(`${appHome()}/mods/file-editor/mod.json`)
  .then((text) => JSON.parse(text)?.rightGroupChats === true)
  .catch(() => false);

// The last agents each machine reported, shown at once while knownAgents() checks again.
const KNOWN = "new-menu.agents";

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && (b.action === name || (name === "tab.new" && b.action === "spaces-plus.newTerminal")));
  if (!k?.keys.trim()) return "";
  const mac = window()?.platform === "macos";
  const names = mac ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" } : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return k.keys.trim().split(/\s+/).map(stroke => {
    const parts = stroke.split("-");
    let key = parts.pop();
    if (key === "") { key = "-"; parts.pop(); }
    const held = new Set(parts.map(m => alias[m.toLowerCase()] ?? m.toLowerCase()));
    if (/^[A-Z]$/.test(key)) held.add("shift");
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return [...Object.keys(names).filter(m => held.has(m)).map(m => names[m]), label].join(mac ? "" : "+");
  }).join(" ");
}

// Where a space is now: a pinned space's locked folder, else its first terminal's
// live folder (so a `cd` in an unpinned space counts), else where it was made.
function spaceFolder(space) {
  if (!space) return undefined;
  const pinnedLoc = (shared("spaces.pinned_locations") ?? {})[space.id];
  if (pinnedLoc) return pinnedLoc;
  const tabs = new Set((space.tabs ?? []).map(tab => tab.id));
  return panes().find(pane => tabs.has(pane.tab) && pane.cwd)?.cwd || space.folder || undefined;
}

export default class NewMenuPlus extends View {
  init(_props, cx) {
    const machine = spaces().find(s => s.active)?.machine;
    const where = machine ?? "";
    this.agents = shared(KNOWN)?.[where] ?? [];
    this.worktree = "worktree";
    cx.spawn(async () => { this.worktree = await worktreeMod(); });
    this.chat = false;
    this.groupChat = false;
    cx.spawn(async cx => {
      [this.chat, this.groupChat] = await Promise.all([chatMod(), groupChats()]);
      cx.notify();
    });
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (props()?.overlay) setShared("new-menu.open", props().overlay);
    cx.timer.after(50, () => this.handle.focus());
    cx.timer.after(200, () => this.handle.focus());
    cx.spawn(async cx => {
      try {
        this.agents = await knownAgents({ on: machine });
        setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
      }
      catch { this.failed = true; }
      cx.notify();
    });
  }
  /** Send session creation to the selected group, keeping keyboard and mouse actions identical. */
  startTab(space, folder, agent, rightGroup) {
    const request = { space: space?.id, ...(folder ? { folder } : {}), ...(agent ? { name: agent.name, argv: agent.run } : {}) };
    if (!rightGroup) {
      run("tab.new", request);
      return;
    }
    if (!space) return;
    const requests = shared("tabs.rightGroupRequests") ?? [];
    setShared("tabs.rightGroupRequests", [...requests, { ...request, name: agent?.name ?? "Terminal" }]);
  }

  /**
   * Opens a fresh Agent Chat in the active space. `agnostic: true` starts an
   * unattached conversation that spawns its harness only on the first prompt.
   * In the split group the request goes through the right-group queue instead.
   * @param {any} space active space
   * @param {boolean} [rightGroup=false] open as a tab in the split group
   */
  startChat(space, rightGroup = false) {
    const tabProps = { agnostic: true };
    if (!rightGroup) {
      run("tab.new", {
        space: space?.id,
        name: "Agent Chat",
        mod: "agent-chat",
        props: tabProps,
      });
      return;
    }
    if (!space) return;
    const requests = shared("tabs.rightGroupRequests") ?? [];
    setShared("tabs.rightGroupRequests", [...requests, {
      space: space.id,
      name: "Agent Chat",
      mod: "agent-chat",
      props: tabProps,
    }]);
  }

  row(id, icon, name, action, hint = "", enabled = true) {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(enabled, el => el.hover(s => s.bg(t.selected)))
      .on_click(() => { if (enabled) { setShared("new-menu.open", null); closeOverlay(props().overlay); action(); } })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }
  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const folder = spaceFolder(space);
    const splitGroup = props()?.splitGroup === true;
    const rightGroup = props()?.rightGroup === true;
    const showChat = this.chat && (!rightGroup || this.groupChat);
    const extraRow = Number(splitGroup || rightGroup) + Number(showChat);
    const byName = (a, b) => (a.name ?? "").localeCompare(b.name ?? "");
    const installed = this.agents.filter(a => a.installed).sort(byName);
    const choices = [...installed, ...this.agents.filter(a => !a.installed).sort(byName).slice(0, 2)];
    return v_flex().min_h(0).w_full().h(Math.min(491 + extraRow * 31, 167 + (Math.max(1, choices.length) + extraRow) * 31)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e) => {
        if (e.modifiers.control || e.modifiers.platform) return;
        if (e.key === "t" || e.key === "T") {
          setShared("new-menu.open", null);
          closeOverlay(props().overlay);
          this.startTab(space, folder, null, rightGroup);
          return;
        }
        if (showChat && (e.key === "c" || e.key === "C")) {
          setShared("new-menu.open", null);
          closeOverlay(props().overlay);
          this.startChat(space, rightGroup);
          return;
        }
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        setShared("new-menu.open", null);
        closeOverlay(props().overlay);
        this.startTab(space, folder, agent, rightGroup);
      })
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => this.startTab(space, folder, null, rightGroup), "T"))
      .when(showChat, (element) => element.child(this.row(
        "chat",
        svg("mods/new-menu-plus/chat.svg").size(14),
        "Agent Chat",
        () => this.startChat(space, rightGroup),
        "C",
      )))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14), a.name,
          () => this.startTab(space, folder, a, rightGroup), a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed)))
        .when(this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not load agents" : "Checking installed agents…"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .when(splitGroup, (element) => element.child(this.row(
        "split-group-right",
        svg("mods/new-menu-plus/split-right.svg").size(14),
        "Add Split Group to the Right",
        () => run("layout.show", { id: props()?.splitGroupId ?? "file-editor-group" }),
      )))
      .when(rightGroup, (element) => element.child(this.row(
        "open-group-file",
        svg("mods/files/file.svg").size(14),
        "Open File…",
        () => openOverlay({ mod: "file-editor", kind: "popup", width: 420, height: 520, props: { fileGroupPicker: true } }),
      )))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), shortcut("space.new")))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree…", () => openOverlay({ mod: this.worktree, kind: "dialog", width: 460, height: 280, props: { space: space?.id, folder, action: "new" } }), "", Boolean(space)))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: this.worktree, kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder, action: "open" } }), "", Boolean(space)));
  }
}
