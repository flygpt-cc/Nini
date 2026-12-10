/**
 * A small IndexedDB double for the `storage-indexeddb` tests.
 *
 * It implements only the surface `IndexedDbStorage` uses: `open` +
 * `onupgradeneeded`, `createObjectStore` / `createIndex`, `transaction`,
 * `objectStore().put/get/getAll/delete/clear`, and `oncomplete` / `onerror` /
 * `onabort`. It is faithful on the two properties the storage contract leans
 * on:
 *
 *   1. a transaction is a unit — writes are staged and only applied on
 *      `complete`; `abort()` (or a failed request) discards them, and a new
 *      transaction started afterwards sees the pre-crash state;
 *   2. `onsuccess` handlers run in a microtask *before* the transaction is
 *      allowed to complete, so a write queued from a read handler stays inside
 *      the same transaction (the read-then-write cursor pattern).
 *
 * It is not a general IndexedDB implementation: no cursors, no key ranges, no
 * indexes, no multi-process locking.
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
      const isNew = !record;
      if (!record) {
        // The data outlives a connection: closing a db and reopening it must
        // read the same rows, exactly like a browser restart.
        record = { version: 1, stores: new Map() };
        databases.set(name, record);
      }
      const db = createDatabase(name, record);
      db.version = Math.max(db.version, version);
      request.result = db;
      request.transaction = { objectStore: (storeName) => record.stores.get(storeName)._api() };
      if (isNew && request.onupgradeneeded) request.onupgradeneeded({ target: request });
      request.onsuccess?.({ target: request });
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
        const meta = {
          keyPath: options.keyPath,
          docs: new Map(),
          indexes: new Map(),
        };
        meta._api = () => upgradeStoreApi(meta);
        record.stores.set(storeName, meta);
        return upgradeStoreApi(meta);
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

  function upgradeStoreApi(meta) {
    return {
      indexNames: { contains: (indexName) => meta.indexes.has(indexName) },
      createIndex(indexName, keyPath) {
        meta.indexes.set(indexName, { keyPath });
        return { name: indexName };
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
    transactions.push({ mode, stores: [...names] });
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

    return {
      put(doc) {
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
        staged().set(String(key), clone(doc));
        succeed(tx, request, key);
        return request;
      },
      get(key) {
        const request = newRequest(tx);
        succeed(tx, request, read(key));
        return request;
      },
      getAll() {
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
        const request = newRequest(tx);
        staged().set(String(key), null);
        succeed(tx, request, undefined);
        return request;
      },
      clear() {
        const request = newRequest(tx);
        const writes = staged();
        for (const key of meta.docs.keys()) writes.set(key, null);
        for (const key of [...writes.keys()]) writes.set(key, null);
        succeed(tx, request, undefined);
        return request;
      },
      count() {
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
}
