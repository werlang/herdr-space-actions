import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { matchingSpaces } from "../mods/spaces-plus/search.js";

const row = (name, tree = null) => ({ w: { name }, tree });

const rows = [
  row("acme-app"),
  row("acme-app-feature", "├─"),
  row("herdr-tab-actions"),
  row("herdr-agent-chat"),
];

const names = (list) => list.map((r) => r.w.name);

describe("matchingSpaces", () => {
  it("keeps every row while the query is empty or blank", () => {
    assert.deepEqual(matchingSpaces(rows, ""), rows);
    assert.deepEqual(matchingSpaces(rows, "   "), rows);
  });

  it("keeps only spaces whose name matches, ignoring case", () => {
    assert.deepEqual(names(matchingSpaces(rows, "HERDR")), ["herdr-tab-actions", "herdr-agent-chat"]);
    assert.deepEqual(names(matchingSpaces(rows, "chat")), ["herdr-agent-chat"]);
  });

  it("keeps the main checkout above a matching worktree", () => {
    assert.deepEqual(names(matchingSpaces(rows, "feature")), ["acme-app", "acme-app-feature"]);
  });

  it("does not repeat the parent when it matches too", () => {
    assert.deepEqual(names(matchingSpaces(rows, "acme-app")), ["acme-app", "acme-app-feature"]);
  });

  it("returns nothing when no space matches", () => {
    assert.deepEqual(matchingSpaces(rows, "missing"), []);
  });
});
