import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fake } from './support/fake-api.js';
import { mountInto, unmountAll, q, click, settle } from './support/mount.js';
import Profile from '../src/lib/pages/Profile.svelte';

vi.mock('../src/lib/api.js', async () => ({ api: (await import('./support/fake-api.js')).api }));

beforeEach(() => {
  fake.reset();
  fake.set('perfettoStatus', null);
});
afterEach(unmountAll);

const sample = (t) => ({ t, cpuUser: 1, cpuSys: 1, memUsed: 1048576, memAnon: 1048576, memLimit: null, texUsed: null, texMax: null, minflt: 0, majflt: 0 });
const session = (samples, extra = {}) => ({ exists: true, running: true, samples, markers: [], ...extra });
// The "samples" tile of the latest-sample strip.
const samplesShown = (target) => [...target.querySelectorAll('.tile')].find((t) => t.querySelector('.k')?.textContent === 'samples')?.querySelector('b').textContent;

describe('Profile', () => {
  it('shows the controls and no session until one exists', async () => {
    fake.set('perfSession', { exists: false });
    const { target } = await mountInto(Profile);
    expect(q(target, 'profile-start')).toBeTruthy();
    expect(q(target, 'profile-tiles')).toBeFalsy();
  });

  it('asks for new samples once per refresh, not again for every sample it receives', async () => {
    fake.set('perfSession', session([sample(0), sample(1000)]));
    await mountInto(Profile);
    await settle();
    expect(fake.calls('perfSession')).toHaveLength(1);
  });

  it('does not duplicate samples when two refreshes overlap', async () => {
    fake.hold('perfSession');
    const { target } = await mountInto(Profile);
    fake.pending('perfSession')[0].resolve(session([]));  // running, nothing sampled yet
    await settle();

    await click(q(target, 'profile-marker'));             // each marker triggers a refresh
    await click(q(target, 'profile-marker'));
    const [, a, b] = fake.pending('perfSession');
    expect(a.args[0]).toBe(0);
    expect(b.args[0]).toBe(0);

    a.resolve(session([sample(0)]));
    b.resolve(session([sample(0)]));                      // the same sample, answered twice
    await settle();

    expect(samplesShown(target)).toBe('1');
  });
});
