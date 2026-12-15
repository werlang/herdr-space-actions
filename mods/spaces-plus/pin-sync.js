// Space pin synchronization between the core's `herdr-app` document and the
// mod's `shared("spaces.pinned")`. Pure logic only: no `herdr` imports, so the
// module is testable with `node --test`.
//
// Document contract (per machine):
// - Top level contains only `spaces` (never add top-level keys).
// - A pinned space carries `"spaces-plus": { "pinned": true }`; absent or
//   `false` means unpinned.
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
 * Extract pinned and explicit pin fields from a `herdr-app` document.
 * `explicit` distinguishes `"spaces-plus": { "pinned": false }` from a space
 * whose pin field never existed (needed for desktop-to-doc migration).
 * @param {any} doc
 * @returns {{ pinned: Set<string>, explicit: Set<string> }}
 */
export function readDocPins(doc) {
  const pinned = new Set();
  const explicit = new Set();
  if (!isObject(doc) || !Array.isArray(doc.spaces)) return { pinned, explicit };
  for (const space of doc.spaces) {
    if (!isObject(space) || typeof space.id !== "string" || !space.id) continue;
    const namespace = space["spaces-plus"];
    if (!isObject(namespace) || typeof namespace.pinned !== "boolean") continue;
    explicit.add(space.id);
    if (namespace.pinned) pinned.add(space.id);
  }
  return { pinned, explicit };
}

/**
 * Normalize the accepted pin-change shapes into an array of `{ id, pinned }`.
 * Accepts an array of changes, a Map, a Set of ids (pinned true), a single
 * `{ id, pinned }`, or a `{ [id]: boolean }` object.
 * @param {any} pinChanges
 * @returns {Array<{ id: string, pinned: boolean }>}
 */
function normalizePinChanges(pinChanges) {
  const changes = [];
  const push = (id, pinned) => {
    if (typeof id === "string" && id && typeof pinned === "boolean") changes.push({ id, pinned });
  };
  if (!pinChanges) return changes;
  if (Array.isArray(pinChanges)) {
    for (const entry of pinChanges) {
      if (Array.isArray(entry)) push(entry[0], entry[1]);
      else if (isObject(entry)) push(entry.id, entry.pinned);
    }
  } else if (pinChanges instanceof Map) {
    for (const [id, pinned] of pinChanges) push(id, pinned);
  } else if (pinChanges instanceof Set) {
    for (const id of pinChanges) push(id, true);
  } else if (isObject(pinChanges)) {
    if (typeof pinChanges.id === "string" && typeof pinChanges.pinned === "boolean") {
      push(pinChanges.id, pinChanges.pinned);
    } else {
      for (const [id, pinned] of Object.entries(pinChanges)) push(id, pinned);
    }
  }
  return changes;
}

/**
 * Apply pin changes to a `herdr-app` document without losing any other data.
 * Preserves `tabs`, `root`, unknown fields on every space, unknown keys inside
 * `"spaces-plus"`, and never adds top-level keys. Malformed/null docs are
 * returned unchanged with `changed: false`.
 * @param {any} doc
 * @param {any} pinChanges
 * @returns {{ doc: any, changed: boolean }}
 */
export function applyPinsToDoc(doc, pinChanges) {
  const changes = normalizePinChanges(pinChanges);
  if (!changes.length || !isObject(doc) || !Array.isArray(doc.spaces)) {
    return { doc, changed: false };
  }
  const byId = new Map();
  for (const change of changes) byId.set(change.id, change.pinned);
  if (!byId.size) return { doc, changed: false };

  const nextDoc = clone(doc);
  let changed = false;
  for (const space of nextDoc.spaces) {
    if (!isObject(space) || typeof space.id !== "string" || !byId.has(space.id)) continue;
    const target = byId.get(space.id);
    const current = space["spaces-plus"];
    if (isObject(current) && current.pinned === target) continue;
    const nextNamespace = isObject(current) ? { ...current } : {};
    nextNamespace.pinned = target;
    space["spaces-plus"] = nextNamespace;
    changed = true;
  }
  return changed ? { doc: nextDoc, changed: true } : { doc, changed: false };
}

/**
 * Advance the last-synced baseline after a doc write committed `docChanges`.
 * Applies each `{ id, pinned }` change (`add` when pinned, `delete` when not)
 * to a fresh Set so the next reconcile treats our own write as agreed.
 * @param {Iterable<string> | null | undefined} lastSyncedPinned
 * @param {Iterable<{ id: string, pinned: boolean }> | null | undefined} docChanges
 * @returns {Set<string>}
 */
export function applyCommittedDocChanges(lastSyncedPinned, docChanges) {
  const next = toSet(lastSyncedPinned);
  for (const change of normalizePinChanges(docChanges)) {
    if (change.pinned) next.add(change.id);
    else next.delete(change.id);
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
 * Apply pin changes to the `herdr-app` document through a CAS retry loop:
 * `doc.get` -> `applyPinsToDoc` -> early return when unchanged -> `doc.set`
 * with the read version, retrying on `kind === "conflict"`.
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
