/**
 * A small IndexedDB double for the `storage-indexeddb` tests.
 *
 * The fake implements only the surface `IndexedDbStorage` uses: `open` +
 * `onupgradeneeded` (including version bumps and `deleteObjectStore`),
 * `createObjectStore` / `createIndex`, `transaction`,
 * `objectStore().put/get/getAll/delete/clear/count` + `index().get/getAll`, and
 * `oncomplete` / `onerror` / `onabort`. It is faithful on the two properties the
 * storage contract leans on:
 *
 *   1. a transaction is a unit — writes are staged and only applied on
 *      `complete`; `abort()` (or a failed request) discards them, and a new
 *      transaction started afterwards sees the pre-crash state;
 *   2. `onsuccess` handlers run in a microtask *before* the transaction is
 *      allowed to complete, so a write queued from a read handler stays inside
 *      the same transaction (the read-then-write cursor pattern).
 *
 * Schema tests also need to read the result back, hence `inspect()`.
 *
 * It is not a general IndexedDB implementation: no cursors, no key ranges, no
 * multi-process locking.
 */

export function createFakeIndexedDB() {
  const databases = new Map();
  const transactions = [];
  let failure = null; // { remaining: number } — inject N failed writes per batch

  function open(name, version = 1) {
    const request = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
      transaction: null,
    };
    queueMicrotask(() => {
      let record = databases.get(name);
      if (!record) {
        // The data outlives a connection: closing a db and reopening it must
        // read the same rows, exactly like a browser restart.
        record = { version: 0, stores: new Map() };
        databases.set(name, record);
      }
      const target = Math.max(version, 1);
      const needsUpgrade = target > record.version;
      const snapshot = needsUpgrade ? snapshotStores(record.stores) : null;
      const db = createDatabase(name, record);
      db.version = target;
      request.result = db;

      let aborted = false;
      let upgradeFailure = null;
      request.transaction = {
        objectStore(storeName) {
          const meta = record.stores.get(storeName);
          if (!meta) throw new Error(`NotFoundError: ${storeName}`);
          return upgradeStoreApi(meta);
        },
        abort() {
          aborted = true;
        },
        error: null,
      };

      if (needsUpgrade) {
        try {
          // `oldVersion` is part of the real event and the upgrade ladder keys
          // off it (v2 → v3 rebuild vs v3 → v4 index-only). 0 = brand new.
          request.onupgradeneeded?.({ target: request, oldVersion: record.version });
        } catch (error) {
          upgradeFailure = error;
          aborted = true;
        }
      }

      // A microtask boundary, not an immediate call: the upgrade's own
      // `count().onsuccess` (e.g. before `parts.identity_key`) must run first,
      // exactly like a real upgrade transaction's request queue.
      queueMicrotask(() => {
        if (aborted || upgradeFailure) {
          if (snapshot) restoreStores(record.stores, snapshot);
          else record.stores.clear();
          request.error = upgradeFailure ?? new Error('AbortError: upgrade aborted');
          request.onerror?.({ target: request });
          return;
        }
        record.version = target;
        request.onsuccess?.({ target: request });
      });
    });
    return request;
  }

  const factory = {
    open,
    transactions,
    /** Make the next `count` put calls fail (per transaction batch). */
    failAfterWrites(count) {
      failure = { remaining: count };
    },
    databaseNames() {
      return [...databases.keys()];
    },
    /**
     * Read the persisted schema back: `version`, every store's key path, its
     * indexes (with `unique` / `sparse`) and its rows. Used by the v2 → v3
     * migration drill to assert what the upgrade actually built.
     */
    inspect(name) {
      const record = databases.get(name);
      if (!record) return undefined;
      const stores = {};
      for (const [storeName, meta] of record.stores) {
        stores[storeName] = {
          keyPath: meta.keyPath,
          indexes: [...meta.indexes].map(([indexName, index]) => ({
            name: indexName,
            keyPath: index.keyPath,
            unique: !!index.unique,
            sparse: !!index.sparse,
          })),
          docs: [...meta.docs.values()].map((doc) => clone(doc)),
        };
      }
      return { version: record.version, stores };
    },
  };
  return factory;

  /* -------------------------------------------------------------- database */

  function createDatabase(name, record) {
    const db = {
      name,
      version: record.version,
      closed: false,
      _stores: record.stores,
      objectStoreNames: {
        contains: (storeName) => record.stores.has(storeName),
      },
      createObjectStore(storeName, options = {}) {
        if (record.stores.has(storeName)) throw new Error(`ConstraintError: ${storeName} exists`);
        const meta = makeMeta(options.keyPath);
        record.stores.set(storeName, meta);
        return upgradeStoreApi(meta);
      },
      deleteObjectStore(storeName) {
        if (!record.stores.has(storeName)) {
          throw new Error(`NotFoundError: ${storeName} does not exist`);
        }
        record.stores.delete(storeName);
      },
      transaction(names, mode = 'readonly') {
        if (db.closed) throw new Error('InvalidStateError: database is closed');
        for (const storeName of names) {
          if (!record.stores.has(storeName)) throw new Error(`NotFoundError: ${storeName}`);
        }
        return createTransaction(db, [...names], mode);
      },
      close() {
        db.closed = true;
      },
    };
    return db;
  }

  function makeMeta(keyPath) {
    const meta = {
      keyPath,
      docs: new Map(),
      indexes: new Map(),
    };
    meta._api = () => upgradeStoreApi(meta);
    return meta;
  }

  function snapshotStores(stores) {
    const snapshot = new Map();
    for (const [name, meta] of stores) {
      snapshot.set(name, {
        keyPath: meta.keyPath,
        docs: new Map(meta.docs),
        indexes: new Map(meta.indexes),
      });
    }
    return snapshot;
  }

  function restoreStores(stores, snapshot) {
    stores.clear();
    for (const [name, saved] of snapshot) {
      const meta = makeMeta(saved.keyPath);
      meta.docs = saved.docs;
      meta.indexes = saved.indexes;
      stores.set(name, meta);
    }
  }

  /** The store handle available inside an upgrade transaction. */
  function upgradeStoreApi(meta) {
    return {
      indexNames: { contains: (indexName) => meta.indexes.has(indexName) },
      createIndex(indexName, keyPath, options = {}) {
        meta.indexes.set(indexName, {
          keyPath,
          unique: !!options.unique,
          sparse: !!options.sparse,
        });
        return { name: indexName };
      },
      count() {
        const request = { result: undefined, error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          request.result = meta.docs.size;
          request.onsuccess?.({ target: request });
        });
        return request;
      },
      put(doc) {
        const key = doc?.[meta.keyPath];
        if (key === undefined || key === null) {
          throw new Error(`DataError: key path "${meta.keyPath}" produced no value`);
        }
        meta.docs.set(String(key), clone(doc));
        return { result: key };
      },
    };
  }

  /* ----------------------------------------------------------- transaction */

  function createTransaction(db, names, mode) {
    const tx = {
      _db: db,
      mode,
      names,
      error: null,
      finished: false,
      aborted: false,
      pending: 0,
      oncomplete: null,
      onerror: null,
      onabort: null,
      _writes: new Map(), // storeName -> Map(key -> doc | null)
      objectStore(storeName) {
        if (!names.includes(storeName)) {
          throw new Error(`NotFoundError: ${storeName} is not in this transaction`);
        }
        if (tx.finished) throw new Error('TransactionInactiveError: transaction finished');
        return storeApi(db, tx, storeName);
      },
      abort() {
        if (tx.finished || tx.aborted) return;
        tx.aborted = true;
        tx.error = tx.error ?? new Error('AbortError');
        queueMicrotask(() => finish(tx, 'abort'));
      },
    };
    const entry = { mode, stores: [...names], ops: [] };
    tx._entry = entry;
    transactions.push(entry);
    return tx;
  }

  function finish(tx, outcome) {
    if (tx.finished) return;
    tx.finished = true;
    if (outcome === 'complete') {
      for (const [storeName, writes] of tx._writes) {
        const docs = tx._db._stores.get(storeName).docs;
        for (const [key, doc] of writes) {
          if (doc === null) docs.delete(key);
          else docs.set(key, doc);
        }
      }
      tx.oncomplete?.({ target: tx });
      return;
    }
    tx.onabort?.({ target: tx });
    tx.onerror?.({ target: tx });
  }

  function maybeFinish(tx) {
    if (tx.finished || tx.pending > 0) return;
    queueMicrotask(() => {
      if (tx.finished || tx.pending > 0) return;
      finish(tx, tx.aborted ? 'abort' : 'complete');
    });
  }

  function newRequest(tx) {
    tx.pending += 1;
    return { result: undefined, error: null, onsuccess: null, onerror: null };
  }

  function succeed(tx, request, value) {
    queueMicrotask(() => {
      request.result = value === undefined ? undefined : clone(value);
      try {
        request.onsuccess?.({ target: request });
      } finally {
        tx.pending -= 1;
        maybeFinish(tx);
      }
    });
  }

  function fail(tx, request, error) {
    queueMicrotask(() => {
      request.error = error;
      tx.aborted = true;
      tx.error = error;
      try {
        request.onerror?.({ target: request });
      } finally {
        tx.pending -= 1;
        maybeFinish(tx);
      }
    });
  }

  /* ----------------------------------------------------------- store views */

  function storeApi(db, tx, storeName) {
    const meta = db._stores.get(storeName);
    const entry = tx._entry;
    const staged = () => {
      let writes = tx._writes.get(storeName);
      if (!writes) {
        writes = new Map();
        tx._writes.set(storeName, writes);
      }
      return writes;
    };
    const read = (key) => {
      const writes = tx._writes.get(storeName);
      const id = String(key);
      if (writes && writes.has(id)) return writes.get(id) ?? undefined;
      return meta.docs.get(id);
    };
    /** Base rows overlaid with this transaction's staged writes. */
    const rows = () => {
      const merged = new Map(meta.docs);
      const writes = tx._writes.get(storeName);
      if (writes) {
        for (const [key, doc] of writes) {
          if (doc === null) merged.delete(key);
          else merged.set(key, doc);
        }
      }
      return merged;
    };

    return {
      index(indexName) {
        const spec = meta.indexes.get(indexName);
        if (!spec) throw new Error(`NotFoundError: no index "${indexName}" on ${storeName}`);
        entry.ops.push({ op: 'index', store: storeName, index: indexName });
        return {
          name: indexName,
          get(value) {
            entry.ops.push({ op: 'index.get', store: storeName, index: indexName });
            const request = newRequest(tx);
            let found;
            for (const doc of rows().values()) {
              const key = indexKeyOf(doc, spec.keyPath);
              if (key === undefined) continue;
              if (key === value) {
                found = doc;
                break;
              }
            }
            succeed(tx, request, found);
            return request;
          },
          getAll(value) {
            entry.ops.push({ op: 'index.getAll', store: storeName, index: indexName });
            const request = newRequest(tx);
            const hits = [];
            for (const doc of rows().values()) {
              const key = indexKeyOf(doc, spec.keyPath);
              if (key === undefined) continue;
              if (value === undefined || key === value) hits.push(doc);
            }
            succeed(tx, request, hits);
            return request;
          },
        };
      },
      put(doc) {
        entry.ops.push({ op: 'put', store: storeName });
        const request = newRequest(tx);
        if (failure && failure.remaining <= 0) {
          failure = null;
          fail(tx, request, new Error('fake-indexeddb: injected write failure'));
          return request;
        }
        if (failure) failure.remaining -= 1;
        const key = doc?.[meta.keyPath];
        if (key === undefined || key === null) {
          throw new Error(`DataError: key path "${meta.keyPath}" produced no value`);
        }
        // Unique indexes are enforced inside the transaction, like a browser:
        // two rows claiming one identity is a `ConstraintError`, never a silent
        // second row.
        for (const spec of meta.indexes.values()) {
          if (!spec.unique) continue;
          const value = indexKeyOf(doc, spec.keyPath);
          if (value === undefined) continue;
          for (const [otherKey, other] of rows()) {
            if (String(otherKey) === String(key)) continue;
            if (indexKeyOf(other, spec.keyPath) === value) {
              fail(
                tx,
                request,
                new Error(`ConstraintError: unique index "${spec.name}" already holds ${value}`),
              );
              return request;
            }
          }
        }
        staged().set(String(key), clone(doc));
        succeed(tx, request, key);
        return request;
      },
      get(key) {
        entry.ops.push({ op: 'get', store: storeName });
        const request = newRequest(tx);
        succeed(tx, request, read(key));
        return request;
      },
      getAll() {
        entry.ops.push({ op: 'getAll', store: storeName });
        const request = newRequest(tx);
        const writes = tx._writes.get(storeName);
        const merged = new Map(meta.docs);
        if (writes) {
          for (const [key, doc] of writes) {
            if (doc === null) merged.delete(key);
            else merged.set(key, doc);
          }
        }
        succeed(tx, request, [...merged.values()]);
        return request;
      },
      delete(key) {
        entry.ops.push({ op: 'delete', store: storeName });
        const request = newRequest(tx);
        staged().set(String(key), null);
        succeed(tx, request, undefined);
        return request;
      },
      clear() {
        entry.ops.push({ op: 'clear', store: storeName });
        const request = newRequest(tx);
        const writes = staged();
        for (const key of meta.docs.keys()) writes.set(key, null);
        for (const key of [...writes.keys()]) writes.set(key, null);
        succeed(tx, request, undefined);
        return request;
      },
      count() {
        entry.ops.push({ op: 'count', store: storeName });
        const request = newRequest(tx);
        const writes = tx._writes.get(storeName);
        let total = meta.docs.size;
        if (writes) {
          for (const [key, doc] of writes) {
            const existed = meta.docs.has(key);
            if (doc === null && existed) total -= 1;
            if (doc !== null && !existed) total += 1;
          }
        }
        succeed(tx, request, total);
        return request;
      },
    };
  }

  function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
  }

  /**
   * The index key of one row: a missing field yields `undefined`, which is what
   * makes a `sparse` index skip the row entirely (and therefore never conflict).
   */
  function indexKeyOf(doc, keyPath) {
    if (typeof keyPath === 'string') return doc?.[keyPath];
    if (!Array.isArray(keyPath) || !doc) return undefined;
    const parts = [];
    for (const field of keyPath) {
      const value = doc[field];
      if (value === undefined) return undefined;
      parts.push(value);
    }
    return JSON.stringify(parts);
  }
}
