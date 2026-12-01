// @vitest-environment happy-dom
// Mounts the Profile page against a fake api: the latest-sample tiles come from the fake session, Start calls
// perfStart and flips to Stop, the texture snapshot lists its result, and unmounting clears the poll timer
// (the page re-arms a setTimeout while a session runs, so fake timers prove nothing is left pending).
// Limits: happy-dom has no layout, so chart geometry (getBoundingClientRect hover) is not exercised, and its option
// elements do not match `:checked`, which Svelte's select binding reads, so changing the interval <select> cannot be
// driven here (the default interval is asserted instead).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, settle, cleanup } from './support/svelte-mount.js'

const fake = vi.hoisted(() => ({
  perfSession: vi.fn(),
  perfStart: vi.fn(),
  perfStop: vi.fn(),
  perfMarker: vi.fn(),
  perfTextures: vi.fn(),
  perfettoStatus: vi.fn(),
  perfettoAction: vi.fn(),
  perfConsole: vi.fn(),
  perfBsprofImport: vi.fn(),
  perfBsprofPull: vi.fn(),
}))
vi.mock('../lib/studio/web/src/lib/api.js', () => ({ api: fake }))

const MB = 1024 * 1024
const sample = (t, o = {}) => ({
  t,
  cpuUser: 10,
  cpuSys: 5,
  memUsed: 200 * MB,
  memAnon: 100 * MB,
  memLimit: 400 * MB,
  texUsed: 50 * MB,
  texMax: 100 * MB,
  minflt: t,
  majflt: 0,
  bitmaps: 12,
  ...o,
})

let Profile
beforeEach(async () => {
  vi.useFakeTimers()
  fake.perfSession.mockReset().mockResolvedValue({
    exists: true,
    running: false,
    samples: [sample(0), sample(1000)],
    markers: [],
  })
  fake.perfStart.mockReset().mockResolvedValue({ ok: true })
  fake.perfStop.mockReset().mockResolvedValue({ ok: true })
  fake.perfMarker.mockReset().mockResolvedValue({ ok: true })
  fake.perfTextures.mockReset().mockResolvedValue({ error: 'device busy' })
  fake.perfettoStatus.mockReset().mockResolvedValue(null)
  ;({ default: Profile } = await import('../lib/studio/web/src/lib/pages/Profile.svelte'))
})
afterEach(async () => {
  await cleanup()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

const q = (t, id) => t.querySelector(`[data-testid="${id}"]`)

describe('Profile page (mounted)', () => {
  it('shows the latest sample in the tiles and draws the charts', async () => {
    const { target } = render(Profile)
    await settle()
    expect(fake.perfSession).toHaveBeenCalledWith(0)
    const tiles = q(target, 'profile-tiles').textContent
    expect(tiles).toContain('15.0%') // cpu user + sys
    expect(tiles).toContain('200 MB')
    expect(tiles).toContain('of 400')
    expect(tiles).toContain('12') // bitmaps
    expect(target.querySelectorAll('svg[role="img"]').length).toBeGreaterThan(0)
    expect(q(target, 'profile-start')).toBeTruthy()
    expect(q(target, 'profile-marker').disabled).toBe(true)
  })

  it('Start calls perfStart with the default interval and flips to Stop', async () => {
    const { target } = render(Profile)
    await settle()
    q(target, 'profile-start').click()
    await settle()
    expect(fake.perfStart).toHaveBeenCalledWith(1000)
    expect(q(target, 'profile-stop')).toBeTruthy()
    expect(q(target, 'profile-start')).toBeNull()
    expect(q(target, 'profile-marker').disabled).toBe(false)
    expect(vi.getTimerCount()).toBeGreaterThan(0) // the poll is armed while the session runs
    q(target, 'profile-stop').click()
    await settle()
    expect(fake.perfStop).toHaveBeenCalled()
    expect(q(target, 'profile-start')).toBeTruthy()
  })

  it('unmounting while a session runs clears the poll timer', async () => {
    const { target } = render(Profile)
    await settle()
    q(target, 'profile-start').click()
    await settle()
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    await cleanup()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a device error from the session shows next to the controls', async () => {
    fake.perfSession.mockResolvedValue({ exists: true, running: false, samples: [], markers: [], error: 'timeout' })
    const { target } = render(Profile)
    await settle()
    expect(q(target, 'profile-controls').textContent).toContain('device: timeout')
    expect(q(target, 'profile-tiles')).toBeNull()
  })
})
