// The New tab placeholder a pinned space keeps when every terminal/agent closes.
// It is a normal mod tab (`tab.new { mod: "space-pin" }`), so the space survives
// an empty tab set. It also offers terminal/agent shortcuts for that space.
// Right-click the space to unpin it.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, spaces, panes, focused, run, theme, shared, setShared, knownAgents, window, keys, nextCommand, appHome, readTextFile } from "herdr";

/**
 * Whether the optional `agent-chat` mod is installed. Its tab opens a fresh
 * harness-agnostic conversation (`props.agnostic`) with no terminal attached.
 * @returns {Promise<boolean>}
 */
const chatInstalled = () => readTextFile(`${appHome()}/mods/agent-chat/mod.json`)
  .then((text) => typeof text === "string")
  .catch(() => false);

// The last agents each machine reported, shared with new-menu / new-menu-plus.
const KNOWN = "new-menu.agents";
// A timestamp other mods (tabs-ref's cmd+t) bump to ask the visible placeholder
// for the keyboard again, even when it is already on screen.
const FOCUS_REQUEST = "space-pin.focus";
// How long one focus request keeps retrying until the handle is really focused.
const FOCUS_WINDOW_MS = 400;

function shortcut(name) {
  const k = keys().find((b) => b.section === "global" && (b.action === name || (name === "tab.new" && b.action === "spaces-plus.newTerminal")));
  if (!k?.keys.trim()) return "";
  const mac = window()?.platform === "macos";
  const names = mac ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" } : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return k.keys.trim().split(/\s+/).map((stroke) => {
    const parts = stroke.split("-");
    let key = parts.pop();
    if (key === "") { key = "-"; parts.pop(); }
    const held = new Set(parts.map((m) => alias[m.toLowerCase()] ?? m.toLowerCase()));
    if (/^[A-Z]$/.test(key)) held.add("shift");
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return [...Object.keys(names).filter((m) => held.has(m)).map((m) => names[m]), label].join(mac ? "" : "+");
  }).join(" ");
}

function place(space) {
  const pinned = (shared("spaces.pinned") ?? []).includes(space.id);
  if (pinned) {
    const loc = (shared("spaces.pinned_locations") ?? {})[space.id];
    if (loc) return loc;
  }
  const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
  return panes().find((pane) => tabs.has(pane.tab) && pane.cwd)?.cwd || space.folder;
}

export default class SpacePin extends View {
  /**
   * True only while THIS copy's own placeholder tab is the one on screen.
   * Every pinned space keeps its own copy alive (hidden), and all copies share
   * the same timers: without the `props().space` check each hidden copy would
   * call `focus()` on its unrendered handle and steal the keyboard back from
   * the visible one, so the visible placeholder never kept it.
   */
  isViewVisible() {
    if (!window()?.visible) return false;
    const mine = props()?.space;
    // The 50ms timer asks this in every hidden copy too. focused() is small,
    // while spaces() and panes() copy Herdr's whole state: rule those out first.
    const shownSpace = focused()?.space;
    if (mine && shownSpace && shownSpace !== mine) return false;
    const space = spaces().find((s) => s.active);
    if (!space) return false;
    if (mine && mine !== space.id) return false;
    const activeTab = (space.tabs ?? []).find((t) => t.active);
    if (!activeTab) return false;
    const allPanes = panes();
    return allPanes.some((pane) => pane.tab === activeTab.id && pane.mod === "space-pin");
  }

  /**
   * Whether a GPUI dialog (`window.open_dialog`) is open. The `window` imported
   * from "herdr" is the window-info *function* and shadows the GPUI global, so
   * `window.has_active_dialog` is undefined there and calling it throws (which
   * killed both the focus timer and the `focus` command loop). Read the global.
   * Herdr overlays (`openOverlay`) are not GPUI dialogs and are not seen here;
   * they are handled by the short focus window in `armFocus` instead.
   * @returns {boolean}
   */
  hasDialog() {
    try {
      return Boolean(globalThis.window?.has_active_dialog?.());
    } catch {
      return false;
    }
  }

  /**
   * Ask for the keyboard for a short window (FOCUS_WINDOW_MS). The timer keeps
   * retrying until the handle is really focused (the first try can land before
   * the freshly selected tab is painted, and is then lost), then stops. It never
   * keeps pulling focus afterwards, so a modal or rename input opened later
   * keeps its keyboard.
   */
  armFocus() {
    this.focusUntil = Date.now() + FOCUS_WINDOW_MS;
  }

  /**
   * Short-lived 50ms retry loop active only while a focus request is armed
   * and this copy is visible without focus. Stops as soon as focus lands or
   * the window expires.
   */
  startFocusRetry(cx) {
    if (this.focusRetryActive) return;
    this.focusRetryActive = true;
    const step = (stepCx) => {
      if (Date.now() > this.focusUntil || !this.isViewVisible() || this.hasDialog()) {
        this.focusRetryActive = false;
        return;
      }
      if (this.handle?.is_focused()) {
        this.focusUntil = 0;
        this.focusRetryActive = false;
        return;
      }
      this.takeFocus();
      stepCx.timer.after(50, step);
    };
    cx.timer.after(50, step);
  }

  /**
   * Moves the keyboard to this placeholder. Called only from the timer while
   * armed, never from render.
   */
  takeFocus() {
    const tab = spaces().find((s) => s.active)?.tabs?.find((t) => t.active);
    const pane = panes().find((p) => p.mod === "space-pin" && p.tab === tab?.id);
    if (pane && !pane.focused) run("pane.focus", { pane: pane.pane });
    this.handle?.focus();
  }

  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.focusUntil = 0;
    this.focusRetryActive = false;
    this.wasVisible = false;
    this.focusRequest = shared(FOCUS_REQUEST);

    // Herdr sends "focus" on pane.go onto this copy and when a popup over it
    // closes: that is how the keyboard comes back after a modal, without polling.
    // The view is already painted then, so one take is enough (no retry window:
    // a popup that closes because it opened a dialog must not fight that dialog).
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus" && this.isViewVisible() && !this.hasDialog()) {
          this.takeFocus();
          cx.notify();
        }
      }
    });

    // Focus is taken here, from a timer (never in render/layout, where
    // FocusHandle.focus() makes Herdr show "This view could not be re-rendered").
    //
    // Focus is only *requested* on events: this copy coming on screen, or a
    // `shared("space-pin.focus")` stamp from tabs-ref (cmd+t, also when the
    // placeholder is already selected). Each request opens a short window in
    // which `startFocusRetry` retries until `is_focused()`; outside it, the
    // slow 500ms watcher skips hidden windows and idle copies.
    cx.timer.every(500, (timerCx) => {
      if (!window()?.visible) {
        this.wasVisible = false;
        this.focusUntil = 0;
        return;
      }
      const visible = this.isViewVisible();
      const request = shared(FOCUS_REQUEST);
      if (visible && (!this.wasVisible || request !== this.focusRequest)) {
        this.armFocus();
        this.startFocusRetry(timerCx);
      }
      this.wasVisible = visible;
      this.focusRequest = request;
      if (!visible) this.focusUntil = 0;
    });

    const space = spaces().find((s) => s.id === props()?.space) ?? spaces().find((s) => s.active);
    const where = space?.machine ?? "";
    this.agents = shared(KNOWN)?.[where] ?? [];
    this.chat = false;
    cx.spawn(async (cx) => {
      try {
        this.agents = await knownAgents({ on: space?.machine });
        setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
      } catch {
        this.failed = true;
      }
      cx.notify();
    });
    cx.spawn(async (cx) => {
      this.chat = await chatInstalled();
      cx.notify();
    });
  }

  /** The space, folder, and visible placeholder tab this copy belongs to. */
  context() {
    const value = props() ?? {};
    const space = spaces().find((candidate) => candidate.id === value.space)
      ?? spaces().find((candidate) => candidate.active)
      ?? null;
    const folder = (space && place(space)) || value.folder;
    const allPanes = panes();
    const myTab = (space?.tabs ?? []).find((t) => t.active && allPanes.some((p) => p.tab === t.id && p.mod === "space-pin"));
    return { space, folder, myTab };
  }

  /** Replaces this placeholder tab with a fresh unattached Agent Chat tab. */
  openChat() {
    const { space, myTab } = this.context();
    run("tab.new", {
      space: space?.id,
      name: "Agent Chat",
      mod: "agent-chat",
      props: { agnostic: true },
    });
    if (myTab?.id) {
      run("tab.close", { id: myTab.id });
    }
  }

  launch(argv, name) {
    const { space, folder, myTab } = this.context();

    if (name && argv) {
      run("tab.new", { name, space: space?.id, ...(folder ? { folder } : {}), argv });
    } else {
      run("tab.new", { space: space?.id, ...(folder ? { folder } : {}) });
    }

    if (myTab?.id) {
      run("tab.close", { id: myTab.id });
    }
  }

  row(id, icon, name, action, hint = "") {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(t.foreground).cursor_pointer()
      .hover((s) => s.bg(t.selected))
      .on_click(action)
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }

  render() {
    const t = theme();
    const value = props() ?? {};
    const space = spaces().find((candidate) => candidate.id === value.space)
      ?? spaces().find((candidate) => candidate.active)
      ?? null;
    const folder = (space && place(space)) || value.folder;
    const where = space?.machine ?? "";
    const agents = (this.agents && this.agents.length) ? this.agents : (shared(KNOWN)?.[where] ?? []);
    const installed = agents.filter((a) => a.installed).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
    const chat = Boolean(this.chat);
    const count = 1 + installed.length + Number(chat);
    const menuHeight = Math.min(280, 10 + count * 31);

    return v_flex().size_full().bg(t.surface).items_center().justify_center().p(24)
      .track_focus(this.handle)
      .on_mouse_down("left", () => { this.handle?.focus(); })
      .on_key_down((e) => {
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        // GPUI reports named keys in lowercase ("enter"); keep "Enter" for other builds.
        if (e.key === "enter" || e.key === "Enter" || e.key === "t" || e.key === "T") {
          this.launch();
          return;
        }
        if (chat && (e.key === "c" || e.key === "C")) {
          this.openChat();
          return;
        }
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        this.launch(agent.run, agent.name);
      })
      .child(v_flex().items_center().gap(6).flex_none()
        .child(svg("mods/space-pin/new-tab.svg").size(30).flex_none().text_color(t.accent))
        .child(div().text_size(15).text_color(t.foreground).child("New tab"))
        .when(Boolean(space), (el) => el.child(div().text_size(12).text_color(t.muted).child(space.name)))
        .when(Boolean(folder), (el) => el.child(div().max_w(520).truncate().text_size(11).text_color(t.dim).child(folder))))
      .child(v_flex().id("space-pin-menu").mt(16).w(260).flex_none().h(menuHeight)
        .rounded(8).bg(t.popover).border_1().border_color(t.border).p(5).text_size(12.8)
        .when(count * 31 > 270, (el) => el.overflow_y_scrollbar())
        .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => this.launch(), "T"))
        .when(chat, (el) => el.child(this.row("chat", svg("mods/space-pin/chat.svg").size(14), "Agent Chat", () => this.openChat(), "C")))
        .children(installed.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14), a.name,
          () => this.launch(a.run, a.name), i < 9 ? String(i + 1) : ""))));
  }
}
