import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { spawnTracked } = require('../lib/proc.js');

const node = process.execPath;
// "é" is two bytes (c3 a9); the child writes the first byte, flushes, then the second.
const SPLIT = 'process.stdout.write(Buffer.from([0x68,0xe2,0x82])); setTimeout(()=>process.stdout.write(Buffer.from([0xac,0x21,0x0a])),50)';
const WHOLE = 'process.stdout.write(Buffer.from([0x68,0xe2,0x82,0xac,0x21,0x0a]))';

describe('chunked output decoding', () => {
  it('delivers a multi-byte character split across chunks to onData without replacement characters', async () => {
    const seen = [];
    const split = await spawnTracked(node, ['-e', SPLIT], { onData: (s) => seen.push(s) }).done;
    const joined = seen.join('');
    expect(joined).toBe('h€!\n');
    expect(joined).not.toContain('�');
    expect(split.stdout).toBe('h€!\n');
    const whole = [];
    await spawnTracked(node, ['-e', WHOLE], { onData: (s) => whole.push(s) }).done;
    expect(whole.join('')).toBe(joined);
  });
});
