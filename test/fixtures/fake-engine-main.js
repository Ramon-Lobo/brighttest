'use strict';
// Minimal stand-in for the brs-node engine API that engine-run.js drives: prints a large body, then leaves a
// live handle behind so the process only ends through the explicit exit.
let cb;
module.exports = {
  DataBufferIndex: 1,
  DataBufferSize: 1,
  DefaultDeviceInfo: { connectionInfo: {} },
  registerCallback(fn) { cb = fn; },
  async createPayloadFromFiles() { return { manifest: null }; },
  async executeFile() {
    const line = 'x'.repeat(1023) + '\n';
    for (let i = 0; i < 600; i++) cb('print,' + line);
    setInterval(() => {}, 1000); // keeps the loop alive
  },
};
