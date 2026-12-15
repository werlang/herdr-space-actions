import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyCommittedDocChanges,
  applyPinsToDoc,
  readDocPins,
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
});
