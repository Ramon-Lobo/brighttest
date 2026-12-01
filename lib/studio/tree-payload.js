'use strict';
// Memoised /api/tree payload. The payload for one tree object is built and serialised once; later requests for
// the same object reuse it. A SHA-1 of the serialised payload is its revision: a client that sends the revision it
// already holds gets a small "unchanged" answer and nothing is serialised. Keyed by the tree object in a WeakMap,
// so a new tree builds fresh and old ones are released.
const crypto = require('node:crypto');

function createTreePayloadCache() {
  const memo = new WeakMap(); // tree object -> { key, promise }
  // build(tree) -> payload object. `key` is any extra input the payload depends on (the screen size); a change
  // in it rebuilds even for the same tree object.
  function get(tree, key, build) {
    const hit = memo.get(tree);
    if (hit && hit.key === key) return hit.promise;
    const promise = Promise.resolve(build(tree)).then((payload) => {
      const json = JSON.stringify(payload);
      const rev = crypto.createHash('sha1').update(json).digest('base64url').slice(0, 16);
      // The revision rides inside the body; splicing it in keeps one serialisation per tree object.
      return { payload, rev, body: `{"rev":"${rev}"${json.length > 2 ? ',' : ''}${json.slice(1)}` };
    });
    memo.set(tree, { key, promise });
    promise.catch(() => { if (memo.get(tree)?.promise === promise) memo.delete(tree); });
    return promise;
  }
  return { get };
}

module.exports = { createTreePayloadCache };
