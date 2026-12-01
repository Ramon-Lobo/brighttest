// Past-run loading for the Runs page: one summary fetch per opened run, then one step on demand,
// kept in a small bounded cache (oldest entry dropped first) so scrubbing back and forth stays cheap.
export const STEP_CACHE_CAP = 8;

// Steps as listed on the page: everything except the large nodes and appState, which come per step.
export const summarize = (st) => { const { nodes, appState, ...rest } = st || {}; return rest; }; // eslint-disable-line no-unused-vars

// Insertion-ordered map with a cap. A repeated set refreshes the entry; get() does not reorder (oldest loaded goes first).
export function createStepCache(cap = STEP_CACHE_CAP) {
  const m = new Map();
  return {
    get: (k) => m.get(k),
    has: (k) => m.has(k),
    set(k, v) {
      m.delete(k); m.set(k, v);
      while (m.size > cap) m.delete(m.keys().next().value);
    },
    clear: () => m.clear(),
    get size() { return m.size; },
    keys: () => [...m.keys()],
  };
}

// api: { runDetail(id), runStep(id, n) }. A step that fails to load resolves to null and is not cached.
export function createRunTrace(api, cap = STEP_CACHE_CAP) {
  const cache = createStepCache(cap);
  let runId = null;
  return {
    cache,
    async open(id) {
      runId = id; cache.clear();
      const run = await api.runDetail(id);
      if (!run || !Array.isArray(run.steps)) return null;
      return { ...run, steps: run.steps.map(summarize) };
    },
    async step(n) {
      if (cache.has(n)) return cache.get(n);
      const id = runId;
      const st = await api.runStep(id, n).catch(() => null);
      if (!st || st.error) return null;
      if (id === runId) cache.set(n, st);
      return st;
    },
  };
}
