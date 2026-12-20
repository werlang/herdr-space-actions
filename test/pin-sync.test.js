import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyCommittedDocChanges,
  applyCommittedFolderChanges,
  applyPinsToDoc,
  mergeDocChanges,
  readDocPins,
  reconcileLockedFolders,
  reconcilePins,
  toDocId,
  toSharedId,
  writeDocPinsCas,
} from "../mods/spaces-plus/pin-sync.js";

const clone = (value) => structuredClone(value);

/**
 * In-memory `hc connect` document server implementing `doc.get`/`doc.set`
 * with CAS versions and optional injected conflicts.
 * @param {any} initialDoc
 * @param {{ version?: number, conflicts?: number, onConflict?: (state: any) => void }} [options]
 */
function createDocServer(initialDoc, options = {}) {
  let doc = initialDoc == null ? null : clone(initialDoc);
  let version = options.version ?? 1;
  let conflictsLeft = options.conflicts ?? 0;
  let onConflict = options.onConflict ?? null;
  const calls = { get: 0, set: 0 };

  async function rpc(request) {
    assert.equal(request.jsonrpc, "2.0");
    if (request.method === "doc.get") {
      calls.get += 1;
      assert.deepEqual(request.params, { name: "herdr-app" });
      return { jsonrpc: "2.0", id: request.id, result: { version, value: doc == null ? null : clone(doc) } };
    }
    if (request.method === "doc.set") {
      calls.set += 1;
      assert.equal(request.params.name, "herdr-app");
      if (conflictsLeft > 0) {
        conflictsLeft -= 1;
        version += 1;
        onConflict?.({ doc, get version() { return version; } });
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: -32000,
            message: `document "herdr-app" is at version ${version}, not ${request.params.version}`,
            data: { kind: "conflict" },
          },
        };
      }
      if (request.params.version !== version) {
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: -32000,
            message: `document "herdr-app" is at version ${version}, not ${request.params.version}`,
            data: { kind: "conflict" },
          },
        };
      }
      doc = clone(request.params.value);
      version += 1;
      return { jsonrpc: "2.0", id: request.id, result: { version } };
    }
    throw new Error(`unexpected method ${request.method}`);
  }

  return {
    rpc,
    calls,
    get doc() { return doc; },
    get version() { return version; },
  };
}

describe("readDocPins", () => {
  it("distinguishes explicit false from a missing spaces-plus field", () => {
    const result = readDocPins({
      spaces: [
        { id: "sp1", "spaces-plus": { pinned: true } },
        { id: "sp2", "spaces-plus": { pinned: false } },
        { id: "sp3", "spaces-plus": { color: "red" } },
        { id: "sp4" },
      ],
    });
    assert.deepEqual([...result.pinned], ["sp1"]);
    assert.deepEqual([...result.explicit], ["sp1", "sp2"]);
  });

  it("degrades cleanly on null, empty, or malformed documents", () => {
    for (const doc of [null, undefined, "", 42, {}, { spaces: null }, { spaces: "nope" }, { spaces: [null, 1, { id: "sp1", "spaces-plus": null }] }]) {
      const result = readDocPins(doc);
      assert.deepEqual([...result.pinned], []);
      assert.deepEqual([...result.explicit], []);
    }
  });
});

describe("applyPinsToDoc", () => {
  const original = {
    spaces: [
      {
        id: "sp1",
        name: "alpha",
        folder: "/tmp/alpha",
        custom: { nested: [1, 2, 3] },
        tabs: [
          {
            id: "t1",
            name: "term",
            root: { id: "r1", type: "row", children: [{ type: "block", content: { terminal: "term1" } }] },
          },
        ],
        "spaces-plus": { pinned: false, color: "red", extra: { keep: true } },
      },
      {
        id: "sp2",
        name: "beta",
        folder: "/tmp/beta",
        tabs: [],
        unknown: 42,
      },
    ],
  };

  it("preserves tabs, root, unknown space fields, unknown spaces-plus keys, and top-level shape", () => {
    const result = applyPinsToDoc(original, [
      { id: "sp1", pinned: true },
      { id: "sp2", pinned: true },
    ]);
    assert.equal(result.changed, true);
    assert.deepEqual(Object.keys(result.doc), ["spaces"]);
    assert.deepEqual(result.doc.spaces[0].tabs, original.spaces[0].tabs);
    assert.deepEqual(result.doc.spaces[0].tabs[0].root, original.spaces[0].tabs[0].root);
    assert.deepEqual(result.doc.spaces[0].custom, original.spaces[0].custom);
    assert.equal(result.doc.spaces[0].name, "alpha");
    assert.equal(result.doc.spaces[0].folder, "/tmp/alpha");
    assert.deepEqual(result.doc.spaces[0]["spaces-plus"], {
      pinned: true,
      color: "red",
      extra: { keep: true },
    });
    assert.equal(result.doc.spaces[1].unknown, 42);
    assert.deepEqual(result.doc.spaces[1]["spaces-plus"], { pinned: true });
    // Input was not mutated.
    assert.equal(original.spaces[0]["spaces-plus"].pinned, false);
  });

  it("reports changed: false and writes nothing when pins already match", () => {
    const same = {
      spaces: [
        { id: "sp1", tabs: [{ id: "t1", root: { type: "row", children: [] } }], "spaces-plus": { pinned: true, keep: 1 } },
      ],
    };
    const result = applyPinsToDoc(same, [{ id: "sp1", pinned: true }]);
    assert.equal(result.changed, false);
    assert.equal(result.doc, same);
  });

  it("handles unpin changes and missing spaces without adding top-level keys", () => {
    const pinnedDoc = applyPinsToDoc(original, { sp1: true }).doc;
    const unpinned = applyPinsToDoc(pinnedDoc, [{ id: "sp1", pinned: false }, { id: "missing", pinned: true }]);
    assert.equal(unpinned.changed, true);
    assert.deepEqual(Object.keys(unpinned.doc), ["spaces"]);
    assert.equal(unpinned.doc.spaces[0]["spaces-plus"].pinned, false);
    assert.deepEqual(unpinned.doc.spaces[0]["spaces-plus"].extra, { keep: true });
    assert.equal(unpinned.doc.spaces[1]["spaces-plus"], undefined);
  });

  it("degrades cleanly on null, empty, or malformed docs and changes", () => {
    for (const doc of [null, undefined, "", {}, { spaces: null }, { spaces: "nope" }]) {
      const result = applyPinsToDoc(doc, [{ id: "sp1", pinned: true }]);
      assert.equal(result.changed, false);
      assert.equal(result.doc, doc);
    }
    for (const changes of [null, undefined, [], "nope", [{ id: "sp1", pinned: "yes" }]]) {
      const result = applyPinsToDoc(original, changes);
      assert.equal(result.changed, false);
      assert.equal(result.doc, original);
    }
  });
});

describe("applyCommittedDocChanges", () => {
  it("returns a new Set with committed pins added and unpins deleted", () => {
    const lastSynced = new Set(["sp1", "sp2"]);
    const next = applyCommittedDocChanges(lastSynced, [
      { id: "sp1", pinned: false },
      { id: "sp3", pinned: true },
      { id: "sp2", pinned: true },
    ]);
    assert.notEqual(next, lastSynced);
    assert.deepEqual([...lastSynced], ["sp1", "sp2"]);
    assert.deepEqual([...next], ["sp2", "sp3"]);
  });

  it("degrades cleanly on null or malformed inputs", () => {
    assert.deepEqual([...applyCommittedDocChanges(null, undefined)], []);
    const base = new Set(["sp1"]);
    const same = applyCommittedDocChanges(base, [null, { id: "", pinned: true }, { id: "sp1", pinned: "no" }]);
    assert.notEqual(same, base);
    assert.deepEqual([...same], ["sp1"]);
  });
});

describe("reconcilePins", () => {
  it("migrates existing desktop pins when the doc field never existed", async () => {
    const spaceIds = new Set(["sp1"]);
    const server = createDocServer({
      spaces: [{ id: "sp1", name: "alpha", folder: "/tmp", tabs: [] }],
    });
    const sharedPinned = new Set(["sp1"]);
    const lastSyncedPinned = new Set(["sp1"]);

    const { pinned, explicit } = readDocPins(server.doc);
    const result = reconcilePins({
      docPinned: pinned,
      docExplicit: explicit,
      sharedPinned,
      lastSyncedPinned,
      spaceIds,
    });
    assert.equal(result.sharedChanged, false);
    assert.deepEqual([...result.sharedPinned], ["sp1"]);
    assert.deepEqual(result.docChanges, [{ id: "sp1", pinned: true }]);

    const write = await writeDocPinsCas(server.rpc, result.docChanges);
    assert.equal(write.ok, true);
    assert.equal(write.changed, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);
    assert.equal(server.calls.set, 1);

    // Next poll: agreed, read-only no-op.
    const after = readDocPins(server.doc);
    const settled = reconcilePins({
      docPinned: after.pinned,
      docExplicit: after.explicit,
      sharedPinned,
      lastSyncedPinned: result.nextLastSyncedPinned,
      spaceIds,
    });
    assert.equal(settled.sharedChanged, false);
    assert.deepEqual(settled.docChanges, []);
  });

  it("does not write anything when both doc and shared are unpinned/absent", () => {
    const result = reconcilePins({
      docPinned: new Set(),
      docExplicit: new Set(),
      sharedPinned: new Set(),
      lastSyncedPinned: new Set(),
      spaceIds: new Set(["sp1"]),
    });
    assert.equal(result.sharedChanged, false);
    assert.deepEqual(result.docChanges, []);
    assert.deepEqual([...result.sharedPinned], []);
  });

  it("desktop toggle pushes pinned: true then pinned: false through CAS", async () => {
    const spaceIds = new Set(["sp1"]);
    const server = createDocServer({
      spaces: [
        {
          id: "sp1",
          name: "alpha",
          folder: "/tmp",
          tabs: [{ id: "t1", name: "term", root: { id: "r1", type: "row", children: [] } }],
          "spaces-plus": { pinned: false, keep: "yes" },
        },
      ],
    });
    let lastSynced = new Set(); // last agreed state was unpinned
    let sharedPinned = new Set(["sp1"]); // user just clicked Pin

    const pinRead = readDocPins(server.doc);
    const pinResult = reconcilePins({
      docPinned: pinRead.pinned,
      docExplicit: pinRead.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(pinResult.sharedChanged, false);
    assert.deepEqual(pinResult.docChanges, [{ id: "sp1", pinned: true }]);
    const pinWrite = await writeDocPinsCas(server.rpc, pinResult.docChanges);
    assert.equal(pinWrite.ok, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].keep, "yes");
    assert.deepEqual(server.doc.spaces[0].tabs, [
      { id: "t1", name: "term", root: { id: "r1", type: "row", children: [] } },
    ]);

    // Poll settles agreement.
    const settledRead = readDocPins(server.doc);
    const settled = reconcilePins({
      docPinned: settledRead.pinned,
      docExplicit: settledRead.explicit,
      sharedPinned,
      lastSyncedPinned: pinResult.nextLastSyncedPinned,
      spaceIds,
    });
    assert.deepEqual(settled.docChanges, []);
    lastSynced = new Set(settled.nextLastSyncedPinned);
    assert.deepEqual([...lastSynced], ["sp1"]);

    // Desktop unpins: shared becomes empty while doc still says pinned.
    sharedPinned = new Set();
    const unpinRead = readDocPins(server.doc);
    const unpinResult = reconcilePins({
      docPinned: unpinRead.pinned,
      docExplicit: unpinRead.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(unpinResult.sharedChanged, false);
    assert.deepEqual(unpinResult.docChanges, [{ id: "sp1", pinned: false }]);
    const unpinWrite = await writeDocPinsCas(server.rpc, unpinResult.docChanges);
    assert.equal(unpinWrite.ok, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, false);
    assert.equal(server.doc.spaces[0]["spaces-plus"].keep, "yes");
  });

  it("rapid Unpin -> Pin within the poll window pushes pinned: true and does not revert shared", async () => {
    const spaceIds = new Set(["sp1"]);
    const server = createDocServer({
      spaces: [
        {
          id: "sp1",
          name: "alpha",
          folder: "/tmp",
          tabs: [],
          "spaces-plus": { pinned: true, keep: "yes" },
        },
      ],
    });
    // Baseline: both sides agree sp1 is pinned.
    let sharedPinned = new Set(["sp1"]);
    let lastSynced = new Set(["sp1"]);

    // 1. User unpins; sync round writes pinned: false and advances lastSynced.
    sharedPinned = new Set();
    const unpinRead = readDocPins(server.doc);
    const unpinResult = reconcilePins({
      docPinned: unpinRead.pinned,
      docExplicit: unpinRead.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(unpinResult.sharedChanged, false);
    assert.deepEqual(unpinResult.docChanges, [{ id: "sp1", pinned: false }]);
    lastSynced = new Set(unpinResult.nextLastSyncedPinned);
    const unpinWrite = await writeDocPinsCas(server.rpc, unpinResult.docChanges);
    assert.equal(unpinWrite.ok, true);
    lastSynced = applyCommittedDocChanges(lastSynced, unpinResult.docChanges);
    assert.deepEqual([...lastSynced], []);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, false);

    // 2. Within 2 s user pins again (shared = {sp1}); stale baseline would treat
    //    our own pinned: false write as an external unpin and revert shared.
    sharedPinned = new Set(["sp1"]);
    const rePinRead = readDocPins(server.doc);
    const rePinResult = reconcilePins({
      docPinned: rePinRead.pinned,
      docExplicit: rePinRead.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(rePinResult.sharedChanged, false);
    assert.deepEqual([...rePinResult.sharedPinned], ["sp1"]);
    assert.deepEqual(rePinResult.docChanges, [{ id: "sp1", pinned: true }]);
    const rePinWrite = await writeDocPinsCas(server.rpc, rePinResult.docChanges);
    assert.equal(rePinWrite.ok, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].keep, "yes");
    lastSynced = applyCommittedDocChanges(rePinResult.nextLastSyncedPinned, rePinResult.docChanges);
    assert.deepEqual([...lastSynced], ["sp1"]);

    // 3. A following poll is a read-only no-op.
    const settleRead = readDocPins(server.doc);
    const settled = reconcilePins({
      docPinned: settleRead.pinned,
      docExplicit: settleRead.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(settled.sharedChanged, false);
    assert.deepEqual(settled.docChanges, []);
    assert.deepEqual([...settled.sharedPinned], ["sp1"]);
  });

  it("rapid Pin -> Unpin within the poll window pushes pinned: false and does not re-pin shared", async () => {
    const spaceIds = new Set(["sp1"]);
    const server = createDocServer({
      spaces: [
        {
          id: "sp1",
          name: "alpha",
          folder: "/tmp",
          tabs: [],
          "spaces-plus": { pinned: false, keep: "yes" },
        },
      ],
    });
    // Baseline: both sides agree sp1 is unpinned.
    let sharedPinned = new Set();
    let lastSynced = new Set();

    // 1. User pins; sync round writes pinned: true and advances lastSynced.
    sharedPinned = new Set(["sp1"]);
    const pinRead = readDocPins(server.doc);
    const pinResult = reconcilePins({
      docPinned: pinRead.pinned,
      docExplicit: pinRead.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(pinResult.sharedChanged, false);
    assert.deepEqual(pinResult.docChanges, [{ id: "sp1", pinned: true }]);
    lastSynced = new Set(pinResult.nextLastSyncedPinned);
    const pinWrite = await writeDocPinsCas(server.rpc, pinResult.docChanges);
    assert.equal(pinWrite.ok, true);
    lastSynced = applyCommittedDocChanges(lastSynced, pinResult.docChanges);
    assert.deepEqual([...lastSynced], ["sp1"]);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);

    // 2. Within 2 s user unpins; stale baseline would treat our own pinned: true
    //    write as an external pin and re-pin shared.
    sharedPinned = new Set();
    const unPinRead = readDocPins(server.doc);
    const unPinResult = reconcilePins({
      docPinned: unPinRead.pinned,
      docExplicit: unPinRead.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(unPinResult.sharedChanged, false);
    assert.deepEqual([...unPinResult.sharedPinned], []);
    assert.deepEqual(unPinResult.docChanges, [{ id: "sp1", pinned: false }]);
    const unPinWrite = await writeDocPinsCas(server.rpc, unPinResult.docChanges);
    assert.equal(unPinWrite.ok, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, false);
    assert.equal(server.doc.spaces[0]["spaces-plus"].keep, "yes");
    lastSynced = applyCommittedDocChanges(unPinResult.nextLastSyncedPinned, unPinResult.docChanges);
    assert.deepEqual([...lastSynced], []);

    // 3. A following poll is a read-only no-op.
    const settleRead = readDocPins(server.doc);
    const settled = reconcilePins({
      docPinned: settleRead.pinned,
      docExplicit: settleRead.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(settled.sharedChanged, false);
    assert.deepEqual(settled.docChanges, []);
    assert.deepEqual([...settled.sharedPinned], []);
  });

  it("failed doc write leaves lastSynced unchanged so the next poll retries the push", async () => {
    const spaceIds = new Set(["sp1"]);
    const server = createDocServer(
      {
        spaces: [
          { id: "sp1", name: "alpha", folder: "/tmp", tabs: [], "spaces-plus": { pinned: true } },
        ],
      },
      { conflicts: 100 },
    );
    const sharedPinned = new Set();
    const lastSynced = new Set(["sp1"]);

    const pins = readDocPins(server.doc);
    const result = reconcilePins({
      docPinned: pins.pinned,
      docExplicit: pins.explicit,
      sharedPinned,
      lastSyncedPinned: lastSynced,
      spaceIds,
    });
    assert.equal(result.sharedChanged, false);
    assert.deepEqual(result.docChanges, [{ id: "sp1", pinned: false }]);

    let nextLastSynced = new Set(result.nextLastSyncedPinned);
    const written = await writeDocPinsCas(server.rpc, result.docChanges);
    assert.equal(written.ok, false);
    assert.equal(written.changed, false);
    if (written?.ok) nextLastSynced = applyCommittedDocChanges(nextLastSynced, result.docChanges);
    // Baseline stays pinned: the write never landed.
    assert.deepEqual([...nextLastSynced], ["sp1"]);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);

    // Next poll still sees the user's local unpin and pushes it again.
    const retryPins = readDocPins(server.doc);
    const retry = reconcilePins({
      docPinned: retryPins.pinned,
      docExplicit: retryPins.explicit,
      sharedPinned,
      lastSyncedPinned: nextLastSynced,
      spaceIds,
    });
    assert.equal(retry.sharedChanged, false);
    assert.deepEqual(retry.docChanges, [{ id: "sp1", pinned: false }]);
  });

  it("doc edit from Whistl mirrors into shared in both directions", () => {
    const spaceIds = new Set(["sp1"]);
    // Whistl pins sp1.
    const pinnedDoc = readDocPins({ spaces: [{ id: "sp1", "spaces-plus": { pinned: true } }] });
    const pulledPin = reconcilePins({
      docPinned: pinnedDoc.pinned,
      docExplicit: pinnedDoc.explicit,
      sharedPinned: new Set(),
      lastSyncedPinned: new Set(),
      spaceIds,
    });
    assert.equal(pulledPin.sharedChanged, true);
    assert.deepEqual([...pulledPin.sharedPinned], ["sp1"]);
    assert.deepEqual(pulledPin.docChanges, []);
    assert.deepEqual([...pulledPin.nextLastSyncedPinned], ["sp1"]);

    // Whistl unpins sp1.
    const unpinnedDoc = readDocPins({ spaces: [{ id: "sp1", "spaces-plus": { pinned: false } }] });
    const pulledUnpin = reconcilePins({
      docPinned: unpinnedDoc.pinned,
      docExplicit: unpinnedDoc.explicit,
      sharedPinned: pulledPin.sharedPinned,
      lastSyncedPinned: pulledPin.nextLastSyncedPinned,
      spaceIds,
    });
    assert.equal(pulledUnpin.sharedChanged, true);
    assert.deepEqual([...pulledUnpin.sharedPinned], []);
    assert.deepEqual(pulledUnpin.docChanges, []);
    assert.deepEqual([...pulledUnpin.nextLastSyncedPinned], []);
  });

  it("is loop-proof: repeated polls after sync emit no changes and zero doc.set calls", async () => {
    const spaceIds = new Set(["sp1", "sp2"]);
    const server = createDocServer({
      spaces: [
        { id: "sp1", name: "one", folder: "/tmp/1", tabs: [], "spaces-plus": { pinned: true } },
        { id: "sp2", name: "two", folder: "/tmp/2", tabs: [] },
      ],
    });
    let sharedPinned = new Set(["sp1"]);
    let lastSynced = new Set(["sp1"]);
    const setsBefore = server.calls.set;

    for (let poll = 0; poll < 5; poll++) {
      const pins = readDocPins(server.doc);
      const result = reconcilePins({
        docPinned: pins.pinned,
        docExplicit: pins.explicit,
        sharedPinned,
        lastSyncedPinned: lastSynced,
        spaceIds,
      });
      assert.equal(result.sharedChanged, false);
      assert.deepEqual(result.docChanges, []);
      assert.deepEqual([...result.sharedPinned], ["sp1"]);
      sharedPinned = result.sharedPinned;
      lastSynced = result.nextLastSyncedPinned;
      const write = await writeDocPinsCas(server.rpc, result.docChanges);
      assert.equal(write.ok, true);
      assert.equal(write.changed, false);
      assert.equal(write.attempts, 1);
    }
    assert.equal(server.calls.set, setsBefore);
  });

  it("maps remote machine ids machine/sp... <-> sp...", () => {
    assert.equal(toSharedId("sp123", "laptop"), "laptop/sp123");
    assert.equal(toSharedId("laptop/sp123", "laptop"), "laptop/sp123");
    assert.equal(toDocId("laptop/sp123", "laptop"), "sp123");
    assert.equal(toDocId("sp123", "laptop"), "sp123");
    assert.equal(toSharedId("sp123", null), "sp123");
    assert.equal(toDocId("sp123", null), "sp123");

    const machine = "laptop";
    const server = createDocServer({
      spaces: [{ id: "sp123", name: "remote", folder: "/tmp", tabs: [], "spaces-plus": { pinned: true } }],
    });
    const pins = readDocPins(server.doc);
    const docPinned = new Set([...pins.pinned].map((id) => toSharedId(id, machine)));
    const docExplicit = new Set([...pins.explicit].map((id) => toSharedId(id, machine)));
    const pulled = reconcilePins({
      docPinned,
      docExplicit,
      sharedPinned: new Set(),
      lastSyncedPinned: new Set(),
      spaceIds: new Set(["laptop/sp123"]),
    });
    assert.equal(pulled.sharedChanged, true);
    assert.deepEqual([...pulled.sharedPinned], ["laptop/sp123"]);

    const pushed = reconcilePins({
      docPinned: new Set(),
      docExplicit: new Set(["laptop/sp123"]),
      sharedPinned: new Set(["laptop/sp123"]),
      lastSyncedPinned: new Set(),
      spaceIds: new Set(["laptop/sp123"]),
    });
    assert.deepEqual(pushed.docChanges, [{ id: "laptop/sp123", pinned: true }]);
    const rawChanges = pushed.docChanges.map((change) => ({
      id: toDocId(change.id, machine),
      pinned: change.pinned,
    }));
    assert.deepEqual(rawChanges, [{ id: "sp123", pinned: true }]);
  });
});

describe("readDocPins locked folders", () => {
  it("returns non-blank locked_folder values and flags leftovers on unpinned spaces", () => {
    const result = readDocPins({
      spaces: [
        { id: "sp1", "spaces-plus": { pinned: true, locked_folder: "/a" } },
        { id: "sp2", "spaces-plus": { pinned: false, locked_folder: "/b" } },
        { id: "sp3", "spaces-plus": { pinned: true, locked_folder: "   " } },
        { id: "sp4", "spaces-plus": { pinned: true, locked_folder: 42 } },
        { id: "sp5", "spaces-plus": { locked_folder: "/c" } },
      ],
    });
    assert.deepEqual([...result.lockedFolders], [["sp1", "/a"], ["sp2", "/b"], ["sp5", "/c"]]);
    assert.deepEqual([...result.leftoverLockedFolders], ["sp2", "sp5"]);
  });

  it("returns empty folder collections on malformed documents without throwing", () => {
    for (const doc of [null, undefined, "", 42, {}, { spaces: null }, { spaces: "nope" }, { spaces: [null, 1, { id: "sp1", "spaces-plus": null }] }]) {
      const result = readDocPins(doc);
      assert.equal(result.lockedFolders.size, 0);
      assert.equal(result.leftoverLockedFolders.size, 0);
    }
  });
});

describe("applyPinsToDoc locked folders", () => {
  const makeDoc = () => ({
    spaces: [
      {
        id: "sp1",
        name: "alpha",
        folder: "/tmp/alpha",
        custom: { nested: [1, 2, 3] },
        tabs: [{ id: "t1", root: { id: "r1", type: "row", children: [] } }],
        "spaces-plus": { pinned: true, color: "red", extra: { keep: true } },
      },
      {
        id: "sp2",
        name: "beta",
        folder: "/tmp/beta",
        tabs: [],
        "spaces-plus": { pinned: false, keep: 2 },
      },
    ],
  });

  it("sets, changes, and deletes locked_folder while preserving tabs, root, unknown keys and root shape", () => {
    const original = makeDoc();
    const set = applyPinsToDoc(original, [{ id: "sp1", lockedFolder: "/a" }]);
    assert.equal(set.changed, true);
    assert.deepEqual(Object.keys(set.doc), ["spaces"]);
    assert.deepEqual(set.doc.spaces[0]["spaces-plus"], {
      pinned: true,
      color: "red",
      extra: { keep: true },
      locked_folder: "/a",
    });
    assert.deepEqual(set.doc.spaces[0].tabs, original.spaces[0].tabs);
    assert.equal(set.doc.spaces[0].folder, "/tmp/alpha");
    assert.equal(set.doc.spaces[0].custom.nested[1], 2);
    assert.equal("locked_folder" in original.spaces[0]["spaces-plus"], false);

    const changed = applyPinsToDoc(set.doc, [{ id: "sp1", lockedFolder: "/b" }]);
    assert.equal(changed.changed, true);
    assert.equal(changed.doc.spaces[0]["spaces-plus"].locked_folder, "/b");
    assert.equal(changed.doc.spaces[0]["spaces-plus"].color, "red");

    const deleted = applyPinsToDoc(changed.doc, [{ id: "sp1", lockedFolder: null }]);
    assert.equal(deleted.changed, true);
    assert.equal("locked_folder" in deleted.doc.spaces[0]["spaces-plus"], false);
    assert.equal(deleted.doc.spaces[0]["spaces-plus"].pinned, true);
    assert.equal(deleted.doc.spaces[0]["spaces-plus"].extra.keep, true);
  });

  it("reports changed: false with the same doc when the folder already matches", () => {
    const doc = makeDoc();
    doc.spaces[0]["spaces-plus"].locked_folder = "/same";
    const result = applyPinsToDoc(doc, [{ id: "sp1", lockedFolder: "/same" }]);
    assert.equal(result.changed, false);
    assert.equal(result.doc, doc);
  });

  it("unpinning deletes locked_folder in the same write and keeps other keys", () => {
    const doc = makeDoc();
    doc.spaces[0]["spaces-plus"].locked_folder = "/a";
    const unpinned = applyPinsToDoc(doc, [{ id: "sp1", pinned: false }]);
    assert.equal(unpinned.changed, true);
    assert.deepEqual(unpinned.doc.spaces[0]["spaces-plus"], {
      pinned: false,
      color: "red",
      extra: { keep: true },
    });

    const asked = applyPinsToDoc(doc, [{ id: "sp1", pinned: false, lockedFolder: "/ignored" }]);
    assert.equal(asked.changed, true);
    assert.equal("locked_folder" in asked.doc.spaces[0]["spaces-plus"], false);
    assert.equal(asked.doc.spaces[0]["spaces-plus"].pinned, false);
  });

  it("folder-only changes on an unpinned space neither write a folder nor re-pin", () => {
    const unpinned = makeDoc();
    const result = applyPinsToDoc(unpinned, [{ id: "sp2", lockedFolder: "/x" }]);
    assert.equal(result.changed, false);
    assert.equal(result.doc, unpinned);
    assert.equal(unpinned.spaces[1]["spaces-plus"].pinned, false);

    const absent = { spaces: [{ id: "sp1", name: "alpha", folder: "/tmp", tabs: [] }] };
    const absentResult = applyPinsToDoc(absent, [{ id: "sp1", lockedFolder: "/x" }]);
    assert.equal(absentResult.changed, false);
    assert.equal(absentResult.doc, absent);

    const leftover = {
      spaces: [{ id: "sp1", "spaces-plus": { pinned: false, locked_folder: "/old", keep: 1 } }],
    };
    const cleaned = applyPinsToDoc(leftover, [{ id: "sp1", lockedFolder: "/new" }]);
    assert.equal(cleaned.changed, true);
    assert.deepEqual(cleaned.doc.spaces[0]["spaces-plus"], { pinned: false, keep: 1 });
  });
});

describe("reconcileLockedFolders", () => {
  const spaceIds = new Set(["sp1"]);

  it("deletes a leftover doc folder when unpinned and drops the baseline", () => {
    const result = reconcileLockedFolders({
      docLockedFolders: new Map([["sp1", "/leftover"]]),
      sharedPinned: new Set(),
      sharedLocations: {},
      lastSyncedFolders: new Map([["sp1", "/leftover"]]),
      spaceIds,
    });
    assert.deepEqual(result.docChanges, [{ id: "sp1", lockedFolder: null }]);
    assert.equal(Object.prototype.hasOwnProperty.call(result.docChanges[0], "pinned"), false);
    assert.equal(result.nextLastSyncedFolders.has("sp1"), false);
    assert.equal(result.sharedChanged, false);
    assert.deepEqual(result.sharedLocations, {});

    const clean = reconcileLockedFolders({
      docLockedFolders: new Map(),
      sharedPinned: new Set(),
      sharedLocations: {},
      lastSyncedFolders: new Map(),
      spaceIds,
    });
    assert.deepEqual(clean.docChanges, []);
  });

  it("adopts the doc folder into shared when pinned locally but missing", () => {
    const result = reconcileLockedFolders({
      docLockedFolders: new Map([["sp1", "/doc"]]),
      sharedPinned: new Set(["sp1"]),
      sharedLocations: { other: "/keep" },
      lastSyncedFolders: new Map(),
      spaceIds,
    });
    assert.equal(result.sharedChanged, true);
    assert.deepEqual(result.sharedLocations, { other: "/keep", sp1: "/doc" });
    assert.deepEqual(result.docChanges, []);
    assert.equal(result.nextLastSyncedFolders.get("sp1"), "/doc");
  });

  it("pushes the local folder when pinned but the doc folder is absent (self-heal)", () => {
    const result = reconcileLockedFolders({
      docLockedFolders: new Map(),
      sharedPinned: new Set(["sp1"]),
      sharedLocations: { sp1: "/local" },
      lastSyncedFolders: new Map([["sp1", "/local"]]),
      spaceIds,
    });
    assert.deepEqual(result.docChanges, [{ id: "sp1", lockedFolder: "/local" }]);
    assert.equal(Object.prototype.hasOwnProperty.call(result.docChanges[0], "pinned"), false);
    assert.equal(result.nextLastSyncedFolders.get("sp1"), "/local");
    assert.equal(result.sharedChanged, false);
  });

  it("does nothing when pinned values are equal", () => {
    const result = reconcileLockedFolders({
      docLockedFolders: new Map([["sp1", "/same"]]),
      sharedPinned: new Set(["sp1"]),
      sharedLocations: { sp1: "/same" },
      lastSyncedFolders: new Map([["sp1", "/old-baseline"]]),
      spaceIds,
    });
    assert.deepEqual(result.docChanges, []);
    assert.equal(result.sharedChanged, false);
    assert.equal(result.nextLastSyncedFolders.get("sp1"), "/same");
  });

  it("pushes local when local changed since the baseline, keeping the baseline pending", () => {
    const result = reconcileLockedFolders({
      docLockedFolders: new Map([["sp1", "/old"]]),
      sharedPinned: new Set(["sp1"]),
      sharedLocations: { sp1: "/new" },
      lastSyncedFolders: new Map([["sp1", "/old"]]),
      spaceIds,
    });
    assert.deepEqual(result.docChanges, [{ id: "sp1", lockedFolder: "/new" }]);
    assert.equal(Object.prototype.hasOwnProperty.call(result.docChanges[0], "pinned"), false);
    assert.equal(result.nextLastSyncedFolders.get("sp1"), "/old");
    assert.equal(result.sharedChanged, false);
  });

  it("adopts the doc folder when it changed since the baseline", () => {
    const result = reconcileLockedFolders({
      docLockedFolders: new Map([["sp1", "/doc-new"]]),
      sharedPinned: new Set(["sp1"]),
      sharedLocations: { sp1: "/old" },
      lastSyncedFolders: new Map([["sp1", "/old"]]),
      spaceIds,
    });
    assert.deepEqual(result.docChanges, []);
    assert.equal(result.sharedChanged, true);
    assert.deepEqual(result.sharedLocations, { sp1: "/doc-new" });
    assert.equal(result.nextLastSyncedFolders.get("sp1"), "/doc-new");
  });

  it("does nothing when pinned and both folders are missing, dropping stale baseline", () => {
    const result = reconcileLockedFolders({
      docLockedFolders: new Map(),
      sharedPinned: new Set(["sp1"]),
      sharedLocations: {},
      lastSyncedFolders: new Map([["sp1", "/stale"]]),
      spaceIds,
    });
    assert.deepEqual(result.docChanges, []);
    assert.equal(result.sharedChanged, false);
    assert.equal(result.nextLastSyncedFolders.has("sp1"), false);
  });

  it("keeps baselines and ignores writes for ids out of scope", () => {
    const result = reconcileLockedFolders({
      docLockedFolders: new Map([["sp2", "/leftover"]]),
      sharedPinned: new Set(),
      sharedLocations: { sp2: "/doc" },
      lastSyncedFolders: new Map([["sp1", "/a"], ["sp2", "/b"]]),
      spaceIds,
    });
    assert.deepEqual(result.docChanges, []);
    assert.equal(result.sharedChanged, false);
    assert.deepEqual([...result.nextLastSyncedFolders], [["sp2", "/b"]]);
    assert.deepEqual(result.sharedLocations, { sp2: "/doc" });
  });

  it("self-heal happens once: feeding the written result back emits no further doc changes", async () => {
    const server = createDocServer({
      spaces: [{ id: "sp1", name: "alpha", folder: "/tmp", tabs: [], "spaces-plus": { pinned: true } }],
    });
    const sharedPinned = new Set(["sp1"]);
    const sharedLocations = { sp1: "/local" };
    let lastSyncedFolders = new Map([["sp1", "/local"]]);
    let docChanges = null;
    let nextLast = null;

    const pins = readDocPins(server.doc);
    const first = reconcileLockedFolders({
      docLockedFolders: pins.lockedFolders,
      sharedPinned,
      sharedLocations,
      lastSyncedFolders,
      spaceIds,
    });
    assert.deepEqual(first.docChanges, [{ id: "sp1", lockedFolder: "/local" }]);
    docChanges = first.docChanges;
    nextLast = first.nextLastSyncedFolders;
    const write = await writeDocPinsCas(server.rpc, docChanges);
    assert.equal(write.ok, true);
    assert.equal(write.changed, true);
    assert.equal(server.calls.set, 1);
    lastSyncedFolders = applyCommittedFolderChanges(nextLast, docChanges);

    const pinsAfter = readDocPins(server.doc);
    const second = reconcileLockedFolders({
      docLockedFolders: pinsAfter.lockedFolders,
      sharedPinned,
      sharedLocations,
      lastSyncedFolders,
      spaceIds,
    });
    assert.deepEqual(second.docChanges, []);
    const writeAgain = await writeDocPinsCas(server.rpc, second.docChanges);
    assert.equal(writeAgain.ok, true);
    assert.equal(writeAgain.changed, false);
    assert.equal(server.calls.set, 1);
  });

  it("failed CAS keeps the previous baseline and retries the folder push", async () => {
    const server = createDocServer(
      { spaces: [{ id: "sp1", name: "alpha", folder: "/tmp", tabs: [], "spaces-plus": { pinned: true } }] },
      { conflicts: 100 },
    );
    const sharedPinned = new Set(["sp1"]);
    const sharedLocations = { sp1: "/local" };
    let lastSyncedFolders = new Map([["sp1", "/prev"]]);
    const pins = readDocPins(server.doc);
    const result = reconcileLockedFolders({
      docLockedFolders: pins.lockedFolders,
      sharedPinned,
      sharedLocations,
      lastSyncedFolders,
      spaceIds,
    });
    assert.deepEqual(result.docChanges, [{ id: "sp1", lockedFolder: "/local" }]);
    lastSyncedFolders = result.nextLastSyncedFolders;
    assert.equal(lastSyncedFolders.get("sp1"), "/prev");

    const written = await writeDocPinsCas(server.rpc, result.docChanges);
    assert.equal(written.ok, false);
    if (written?.ok) lastSyncedFolders = applyCommittedFolderChanges(lastSyncedFolders, result.docChanges);
    assert.equal(lastSyncedFolders.get("sp1"), "/prev");

    const retryPins = readDocPins(server.doc);
    const retry = reconcileLockedFolders({
      docLockedFolders: retryPins.lockedFolders,
      sharedPinned,
      sharedLocations,
      lastSyncedFolders,
      spaceIds,
    });
    assert.deepEqual(retry.docChanges, [{ id: "sp1", lockedFolder: "/local" }]);
  });

  it("two desktops with different local folders converge on one doc value and stop writing", async () => {
    const server = createDocServer({
      spaces: [{ id: "sp1", name: "alpha", folder: "/tmp", tabs: [], "spaces-plus": { pinned: true } }],
    });
    const desktopA = {
      sharedPinned: new Set(["sp1"]),
      sharedLocations: { sp1: "/a" },
      lastSyncedFolders: new Map([["sp1", "/a"]]),
    };
    const desktopB = {
      sharedPinned: new Set(["sp1"]),
      sharedLocations: { sp1: "/b" },
      lastSyncedFolders: new Map([["sp1", "/b"]]),
    };
    const writeCounts = [];
    for (let round = 0; round < 12; round++) {
      const desk = round % 2 === 0 ? desktopA : desktopB;
      const pins = readDocPins(server.doc);
      const pinResult = reconcilePins({
        docPinned: pins.pinned,
        docExplicit: pins.explicit,
        sharedPinned: desk.sharedPinned,
        lastSyncedPinned: new Set(["sp1"]),
        spaceIds,
      });
      assert.deepEqual(pinResult.docChanges, []);
      const folderResult = reconcileLockedFolders({
        docLockedFolders: pins.lockedFolders,
        sharedPinned: pinResult.sharedPinned,
        sharedLocations: desk.sharedLocations,
        lastSyncedFolders: desk.lastSyncedFolders,
        spaceIds,
      });
      desk.lastSyncedFolders = folderResult.nextLastSyncedFolders;
      if (folderResult.sharedChanged) desk.sharedLocations = folderResult.sharedLocations;
      const changes = mergeDocChanges(pinResult.docChanges, folderResult.docChanges);
      if (changes.length) {
        const written = await writeDocPinsCas(server.rpc, changes);
        assert.equal(written.ok, true);
        if (written?.ok) {
          desk.lastSyncedFolders = applyCommittedFolderChanges(desk.lastSyncedFolders, folderResult.docChanges);
        }
      }
      writeCounts.push(server.calls.set);
    }
    const finalFolder = server.doc.spaces[0]["spaces-plus"].locked_folder;
    assert.equal(desktopA.sharedLocations.sp1, finalFolder);
    assert.equal(desktopB.sharedLocations.sp1, finalFolder);
    assert.ok(server.calls.set <= 2);
    assert.equal(writeCounts.at(-1), writeCounts.at(-4));
    assert.equal(writeCounts.at(-1), writeCounts.at(-8));
  });

  it("unpin then re-pin elsewhere between polls pushes the new folder without carrying pinned", async () => {
    const server = createDocServer({
      spaces: [
        {
          id: "sp1",
          "spaces-plus": { pinned: true, locked_folder: "/old", keep: "yes" },
        },
      ],
    });
    const sharedPinned = new Set(["sp1"]);
    const sharedLocations = { sp1: "/new" };
    const lastSyncedFolders = new Map([["sp1", "/old"]]);
    const pins = readDocPins(server.doc);
    const pinResult = reconcilePins({
      docPinned: pins.pinned,
      docExplicit: pins.explicit,
      sharedPinned,
      lastSyncedPinned: new Set(["sp1"]),
      spaceIds,
    });
    assert.deepEqual(pinResult.docChanges, []);
    const folderResult = reconcileLockedFolders({
      docLockedFolders: pins.lockedFolders,
      sharedPinned: pinResult.sharedPinned,
      sharedLocations,
      lastSyncedFolders,
      spaceIds,
    });
    assert.deepEqual(folderResult.docChanges, [{ id: "sp1", lockedFolder: "/new" }]);
    assert.equal(Object.prototype.hasOwnProperty.call(folderResult.docChanges[0], "pinned"), false);
    const written = await writeDocPinsCas(server.rpc, folderResult.docChanges);
    assert.equal(written.ok, true);
    assert.equal(server.calls.set, 1);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].locked_folder, "/new");
    assert.equal(server.doc.spaces[0]["spaces-plus"].keep, "yes");
  });

  it("maps remote machine-qualified ids to raw document ids", () => {
    const machine = "laptop";
    const pins = readDocPins({
      spaces: [{ id: "sp123", "spaces-plus": { pinned: true, locked_folder: "/remote" } }],
    });
    assert.equal(pins.lockedFolders.get("sp123"), "/remote");
    const docLockedFolders = new Map();
    for (const [rawId, folder] of pins.lockedFolders) {
      docLockedFolders.set(toSharedId(rawId, machine), folder);
    }
    const adopted = reconcileLockedFolders({
      docLockedFolders,
      sharedPinned: new Set(["laptop/sp123"]),
      sharedLocations: {},
      lastSyncedFolders: new Map(),
      spaceIds: new Set(["laptop/sp123"]),
    });
    assert.equal(adopted.sharedChanged, true);
    assert.deepEqual(adopted.sharedLocations, { "laptop/sp123": "/remote" });

    const pushed = reconcileLockedFolders({
      docLockedFolders: new Map(),
      sharedPinned: new Set(["laptop/sp123"]),
      sharedLocations: { "laptop/sp123": "/new" },
      lastSyncedFolders: new Map([["laptop/sp123", "/new"]]),
      spaceIds: new Set(["laptop/sp123"]),
    });
    assert.deepEqual(pushed.docChanges, [{ id: "laptop/sp123", lockedFolder: "/new" }]);
    const raw = pushed.docChanges.map((change) => ({
      id: toDocId(change.id, machine),
      lockedFolder: change.lockedFolder,
    }));
    assert.deepEqual(raw, [{ id: "sp123", lockedFolder: "/new" }]);
  });

  it("degrades cleanly on malformed inputs without throwing", () => {
    assert.doesNotThrow(() =>
      reconcileLockedFolders({
        docLockedFolders: "bad",
        sharedPinned: "bad",
        sharedLocations: null,
        lastSyncedFolders: 42,
        spaceIds: null,
      }),
    );
    const result = reconcileLockedFolders({
      docLockedFolders: { sp1: 42, sp2: "" },
      sharedPinned: new Set(["sp1"]),
      sharedLocations: { sp1: 7 },
      lastSyncedFolders: null,
      spaceIds: new Set(["sp1"]),
    });
    assert.deepEqual(result.docChanges, []);
    assert.equal(result.sharedChanged, false);
    assert.deepEqual(result.sharedLocations, { sp1: 7 });
    assert.deepEqual([...result.nextLastSyncedFolders], []);
  });
});

describe("folder baselines and merged changes", () => {
  it("applyCommittedFolderChanges updates only folder entries", () => {
    const base = new Map([["sp1", "/old"], ["sp2", "/keep"]]);
    const next = applyCommittedFolderChanges(base, [
      { id: "sp1", pinned: false },
      { id: "sp2", lockedFolder: null },
      { id: "sp3", lockedFolder: "/new" },
      { id: "sp1", lockedFolder: "/changed" },
    ]);
    assert.notEqual(next, base);
    assert.deepEqual([...base], [["sp1", "/old"], ["sp2", "/keep"]]);
    assert.deepEqual([...next], [["sp1", "/changed"], ["sp3", "/new"]]);
  });

  it("mergeDocChanges combines pin and folder changes for the same id", () => {
    const merged = mergeDocChanges(
      [{ id: "sp1", pinned: true }, { id: "sp2", pinned: false }],
      [{ id: "sp1", lockedFolder: "/x" }, { id: "sp2", lockedFolder: null }],
    );
    assert.deepEqual(merged, [
      { id: "sp1", pinned: true, lockedFolder: "/x" },
      { id: "sp2", pinned: false, lockedFolder: null },
    ]);
  });
});

describe("writeDocPinsCas", () => {
  it("retries on conflict and succeeds on the bumped version", async () => {
    const server = createDocServer(
      {
        spaces: [
          { id: "sp1", name: "one", folder: "/tmp", tabs: [], "spaces-plus": { keep: 1 } },
        ],
      },
      {
        conflicts: 2,
        onConflict: ({ doc }) => {
          // Simulate another writer adding a tab and unknown field on each conflict.
          if (doc?.spaces?.[0]) {
            doc.spaces[0].tabs.push({ id: `external-${doc.spaces[0].tabs.length}`, root: { type: "row", children: [] } });
            doc.spaces[0].externalTouched = true;
          }
        },
      },
    );
    const result = await writeDocPinsCas(server.rpc, [{ id: "sp1", pinned: true }]);
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(result.attempts, 3);
    assert.equal(server.calls.get, 3);
    assert.equal(server.calls.set, 3);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].keep, 1);
    assert.equal(server.doc.spaces[0].externalTouched, true);
    assert.equal(server.doc.spaces[0].tabs.length, 2);
  });

  it("stops after maxAttempts conflicts without throwing", async () => {
    const server = createDocServer(
      { spaces: [{ id: "sp1", name: "one", folder: "/tmp", tabs: [] }] },
      { conflicts: 100 },
    );
    const result = await writeDocPinsCas(server.rpc, [{ id: "sp1", pinned: true }], 3);
    assert.equal(result.ok, false);
    assert.equal(result.changed, false);
    assert.equal(result.conflict, true);
    assert.equal(result.attempts, 3);
    assert.equal(server.calls.get, 3);
    assert.equal(server.calls.set, 3);
  });

  it("returns early with no doc.set when the document is null, empty, or malformed", async () => {
    for (const doc of [null, {}, { spaces: null }, { spaces: "bad" }]) {
      const server = createDocServer(doc, { version: 0 });
      const result = await writeDocPinsCas(server.rpc, [{ id: "sp1", pinned: true }]);
      assert.equal(result.ok, true);
      assert.equal(result.changed, false);
      assert.equal(result.attempts, 1);
      assert.equal(server.calls.set, 0);
    }
  });

  it("never throws on rpc rejection or malformed responses", async () => {
    const rejecting = async () => {
      throw new Error("hc missing");
    };
    const rejected = await writeDocPinsCas(rejecting, [{ id: "sp1", pinned: true }]);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.changed, false);

    const garbage = async () => "not an object";
    const malformed = await writeDocPinsCas(garbage, [{ id: "sp1", pinned: true }]);
    assert.equal(malformed.ok, false);
    assert.equal(malformed.changed, false);

    const customError = async (request) => ({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -1, message: "offline", data: { kind: "unavailable" } },
    });
    const failed = await writeDocPinsCas(customError, [{ id: "sp1", pinned: true }]);
    assert.equal(failed.ok, false);
    assert.equal(failed.changed, false);
    assert.equal(failed.attempts, 1);
  });

  it("accepts a two-argument rpc(method, params) form, including default params", async () => {
    for (const withDefault of [false, true]) {
      const server = createDocServer({
        spaces: [{ id: "sp1", name: "one", folder: "/tmp", tabs: [] }],
      });
      const serverFor = (method, params) => server.rpc({ jsonrpc: "2.0", id: 7, method, params });
      const rpc = withDefault
        ? async (method, params = {}) => serverFor(method, params)
        : async (method, params) => serverFor(method, params);
      const result = await writeDocPinsCas(rpc, [{ id: "sp1", pinned: true }]);
      assert.equal(result.ok, true);
      assert.equal(result.changed, true);
      assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);
    }
  });

  it("re-applies a folder-only change on the new doc after a conflict", async () => {
    const server = createDocServer(
      {
        spaces: [
          {
            id: "sp1",
            name: "one",
            folder: "/tmp",
            tabs: [],
            "spaces-plus": { pinned: true, locked_folder: "/old", keep: 1 },
          },
        ],
      },
      {
        conflicts: 1,
        onConflict: ({ doc }) => {
          doc.spaces[0].tabs.push({ id: "external", root: { type: "row", children: [] } });
          doc.spaces[0]["spaces-plus"].locked_folder = "/external";
        },
      },
    );
    const result = await writeDocPinsCas(server.rpc, [{ id: "sp1", lockedFolder: "/new" }]);
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(result.attempts, 2);
    assert.equal(server.calls.get, 2);
    assert.equal(server.calls.set, 2);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, true);
    assert.equal(server.doc.spaces[0]["spaces-plus"].locked_folder, "/new");
    assert.equal(server.doc.spaces[0]["spaces-plus"].keep, 1);
    assert.equal(server.doc.spaces[0].tabs.length, 1);
  });

  it("a folder-only change re-applied after a conflict does not undo an unpin", async () => {
    const server = createDocServer(
      {
        spaces: [
          {
            id: "sp1",
            name: "one",
            folder: "/tmp",
            tabs: [],
            "spaces-plus": { pinned: true, locked_folder: "/old", keep: 1 },
          },
        ],
      },
      {
        conflicts: 1,
        onConflict: ({ doc }) => {
          doc.spaces[0]["spaces-plus"].pinned = false;
          delete doc.spaces[0]["spaces-plus"].locked_folder;
        },
      },
    );
    const result = await writeDocPinsCas(server.rpc, [{ id: "sp1", lockedFolder: "/new" }]);
    assert.equal(result.ok, true);
    assert.equal(result.changed, false);
    assert.equal(result.attempts, 2);
    assert.equal(server.calls.set, 1);
    assert.equal(server.doc.spaces[0]["spaces-plus"].pinned, false);
    assert.equal("locked_folder" in server.doc.spaces[0]["spaces-plus"], false);
  });

  it("does not call doc.set when the locked folder already matches", async () => {
    const server = createDocServer({
      spaces: [
        { id: "sp1", "spaces-plus": { pinned: true, locked_folder: "/same", keep: 1 } },
      ],
    });
    const result = await writeDocPinsCas(server.rpc, [{ id: "sp1", lockedFolder: "/same" }]);
    assert.equal(result.ok, true);
    assert.equal(result.changed, false);
    assert.equal(result.attempts, 1);
    assert.equal(server.calls.set, 0);
  });

  it("writes merged pin and folder changes for one space in a single doc.set", async () => {
    const server = createDocServer({
      spaces: [{ id: "sp1", name: "one", folder: "/tmp", tabs: [], "spaces-plus": { pinned: false } }],
    });
    const changes = mergeDocChanges(
      [{ id: "sp1", pinned: true }],
      [{ id: "sp1", lockedFolder: "/folder" }],
    );
    const result = await writeDocPinsCas(server.rpc, changes);
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(server.calls.set, 1);
    assert.deepEqual(server.doc.spaces[0]["spaces-plus"], {
      pinned: true,
      locked_folder: "/folder",
    });
  });
});
