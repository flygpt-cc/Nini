/**
 * Slice-0 test bridge.
 *
 * The port is now two shapes: `StoragePort` (only `open/close/wipeScope/quota/for`)
 * and `HostStorage` (`base.for(host)` — every data method, no host argument).
 * Existing tests want both on one object, so this builds a facade with **explicit
 * forwards**: no `Object.create(view)` / prototype delegation, because the two
 * implementations keep their data operations in `#private` methods and a
 * prototype-delegated object would throw on them.
 *
 * This is test scaffolding only — production code always goes through a view.
 */
export function hostFacade(base, host) {
  const view = base.for(host);
  return {
    host: view.host,
    get: (store, key) => view.get(store, key),
    getMany: (store, keys) => view.getMany(store, keys),
    scan: (store, query) => view.scan(store, query),
    put: (store, docs) => view.put(store, docs),
    remove: (store, keys) => view.remove(store, keys),
    commitEvents: (mutations, upToSeq) => view.commitEvents(mutations, upToSeq),
    getCursor: () => view.getCursor(),
    setCursor: (patch) => view.setCursor(patch),
    loadSession: (sessionId) => view.loadSession(sessionId),
    count: (store, query) => view.count(store, query),
    // Base-level lifecycle, forwarded to the owner (not the view).
    quota: () => base.quota(),
    wipeScope: () => base.wipeScope(),
    close: () => base.close(),
  };
}
