// Agents and plain terminals in grouped or priority views; parents take their
// most urgent sub-agent's place. A viewed done row stays in Done until left.
// Choosing a row also selects its space, so the Spaces list and the project
// panels follow it.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, hc } from "herdr";
import { selectedAgent } from "./selection.js";
import { termFacts, termStatus } from "./term-status.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

function lead(tab, all = panes()) {
  const mine = all.filter(p => p.tab === tab.id && p.terminal);
  return mine.find(p => p.program?.agent) ?? mine.find(p => p.focused) ?? mine[0];
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const telling = live && live !== prog && !/^[~/]|^[A-Za-z]:\\/.test(live) && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
/**
 * The space an agent lives in. A sub-agent without a pane follows its parent
 * chain until an agent that has a space turns up, breaking any cycle.
 */
function spaceOf(term, live = agents()) {
  const known = new Map(live.map((a) => [a.address, a.space]));
  if (known.has(term.address)) return known.get(term.address);
  const byAddress = new Map(terminals().map((t) => [t.address, t]));
  const visited = new Set();
  if (term.address) visited.add(term.address);
  for (let at = term.parent; at && !visited.has(at); at = byAddress.get(at)?.parent) {
    visited.add(at);
    if (known.has(at)) return known.get(at);
  }
  return null;
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
// What the panel lists: agents only, plain terminals only, or both.
const SHOWS = [
  { id: "all", label: "All", icon: "layers" },
  { id: "agents", label: "Agents", icon: "sidebar" },
  { id: "terminals", label: "Terminals", icon: "terminal" },
];
const showOf = () => SHOWS.find((s) => s.id === shared("agents.show")) ?? SHOWS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

// The first words of what runs in a terminal, for its row: "npm run dev".
const commandOf = (argv) => (argv ?? []).slice(0, 3).map((a) => a.split("/").pop() || a).join(" ");
const carriesFacts = (t) => Boolean(t) && Object.prototype.hasOwnProperty.call(t, "foreground") && (Object.prototype.hasOwnProperty.call(t, "exit_code") || Object.prototype.hasOwnProperty.call(t, "exitCode"));

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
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

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    this.idleOpen = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = readJSON("changed", {}, isObject);
    this.pendingPins = readJSON("pins", [], Array.isArray);
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    // Plain terminals: the last `hc get` facts (terminals() may not carry the
    // foreground), each one's last state, and the one held in Done while viewed.
    this.termFacts = new Map();
    this.termSeen = new Map();
    this.termHeld = null;
    this.polling = false;
    this.pollTerms(cx);
    cx.timer.every(5000, (cx) => { if (window()?.visible) this.pollTerms(cx); });
    cx.timer.every(30000, (cx) => { if (window()?.visible && (agents().length || this.termFacts.size)) cx.notify(); });
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  // Plain terminals with a pane: not mod panes, not agent programs, no status.
  termPanes() {
    return panes().filter((p) => p.terminal && p.status == null && !p.program?.agent);
  }

  // The foreground and exit details terminals() may not carry, asked of hc
  // off render. Failures keep the last value; notify only when one changed.
  pollTerms(cx) {
    if (this.polling) return;
    const wanted = this.termPanes().map((p) => p.terminal);
    for (const addr of [...this.termFacts.keys()]) if (!wanted.includes(addr)) this.termFacts.delete(addr);
    const live = new Map(terminals().map((t) => [t.address, t]));
    const missing = wanted.filter((addr) => !carriesFacts(live.get(addr)));
    if (!missing.length) return;
    this.polling = true;
    cx.spawn(async (cx) => {
      try {
        const results = await Promise.all(missing.map(async (addr) => {
          try {
            const r = await hc(["get", addr, "--json"]);
            return r.code === 0 ? [addr, JSON.parse(r.stdout)] : null;
          } catch {
            return null;
          }
        }));
        let dirty = false;
        for (const result of results) {
          if (!result) continue;
          const [addr, data] = result;
          const facts = termFacts(data, null, null);
          if (!facts) continue;
          const key = JSON.stringify(facts);
          if (this.termFacts.get(addr)?.key === key) continue;
          this.termFacts.set(addr, { ...facts, key });
          dirty = true;
        }
        if (dirty) cx.notify();
      } finally {
        this.polling = false;
      }
    });
  }

  // A row per plain terminal, with the state termStatus() gives it and the
  // command it last ran in front of its shell.
  termRows(all, now) {
    const byAddress = new Map(all.map((t) => [t.address, t]));
    const spots = new Map(spaces().flatMap((s) => s.tabs.map((tab) => [tab.id, { space: s, tab }])));
    const rows = [];
    for (const p of this.termPanes()) {
      const spot = spots.get(p.tab);
      // A brand-new terminal the core hasn't listed yet still gets its row.
      const raw = byAddress.get(p.terminal) ?? { state: "live", program: p.program, title: p.title };
      const facts = termFacts(raw, this.termFacts.get(p.terminal), p.program?.name);
      if (!facts) continue;
      const prev = this.termSeen.get(p.terminal) ?? null;
      const focusedNow = Boolean(p.focused || focused()?.terminal === p.terminal);
      const status = termStatus(facts, prev?.s ?? null, focusedNow);
      if (!status) continue;
      const command = facts.working ? commandOf(facts.argv) : prev?.cmd ?? null;
      // Done turning idle on a look keeps the moment it finished.
      const kept = prev && (prev.s === status || (status === "idle" && (prev.s === "done" || prev.s === "working")));
      this.termSeen.set(p.terminal, { s: status, at: kept ? prev.at : now, cmd: command || prev?.cmd || null });
      rows.push({
        term: true,
        address: p.terminal,
        pane: p.pane,
        space: spot?.space.id ?? null,
        space_name: spot?.space.name ?? "",
        tab_name: spot?.tab.name ?? "",
        tab_named: Boolean(spot?.tab.named),
        program: p.program,
        status,
        focused: focusedNow,
        command: command || prev?.cmd || null,
        wasDone: prev?.s === "done",
        seq: 0,
        pinned: false,
      });
    }
    // A closed terminal's state is no use to the next one at that address.
    for (const addr of [...this.termSeen.keys()]) if (!rows.some((r) => r.address === addr)) this.termSeen.delete(addr);
    return rows;
  }

  // A done terminal keeps its place in Done while its pane has the keyboard.
  holdTerm(rows) {
    const cur = rows.find((r) => r.focused);
    if (cur?.wasDone) this.termHeld = cur.address;
    const held = rows.find((r) => r.address === this.termHeld);
    if (!held || !held.focused || held.status !== "idle") this.termHeld = null;
  }

  termRank(a) {
    return a.focused && a.status === "idle" && this.termHeld === a.address ? RANK.done : RANK[a.status] ?? 0;
  }

  // Select the terminal's space first, so the Spaces list and its panels follow.
  showTerm(a) {
    if (a.space) run("space.select", { id: a.space });
    run("pane.focus", { pane: a.pane });
  }

  // The folded idle shells of one group: a count that opens and closes them.
  idleRow(t, id, n) {
    const open = this.idleOpen.has(id);
    return h_flex()
      .id(`idle-${id}`)
      .px(8)
      .h(24)
      .flex_none()
      .gap(5)
      .items_center()
      .rounded(6)
      .cursor_pointer()
      .text_size(11)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        open ? this.idleOpen.delete(id) : this.idleOpen.add(id);
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
      .child(div().child(n === 1 ? "1 idle shell" : `${n} idle shells`));
  }

  // The collapsed rail's copy: a number and the state, like an agent's.
  termRail(t, r, i) {
    return h_flex()
      .id(`term-${r.address}`)
      .h(26)
      .px(8)
      .flex_none()
      .items_center()
      .gap(4)
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.showTerm(r))
      .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
      .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, r, true)));
  }

  // A plain terminal row: the running command while it works or finishes, the
  // tab or shell at its prompt, its space where another row doesn't say it.
  termRow(t, r, compact, now, full) {
    const idle = r.status === "idle";
    const label = idle ? (r.tab_named ? r.tab_name : r.program?.name || "shell") : r.command || r.program?.name || "shell";
    const detail = full ? null : (r.tab_named && r.tab_name !== label ? r.tab_name : null);
    const name = full ? r.space_name || label : label;
    const sub = full ? (r.space_name ? label : null) : detail;
    const pic = icon(r.program, 16, t.foreground) ?? svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(t.muted);
    const when = this.since(r);
    return h_flex()
      .id(`term-${r.address}`)
      .px(8)
      .h(30)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(9)
      .when(r.focused, (el) => el.bg(t.selected))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.showTerm(r))
      .child(pic)
      .child(h_flex().flex_1().min_w(0).gap(5).items_center()
        .child(div().min_w(0).max_w(full && sub ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
        .when(Boolean(sub), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${sub}`))))
      .when(Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
      .child(this.status(t, r, compact));
  }

  since(a) {
    return (a.term ? this.termSeen.get(a.address) : this.changed[a.address])?.at ?? 0;
  }

  // Looking at a done agent makes it idle; it stays with Done until you leave
  // it rather than drop away under you. Any other change moves it at once.
  hold(list, shown) {
    const cur = shown ? list.find((a) => a.address === shown) : null;
    const same = cur && cur.address === this.held?.address;
    // Arriving, or any change but done turning idle, sets what it was.
    if (!same || cur.status !== "idle") this.held = cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  }

  rank(a) {
    const sawDone = a.address === this.held?.address && this.held.rank === RANK.done && a.status === "idle";
    return sawDone ? RANK.done : RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    const show = showOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))))
      .child(div().px(8).pt(8).pb(6).text_size(11).text_color(t.dim).child("Show"))
      .children(SHOWS.map((s) => h_flex()
        .id(`show-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.show", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === show, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  // Show an agent where it lives: its space first, so the Spaces list and the
  // project panels follow even when its pane is in a space that isn't shown.
  // If the agent's tab is currently in zoomed Chat mode, focus the chat pane
  // so clicking the agent again does not unzoom it back to Original mode.
  show(agent) {
    run("space.select", { id: agent.space });
    const all = panes();
    const agentPane = all.find((p) => p.pane === agent.pane);
    if (agent.status === "done" && agentPane?.mod === "agent-chat") {
      try {
        const activeChats = shared("agent-chat.activeTerminals") ?? {};
        const info = activeChats[agentPane.pane];
        if (info && !info.doneRead) {
          setShared("agent-chat.activeTerminals", {
            ...activeChats,
            [agentPane.pane]: { ...info, status: info.status === "done" ? "idle" : info.status, doneRead: true },
          });
        }
      } catch (_e) {}
    }
    const zoomedChat = agentPane
      ? all.find((p) => p.tab === agentPane.tab && p.mod === "agent-chat" && p.zoomed)
      : null;
    if (zoomedChat) {
      if (agent.status === "done") {
        run("pane.focus", { pane: agent.pane });
        run("pane.zoom", { pane: zoomedChat.pane });
      }
      run("pane.focus", { pane: zoomedChat.pane });
    } else {
      run("pane.focus", { pane: agent.pane });
    }
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => {
        const space = spaceOf(k);
        if (space) run("space.select", { id: space });
        this.peek(k.address);
      })
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") {
      return div().size(12).mx(1).flex_none().rounded(6).bg(t.working + "33").flex().items_center().justify_center()
        .child(div().size(6).rounded(3).bg(t.working));
    }
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    const pendingClose = new Set(shared("tabs.pending_close") ?? []);
    const all = terminals();
    const nativeAgents = pendingClose.size ? agents().filter((a) => !pendingClose.has(a.tab)) : agents();
    const coveredTabs = new Set(nativeAgents.map((a) => a.tab));
    const coveredAddresses = new Set(nativeAgents.map((a) => a.address));
    const activeChats = shared("agent-chat.activeTerminals") ?? {};
    const spots = new Map(spaces().flatMap((s) => s.tabs.map((tab) => [tab.id, { space: s, tab }])));
    const paneList = panes();
    const windowActive = Boolean(window()?.active);
    const chatAgents = paneList
      .filter((p) => p.mod === "agent-chat" && !pendingClose.has(p.tab) && !coveredTabs.has(p.tab))
      .map((p) => {
        const spot = spots.get(p.tab);
        const info = activeChats[p.pane] ?? null;
        const term = info?.terminal ? all.find((x) => x.address === info.terminal) ?? null : null;
        const address = term?.address || info?.terminal || p.pane;
        if (coveredAddresses.has(address)) return null;
        coveredAddresses.add(address);
        // A visible chat publishes its own resolved status; hidden chats and
        // older agent-chat builds fall back to the backing terminal's status.
        // A hidden copy may not have republished its null fallback (or was
        // reloaded without a pane id), so never trust its snapshot unless its
        // tab is the active one on screen and no zoomed sibling covers it.
        const zoomed = paneList.find((q) => q.tab === p.tab && q.zoomed);
        const chatShown =
          windowActive &&
          Boolean(spot?.space.active) &&
          Boolean(spot?.tab.active) &&
          (!zoomed || zoomed.pane === p.pane);
        const chatStatus = chatShown && typeof info?.status === "string" ? info.status : "";
        const termStatus =
          typeof term?.status === "string" ? term.status : term?.status?.state || term?.status?.word || "";
        // Preserve a read acknowledgement for background terminals whose
        // backing Herdr status stays `done` after the chat tab is hidden.
        const effectiveTermStatus = termStatus === "done" && info?.doneRead ? "idle" : termStatus;
        const rawStatus = chatStatus || effectiveTermStatus || "idle";
        return {
          address,
          pane: p.pane,
          tab: p.tab,
          space: spot?.space.id || "",
          space_name: spot?.space.name || "",
          status: rawStatus === "error" ? "blocked" : rawStatus,
          program: term?.program || { name: info?.label || "Agent Chat", key: info?.harness || "agent-chat", agent: true },
          title: term?.title || (spot?.tab.named ? spot.tab.name : "") || info?.label || "Agent Chat",
          pinned: false,
          chatOnly: true,
        };
      })
      .filter(Boolean);
    const visible = [...nativeAgents, ...chatAgents];
    const show = showOf();
    const showAgents = show.id !== "terminals";
    const showTerms = show.id !== "agents";
    const listed = showAgents ? visible : [];
    this.listed = new Map(listed.map((a) => [a.address, a.status]));
    this.migratePins(all);
    // The chat view (a mod pane) keeps its tab's agent selected (see selection.js).
    const shown = selectedAgent({ focused: focused(), panes: panes(), agents: listed });
    const now = Date.now();
    this.track(listed, now);
    this.hold(listed, shown);
    const terms = showTerms ? this.termRows(all, now) : [];
    this.holdTerm(terms);
    const byPriority = sort.id === "priority";
    const urgency = new Map(listed.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const rankOf = (a) => (a.term ? this.termRank(a) : urgency.get(a.address));
    const pinned = listed.filter((a) => a.pinned);
    const restAgents = listed.filter((a) => !a.pinned);

    // Groups in list order: spaces (grouped) or priority sections. Pinned
    // agents stay on top; plain terminals join their space or section.
    let ordered;
    let groups;
    if (byPriority) {
      const rest = [...restAgents, ...terms].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || (y.seq ?? 0) - (x.seq ?? 0) || String(x.address).localeCompare(String(y.address)));
      ordered = [...pinned, ...rest];
      groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
      for (const a of rest) {
        const r = rankOf(a) || RANK.idle;
        const id = `sec-${r}`;
        if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
        else groups.push({ id, label: SECTION[r], status: SECTION_STATUS[r], members: [a] });
      }
    } else {
      groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
      const bySpace = new Map();
      for (const a of restAgents) {
        const id = `sp-${a.space}`;
        let g = bySpace.get(id);
        if (!g) { g = { id, label: a.space_name || "", status: null, space: a.space, members: [] }; bySpace.set(id, g); groups.push(g); }
        g.members.push(a);
      }
      for (const r of terms) {
        const id = `sp-${r.space}`;
        let g = bySpace.get(id);
        if (!g) { g = { id, label: r.space_name || "", status: null, space: r.space, members: [] }; bySpace.set(id, g); groups.push(g); }
        g.members.push(r);
      }
      const order = new Map(spaces().map((s, i) => [s.id, i]));
      const head = groups[0]?.id === "pinned" ? groups.shift() : null;
      groups.sort((x, y) => (order.get(x.space) ?? Infinity) - (order.get(y.space) ?? Infinity));
      if (head) groups.unshift(head);
      ordered = groups.flatMap((g) => g.members);
    }
    setAgentOrder(ordered.filter((a) => !a.term).map((a) => a.address));

    const withKids = (a, i) => {
      if (a.term) return [collapsed ? this.termRail(t, a, i) : this.termRow(t, a, byPriority, now, byPriority)];
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    const tabs = spaces().flatMap(s => s.tabs);
    const label = (a) => {
      const tab = tabs.find(tab => tab.id === a.tab);
      return tab ? title(tab, lead(tab)) : a.title || a.program?.name || "";
    };
    const detail = new Map(listed.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of listed) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of listed) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.show(a))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const on = a.address === shown;
      const idle = a.status === "idle" && !on;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(on, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => this.show(a))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    // Idle shells fold into one row per group; the rail leaves them out.
    const idleTerm = (a) => a.term && a.status === "idle" && rankOf(a) === RANK.idle;
    const members = (g) => {
      const idle = g.members.filter(idleTerm);
      const busy = g.members.filter((a) => !idleTerm(a));
      const open = this.idleOpen.has(g.id);
      const out = busy.flatMap((a) => withKids(a, 0));
      if (idle.length) {
        out.push(this.idleRow(t, g.id, idle.length));
        if (open) out.push(...idle.flatMap((a) => withKids(a, 0)));
      }
      return out;
    };
    const rail = ordered.filter((a) => !idleTerm(a));
    const rows = collapsed
      ? rail.flatMap((a, i) => withKids(a, i))
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : members(g))]);
    const emptyText = !showAgents
      ? "No running terminals."
      : !showTerms
        ? "No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not."
        : "No agents or terminals yet. Agents show up here when they report their status; plain terminals in panes show here too.";

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents-plus", kind: "popup", width: 200, height: 240, props: { sortMenu: true } }))
                .tooltip(`Sort: ${sort.label} \u00b7 Show: ${show.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(listed.length === 0 && terms.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child(emptyText)),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
