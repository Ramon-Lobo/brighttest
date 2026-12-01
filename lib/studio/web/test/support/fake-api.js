// A controllable stand-in for src/lib/api.js. Every call is recorded; a method marked held returns a promise the
// test settles later (in any order), any other method resolves at once with its default.
//
//   vi.mock('../src/lib/api.js', async () => ({ api: (await import('./support/fake-api.js')).api }));
//   fake.hold('runDetail');  mount(...);  fake.pending('runDetail')[1].resolve({ ... });

const SYNC = {
  btStreamUrl: (after = 0) => '/api/bt/stream?after=' + after,
  netBodyUrl: (id, side) => `/api/net/body?id=${id}&side=${side}`,
  netHarUrl: () => '/api/net/har',
  traceFrame: (run, step) => `/api/trace/frame?run=${run}&step=${step}`,
  screenshotUrl: () => '/api/screenshot',
}

let calls, queues, held, values

export const fake = {
  reset() {
    calls = {}
    queues = {}
    held = new Set()
    values = {}
  },
  // Calls to `name` return a pending promise from now on.
  hold(...names) {
    for (const n of names) held.add(n)
  },
  // The value (or function of the call's arguments) an unheld method resolves with.
  set(name, valueOrFn) {
    values[name] = valueOrFn
  },
  // Every call so far: [{ args }].
  calls: (name) => calls[name] || [],
  // Held calls in arrival order: [{ args, resolve(value), reject(error) }].
  pending: (name) => queues[name] || [],
}
fake.reset()

export const api = new Proxy(
  {},
  {
    get(_, name) {
      if (typeof name !== 'string') return undefined
      if (SYNC[name]) return SYNC[name]
      return (...args) => {
        ;(calls[name] ||= []).push({ args })
        if (held.has(name)) {
          return new Promise((resolve, reject) => {
            ;(queues[name] ||= []).push({ args, resolve, reject })
          })
        }
        const v = values[name]
        return Promise.resolve(typeof v === 'function' ? v(...args) : v === undefined ? {} : v)
      }
    },
  },
)
