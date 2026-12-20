// Space pin synchronization between the core's `herdr-app` document and the
// mod's `shared("spaces.pinned")` / `shared("spaces.pinned_locations")`. Pure
// logic only: no `herdr` imports, so the module is testable with `node --test`.
//
// Document contract (per machine):
// - Top level contains only `spaces` (never add top-level keys).
// - A pinned space carries `"spaces-plus": { "pinned": true }`; absent or
//   `false` means unpinned.
// - A pinned space may carry `"spaces-plus": { "locked_folder": "/abs/path" }`
//   mirrored from `shared("spaces.pinned_locations")`. The key exists only
//   while `pinned` is `true`; unpinning deletes it in the same write.
// - Every other field on a space (tabs, root, unknown fields, other keys
//   inside `"spaces-plus"`) is preserved on every transform.

const DOCUMENT_NAME = "herdr-app";

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Deep-clone plain JSON-like data so transforms never mutate their input.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isObject(value)) {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = clone(item);
    return copy;
  }
  return value;
}

/**
 * Coerce an iterable/array/Set of ids into a fresh Set.
 * @param {Iterable<string> | null | undefined} value
 * @returns {Set<string>}
 */
function toSet(value) {
  if (value instanceof Set) return new Set(value);
  if (Array.isArray(value)) return new Set(value);
  if (value && typeof value !== "string" && typeof value[Symbol.iterator] === "function") {
    return new Set(value);
  }
  return new Set();
}

/**
 * Normalize a folder value: non-blank strings are kept as is; absent, blank,
 * or non-string values read as "no folder".
 * @param {any} value
 * @returns {string | null}
 */
function cleanFolder(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * Normalize a Map or plain object of id -> folder into a fresh Map of
 * non-blank folders.
 * @param {Map<string, string> | Record<string, string> | null | undefined} value
 * @returns {Map<string, string>}
 */
function toFolderMap(value) {
  const map = new Map();
  const add = (id, folder) => {
    if (typeof id !== "string" || !id) return;
    const clean = cleanFolder(folder);
    if (clean !== null) map.set(id, clean);
  };
  if (value instanceof Map) {
    for (const [id, folder] of value) add(id, folder);
  } else if (isObject(value)) {
    for (const [id, folder] of Object.entries(value)) add(id, folder);
  }
  return map;
}

/**
 * Map a desktop space id (machine-qualified for remote machines) to the raw
 * id stored in that machine's `herdr-app` document.
 * @param {string} spaceId
 * @param {string | null | undefined} machine
 * @returns {string}
 */
export function toDocId(spaceId, machine) {
  if (typeof spaceId !== "string" || !machine) return spaceId;
  const prefix = `${machine}/`;
  return spaceId.startsWith(prefix) ? spaceId.slice(prefix.length) : spaceId;
}

/**
 * Map a raw `herdr-app` document space id to the id used by `spaces()` and
 * `shared("spaces.pinned")` (machine-qualified for remote machines).
 * @param {string} docId
 * @param {string | null | undefined} machine
 * @returns {string}
 */
export function toSharedId(docId, machine) {
  if (typeof docId !== "string" || !machine) return docId;
  const prefix = `${machine}/`;
  return docId.startsWith(prefix) ? docId : `${prefix}${docId}`;
}

/**
 * Extract pinned, explicit pin, and locked-folder fields from a `herdr-app`
 * document. `explicit` distinguishes `"spaces-plus": { "pinned": false }` from
 * a space whose pin field never existed (needed for desktop-to-doc migration).
 * `lockedFolders` includes a non-blank `locked_folder` whatever `pinned` is;
 * `leftoverLockedFolders` lists ids whose folder key sits on an unpinned space.
 * @param {any} doc
 * @returns {{
 *   pinned: Set<string>,
 *   explicit: Set<string>,
 *   lockedFolders: Map<string, string>,
 *   leftoverLockedFolders: Set<string>,
 * }}
 */
export function readDocPins(doc) {
  const pinned = new Set();
  const explicit = new Set();
  const lockedFolders = new Map();
  const leftoverLockedFolders = new Set();
  if (!isObject(doc) || !Array.isArray(doc.spaces)) {
    return { pinned, explicit, lockedFolders, leftoverLockedFolders };
  }
  for (const space of doc.spaces) {
    if (!isObject(space) || typeof space.id !== "string" || !space.id) continue;
    const namespace = space["spaces-plus"];
    if (!isObject(namespace)) continue;
    if (typeof namespace.pinned === "boolean") {
      explicit.add(space.id);
      if (namespace.pinned) pinned.add(space.id);
    }
    const folder = cleanFolder(namespace.locked_folder);
    if (folder !== null) {
      lockedFolders.set(space.id, folder);
      if (namespace.pinned !== true) leftoverLockedFolders.add(space.id);
    }
  }
  return { pinned, explicit, lockedFolders, leftoverLockedFolders };
}

/**
 * Normalize the accepted pin/folder-change shapes into merged `{ id, pinned?,
 * lockedFolder? }` entries. Accepts an array of changes, a Map, a Set of ids
 * (pinned true), a single `{ id, ... }`, or a `{ [id]: boolean }` object.
 * `undefined` leaves a field alone; `lockedFolder: null` (or a blank string)
 * deletes the key. Existing `{ id, pinned }` shapes keep working.
 * @param {any} pinChanges
 * @returns {Array<{ id: string, pinned?: boolean, lockedFolder?: string | null }>}
 */
function normalizeDocChanges(pinChanges) {
  const merged = new Map();
  const applyPatch = (id, patch) => {
    if (typeof id !== "string" || !id) return;
    const current = merged.get(id) ?? { id };
    let touched = false;
    if (typeof patch.pinned === "boolean") {
      current.pinned = patch.pinned;
      touched = true;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "lockedFolder")) {
      current.lockedFolder = patch.lockedFolder;
      touched = true;
    }
    if (touched) merged.set(id, current);
  };
  const addObject = (entry) => {
    if (!isObject(entry) || typeof entry.id !== "string" || !entry.id) return;
    const patch = {};
    if (typeof entry.pinned === "boolean") patch.pinned = entry.pinned;
    if (Object.prototype.hasOwnProperty.call(entry, "lockedFolder")) {
      const value = entry.lockedFolder;
      if (value === null) patch.lockedFolder = null;
      else if (typeof value === "string") patch.lockedFolder = value.trim() === "" ? null : value;
    }
    applyPatch(entry.id, patch);
  };
  if (!pinChanges) return [];
  if (Array.isArray(pinChanges)) {
    for (const entry of pinChanges) {
      if (Array.isArray(entry)) {
        if (typeof entry[1] === "boolean") applyPatch(entry[0], { pinned: entry[1] });
        else if (isObject(entry[1])) addObject({ ...entry[1], id: entry[0] });
      } else {
        addObject(entry);
      }
    }
  } else if (pinChanges instanceof Map) {
    for (const [id, value] of pinChanges) {
      if (typeof value === "boolean") applyPatch(id, { pinned: value });
      else if (isObject(value)) addObject({ ...value, id });
    }
  } else if (pinChanges instanceof Set) {
    for (const id of pinChanges) applyPatch(id, { pinned: true });
  } else if (isObject(pinChanges)) {
    if (typeof pinChanges.id === "string" && pinChanges.id) {
      addObject(pinChanges);
    } else {
      for (const [id, value] of Object.entries(pinChanges)) {
        if (typeof value === "boolean") applyPatch(id, { pinned: value });
        else if (isObject(value)) addObject({ ...value, id });
      }
    }
  }
  return [...merged.values()];
}

/**
 * Merge pin and locked-folder changes by id so a single space goes out in one
 * document write. Accepts any shape `applyPinsToDoc` accepts.
 * @param {...any} changeLists
 * @returns {Array<{ id: string, pinned?: boolean, lockedFolder?: string | null }>}
 */
export function mergeDocChanges(...changeLists) {
  const merged = new Map();
  for (const list of changeLists) {
    for (const change of normalizeDocChanges(list)) {
      const current = merged.get(change.id) ?? { id: change.id };
      if (typeof change.pinned === "boolean") current.pinned = change.pinned;
      if (Object.prototype.hasOwnProperty.call(change, "lockedFolder")) {
        current.lockedFolder = change.lockedFolder;
      }
      merged.set(change.id, current);
    }
  }
  return [...merged.values()];
}

/**
 * Apply pin and locked-folder changes to a `herdr-app` document without losing
 * any other data. Preserves `tabs`, `root`, unknown fields on every space,
 * unknown keys inside `"spaces-plus"`, and never adds top-level keys.
 * `locked_folder` is only written while the resulting `pinned` is strictly
 * `true`; otherwise it is deleted, even when a folder was asked for. A change
 * that only concerns the folder never carries or writes `pinned`. Malformed or
 * null docs are returned unchanged with `changed: false`; nothing different
 * returns the same doc reference.
 * @param {any} doc
 * @param {any} pinChanges
 * @returns {{ doc: any, changed: boolean }}
 */
export function applyPinsToDoc(doc, pinChanges) {
  const changes = normalizeDocChanges(pinChanges);
  if (!changes.length || !isObject(doc) || !Array.isArray(doc.spaces)) {
    return { doc, changed: false };
  }
  const byId = new Map();
  for (const change of changes) byId.set(change.id, change);

  const nextDoc = clone(doc);
  let changed = false;
  for (const space of nextDoc.spaces) {
    if (!isObject(space) || typeof space.id !== "string" || !byId.has(space.id)) continue;
    const change = byId.get(space.id);
    const current = space["spaces-plus"];
    const currentNamespace = isObject(current) ? current : null;
    let nextNamespace = currentNamespace ? { ...currentNamespace } : null;
    let spaceChanged = false;

    if (typeof change.pinned === "boolean") {
      if (!nextNamespace) nextNamespace = {};
      if (nextNamespace.pinned !== change.pinned) {
        nextNamespace.pinned = change.pinned;
        spaceChanged = true;
      }
    }

    const resultingPinned = typeof change.pinned === "boolean"
      ? change.pinned
      : nextNamespace?.pinned === true;

    if (resultingPinned !== true) {
      if (nextNamespace && Object.prototype.hasOwnProperty.call(nextNamespace, "locked_folder")) {
        delete nextNamespace.locked_folder;
        spaceChanged = true;
      }
    } else if (Object.prototype.hasOwnProperty.call(change, "lockedFolder")) {
      if (change.lockedFolder === null) {
        if (nextNamespace && Object.prototype.hasOwnProperty.call(nextNamespace, "locked_folder")) {
          delete nextNamespace.locked_folder;
          spaceChanged = true;
        }
      } else {
        if (!nextNamespace) nextNamespace = {};
        if (nextNamespace.locked_folder !== change.lockedFolder) {
          nextNamespace.locked_folder = change.lockedFolder;
          spaceChanged = true;
        }
      }
    }

    if (spaceChanged) {
      space["spaces-plus"] = nextNamespace;
      changed = true;
    }
  }
  return changed ? { doc: nextDoc, changed: true } : { doc, changed: false };
}

/**
 * Advance the last-synced pin baseline after a doc write committed `docChanges`.
 * Applies each `{ id, pinned }` change (`add` when pinned, `delete` when not)
 * to a fresh Set so the next reconcile treats our own write as agreed.
 * Folder-only entries are ignored.
 * @param {Iterable<string> | null | undefined} lastSyncedPinned
 * @param {Iterable<{ id: string, pinned: boolean }> | null | undefined} docChanges
 * @returns {Set<string>}
 */
export function applyCommittedDocChanges(lastSyncedPinned, docChanges) {
  const next = toSet(lastSyncedPinned);
  for (const change of normalizeDocChanges(docChanges)) {
    if (typeof change.pinned !== "boolean") continue;
    if (change.pinned) next.add(change.id);
    else next.delete(change.id);
  }
  return next;
}

/**
 * Advance the last-synced locked-folder baseline after a doc write committed
 * `docChanges`. Applies each `{ id, lockedFolder }` change (`set` for a string,
 * `delete` for `null`) to a fresh Map; pin-only entries are ignored. A pending
 * push keeps its previous baseline until the CAS write reports success.
 * @param {Map<string, string> | Record<string, string> | null | undefined} lastSyncedFolders
 * @param {Iterable<{ id: string, lockedFolder?: string | null }> | null | undefined} docChanges
 * @returns {Map<string, string>}
 */
export function applyCommittedFolderChanges(lastSyncedFolders, docChanges) {
  const next = toFolderMap(lastSyncedFolders);
  for (const change of normalizeDocChanges(docChanges)) {
    if (!Object.prototype.hasOwnProperty.call(change, "lockedFolder")) continue;
    if (change.lockedFolder === null) next.delete(change.id);
    else if (typeof change.lockedFolder === "string") next.set(change.id, change.lockedFolder);
  }
  return next;
}

/**
 * Reconcile a machine's document pins, local shared pins, and the last
 * synchronized baseline without feedback loops.
 *
 * All ids are in the `spaces()`/shared namespace (machine-qualified for remote
 * machines). `spaceIds` scopes reconciliation to spaces that currently exist
 * on that machine when provided (undefined/null = no filter).
 *
 * Rules:
 * - Doc field absent + shared pinned -> migrate/push `pinned: true`.
 * - Local shared changed since last sync -> push the delta to the doc.
 * - Doc changed since last sync -> update shared to match the doc.
 * - Agreed states are no-ops; `nextLastSyncedPinned` keeps pending local doc
 *   pushes at their previous baseline until the doc write succeeds.
 *
 * @param {object} input
 * @param {Iterable<string>} [input.docPinned]
 * @param {Iterable<string>} [input.docExplicit]
 * @param {Iterable<string>} [input.sharedPinned]
 * @param {Iterable<string>} [input.lastSyncedPinned]
 * @param {Iterable<string> | null} [input.spaceIds]
 * @returns {{
 *   sharedPinned: Set<string>,
 *   sharedChanged: boolean,
 *   docChanges: Array<{ id: string, pinned: boolean }>,
 *   nextLastSyncedPinned: Set<string>,
 * }}
 */
export function reconcilePins({
  docPinned,
  docExplicit,
  sharedPinned,
  lastSyncedPinned,
  spaceIds,
} = {}) {
  const docP = toSet(docPinned);
  const docE = toSet(docExplicit);
  const sharedP = toSet(sharedPinned);
  const lastP = toSet(lastSyncedPinned);
  const known = spaceIds == null ? null : toSet(spaceIds);
  const ids = new Set([...docP, ...docE, ...sharedP, ...lastP, ...(known ?? [])]);

  const nextShared = new Set(sharedP);
  const nextLast = new Set();
  const docChanges = [];
  let sharedChanged = false;

  for (const id of ids) {
    if (known && !known.has(id)) {
      if (lastP.has(id)) nextLast.add(id);
      continue;
    }

    const docState = docP.has(id) ? true : docE.has(id) ? false : undefined;
    const sharedState = sharedP.has(id);
    const lastState = lastP.has(id);

    if (docState === undefined) {
      if (sharedState) {
        // The doc field never existed (e.g. Whistl absent): keep the existing
        // desktop pin and migrate it into the doc.
        docChanges.push({ id, pinned: true });
        if (lastState) nextLast.add(id);
      }
      // Absent + unpinned is already agreed; last stays false.
      continue;
    }

    if (sharedState === docState) {
      // Already in agreement: read-only poll, no writes.
      if (docState) nextLast.add(id);
      continue;
    }

    if (sharedState !== lastState) {
      // Local pin toggle in space-menu: push the shared target to the doc.
      docChanges.push({ id, pinned: sharedState });
      if (lastState) nextLast.add(id);
    } else {
      // Doc change (e.g. Whistl) arrived: mirror it into shared.
      if (docState) nextShared.add(id);
      else nextShared.delete(id);
      sharedChanged = true;
      if (docState) nextLast.add(id);
    }
  }

  return {
    sharedPinned: nextShared,
    sharedChanged,
    docChanges,
    nextLastSyncedPinned: nextLast,
  };
}

/**
 * Reconcile a machine's document locked folders, local shared locations, and
 * the last synchronized folder baseline. Run it with the post-reconcile pin
 * state (`sharedPinned` from `reconcilePins`).
 *
 * All ids are in the shared namespace. `spaceIds` scopes reconciliation to
 * spaces that currently exist on that machine when provided (undefined/null =
 * no filter); ids out of scope keep their baseline.
 *
 * Rules per in-scope id:
 * - Not pinned: delete a leftover doc key (`lockedFolder: null`); drop baseline.
 * - Pinned, local missing, doc present: adopt the doc folder into shared.
 * - Pinned, local present, doc absent: push local (one-time self-heal).
 * - Pinned, equal: no write; baseline = value.
 * - Pinned, different: local changed (`local !== last`) pushes local; else the
 *   doc changed and is adopted into shared.
 * - Pinned, both missing: nothing.
 * A pending push keeps the previous baseline until the CAS write commits.
 *
 * @param {object} input
 * @param {Map<string, string> | Record<string, string>} [input.docLockedFolders]
 * @param {Iterable<string>} [input.sharedPinned] post-reconcile pinned ids
 * @param {Record<string, string> | Map<string, string>} [input.sharedLocations]
 * @param {Map<string, string> | Record<string, string>} [input.lastSyncedFolders]
 * @param {Iterable<string> | null} [input.spaceIds]
 * @returns {{
 *   sharedLocations: Record<string, string>,
 *   sharedChanged: boolean,
 *   docChanges: Array<{ id: string, lockedFolder: string | null }>,
 *   nextLastSyncedFolders: Map<string, string>,
 * }}
 */
export function reconcileLockedFolders(input = {}) {
  const {
    docLockedFolders,
    sharedPinned,
    sharedLocations,
    lastSyncedFolders,
    spaceIds,
  } = isObject(input) ? input : {};
  const docF = toFolderMap(docLockedFolders);
  const localF = toFolderMap(sharedLocations);
  const lastF = toFolderMap(lastSyncedFolders);
  const pinned = toSet(sharedPinned);
  const known = spaceIds == null ? null : toSet(spaceIds);
  const ids = new Set([...docF.keys(), ...localF.keys(), ...lastF.keys(), ...(known ?? [])]);

  const nextLocations = sharedLocations instanceof Map
    ? Object.fromEntries(sharedLocations)
    : isObject(sharedLocations)
      ? { ...sharedLocations }
      : {};
  const nextLast = new Map();
  const docChanges = [];
  let sharedChanged = false;

  for (const id of ids) {
    if (known && !known.has(id)) {
      if (lastF.has(id)) nextLast.set(id, lastF.get(id));
      continue;
    }

    const isPinned = pinned.has(id);
    const doc = docF.get(id) ?? null;
    const local = localF.get(id) ?? null;
    const last = lastF.get(id) ?? null;

    if (!isPinned) {
      if (doc !== null) docChanges.push({ id, lockedFolder: null });
      // Baseline dropped: the pin is gone.
      continue;
    }

    if (local === null && doc !== null) {
      // Pin arrived (e.g. from Whistl) with its folder: adopt it locally.
      if (nextLocations[id] !== doc) {
        nextLocations[id] = doc;
        sharedChanged = true;
      }
      nextLast.set(id, doc);
      continue;
    }

    if (local !== null && doc === null) {
      // One-time self-heal for pins that already existed without a doc folder.
      docChanges.push({ id, lockedFolder: local });
      if (last !== null) nextLast.set(id, last);
      continue;
    }

    if (local === null && doc === null) {
      // Nothing to agree on; baseline dropped.
      continue;
    }

    if (local === doc) {
      // Already in agreement: read-only poll, no writes.
      nextLast.set(id, local);
      continue;
    }

    if (local !== last) {
      // Local folder changed (e.g. unpin then pin elsewhere): push local.
      docChanges.push({ id, lockedFolder: local });
      if (last !== null) nextLast.set(id, last);
    } else {
      // Doc folder changed (e.g. Whistl/re-pin): adopt it locally.
      if (nextLocations[id] !== doc) {
        nextLocations[id] = doc;
        sharedChanged = true;
      }
      nextLast.set(id, doc);
    }
  }

  return {
    sharedLocations: nextLocations,
    sharedChanged,
    docChanges,
    nextLastSyncedFolders: nextLast,
  };
}

let rpcSequence = 0;

/**
 * Whether an RPC function takes `(method, params)` rather than a request.
 * Inspects declared parameters too, because default values hide arity.
 * @param {Function} rpc
 * @returns {boolean}
 */
function rpcTakesMethodParams(rpc) {
  if (rpc.length >= 2) return true;
  try {
    const source = Function.prototype.toString.call(rpc);
    const match = source.match(/^[^(]*\(([^)]*)\)/);
    if (!match) return false;
    const params = match[1].split(",").map((param) => param.trim()).filter(Boolean);
    return params.length >= 2;
  } catch {
    return false;
  }
}

/**
 * Call an RPC function. The canonical form is `rpc(request)` returning a
 * JSON-RPC response; a two-argument `rpc(method, params)` is also accepted.
 * @param {Function} rpc
 * @param {string} method
 * @param {object} params
 * @returns {Promise<{ result?: any, error?: any }>}
 */
async function callRpc(rpc, method, params) {
  const request = { jsonrpc: "2.0", id: ++rpcSequence, method, params };
  let raw;
  try {
    raw = rpcTakesMethodParams(rpc) ? await rpc(method, params) : await rpc(request);
  } catch (error) {
    return { error };
  }
  if (!raw || typeof raw !== "object") {
    return { error: { kind: "invalid_response", message: "Invalid RPC response" } };
  }
  if (raw.error) return { error: raw.error };
  if (Object.prototype.hasOwnProperty.call(raw, "result")) return { result: raw.result };
  if (Object.prototype.hasOwnProperty.call(raw, "version") || Object.prototype.hasOwnProperty.call(raw, "value")) {
    return { result: raw };
  }
  return { error: { kind: "invalid_response", message: "Missing RPC result" } };
}

/**
 * Whether an RPC error is a document CAS conflict.
 * @param {any} error
 * @returns {boolean}
 */
function isConflict(error) {
  if (!error) return false;
  if (error.kind === "conflict") return true;
  if (error.data && error.data.kind === "conflict") return true;
  if (error.error && isConflict(error.error)) return true;
  const message = typeof error === "string" ? error : error.message;
  return typeof message === "string" && /conflict|is at version/i.test(message);
}

/**
 * Apply pin and locked-folder changes to the `herdr-app` document through a
 * CAS retry loop: `doc.get` -> `applyPinsToDoc` -> early return when unchanged
 * -> `doc.set` with the read version, retrying on `kind === "conflict"`.
 * Folder-only changes are re-applied without carrying `pinned`, so they never
 * undo an unpin that landed between attempts.
 * Never throws on null/empty/malformed documents or transport/CLI failures.
 * @param {Function} rpc `rpc(request)` or `rpc(method, params)` returning JSON-RPC responses
 * @param {any} pinChanges
 * @param {number} [maxAttempts]
 * @returns {Promise<{ ok: boolean, changed: boolean, doc?: any, version?: number, attempts: number, conflict?: boolean, error?: any }>}
 */
export async function writeDocPinsCas(rpc, pinChanges, maxAttempts = 5) {
  const limit = Number.isFinite(maxAttempts) && maxAttempts > 0 ? Math.floor(maxAttempts) : 1;
  if (typeof rpc !== "function") {
    return { ok: false, changed: false, attempts: 0, error: { kind: "invalid_rpc", message: "rpc must be a function" } };
  }
  let lastError = null;
  for (let attempt = 1; attempt <= limit; attempt++) {
    const got = await callRpc(rpc, "doc.get", { name: DOCUMENT_NAME });
    if (got.error) {
      lastError = got.error;
      if (isConflict(got.error)) continue;
      return { ok: false, changed: false, attempts: attempt, error: lastError };
    }

    const info = got.result;
    if (!isObject(info)) {
      return { ok: true, changed: false, doc: null, version: 0, attempts: attempt };
    }
    const doc = info.value ?? null;
    const version = info.version;
    const applied = applyPinsToDoc(doc, pinChanges);
    if (!applied.changed) {
      return { ok: true, changed: false, doc, version, attempts: attempt };
    }

    const set = await callRpc(rpc, "doc.set", { name: DOCUMENT_NAME, value: applied.doc, version });
    if (set.error) {
      lastError = set.error;
      if (isConflict(set.error)) continue;
      return { ok: false, changed: false, attempts: attempt, error: lastError };
    }
    const nextVersion =
      isObject(set.result) && typeof set.result.version === "number"
        ? set.result.version
        : typeof version === "number"
          ? version + 1
          : version;
    return { ok: true, changed: true, doc: applied.doc, version: nextVersion, attempts: attempt };
  }
  return { ok: false, changed: false, conflict: true, attempts: limit, error: lastError };
}
