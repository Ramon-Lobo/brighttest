// @vitest-environment happy-dom
// Mounts the Runs page against a fake api: history rows and tally, picking a past run loads its detail,
// scrubbing steps updates the position, an empty history shows the hint. The page's own effects start no timers.
// Limit: happy-dom has no layout, so frame/overlay geometry is not asserted; only the DOM the page renders.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, settle, cleanup } from './support/svelte-mount.js'

const fake = vi.hoisted(() => ({
  runs: vi.fn(),
  runDetail: vi.fn(),
  runStep: vi.fn(),
  traceFrame: (id, n) => `/api/trace/frame?run=${id}&step=${n}`,
}))
vi.mock('../lib/studio/web/src/lib/api.js', () => ({ api: fake }))

const now = Date.now()
const history = [
  { id: 2, flow: 'checkout.yaml', ok: false, stopped: false, passed: 1, total: 3, startedAt: now - 30000 },
  { id: 1, flow: 'login.yaml', ok: true, stopped: false, passed: 2, total: 2, startedAt: now - 3600000 },
]
const details = {
  2: {
    id: 2,
    flow: 'checkout.yaml',
    steps: [
      { index: 0, op: 'launch', status: 'pass', detail: 'ok' },
      { index: 1, op: 'press', status: 'fail', detail: 'no focus' },
      { index: 2, op: 'assert', status: 'pending', detail: '' },
    ],
  },
  1: {
    id: 1,
    flow: 'login.yaml',
    steps: [
      { index: 0, op: 'launch', status: 'pass', detail: 'ok' },
      { index: 1, op: 'type', status: 'pass', detail: 'typed' },
    ],
  },
}

let Runs
beforeEach(async () => {
  fake.runs.mockReset().mockResolvedValue(history)
  fake.runDetail.mockReset().mockImplementation(async (id) => details[id])
  fake.runStep.mockReset().mockResolvedValue(null)
  ;({ default: Runs } = await import('../lib/studio/web/src/lib/pages/Runs.svelte'))
})
afterEach(async () => {
  await cleanup()
  document.body.innerHTML = ''
})

const q = (t, id) => t.querySelector(`[data-testid="${id}"]`)
const qa = (t, id) => [...t.querySelectorAll(`[data-testid="${id}"]`)]

describe('Runs page (mounted)', () => {
  it('lists past runs and opens the newest one with its tally', async () => {
    const { target } = render(Runs)
    await settle()
    expect(fake.runs).toHaveBeenCalled()
    expect(fake.runDetail).toHaveBeenCalledWith(2)
    const items = qa(target, 'run-history-item')
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('checkout.yaml')
    expect(items[0].textContent).toContain('1/3')
    expect(items[1].textContent).toContain('login.yaml')
    expect(target.querySelector('.tally').textContent).toContain('1 passed')
    expect(target.querySelector('.tally').textContent).toContain('1 failed')
    expect(qa(target, 'trace-step')).toHaveLength(3)
    expect(q(target, 'trace-position').textContent).toBe('2/3') // lands on the last finished step
  })

  it('picking another run loads its detail and swaps the steps', async () => {
    const { target } = render(Runs)
    await settle()
    qa(target, 'run-history-item')[1].click()
    await settle()
    expect(fake.runDetail).toHaveBeenCalledWith(1)
    expect(qa(target, 'trace-step')).toHaveLength(2)
    expect(target.querySelector('code.file').textContent).toBe('login.yaml')
    expect(qa(target, 'run-history-item')[1].classList.contains('sel')).toBe(true)
  })

  it('stepping back and forward moves the position', async () => {
    const { target } = render(Runs)
    await settle()
    q(target, 'trace-prev').click()
    await settle()
    expect(q(target, 'trace-position').textContent).toBe('1/3')
    expect(q(target, 'trace-prev').disabled).toBe(true)
    q(target, 'trace-next').click()
    await settle()
    expect(q(target, 'trace-position').textContent).toBe('2/3')
  })

  it('shows the hint when there are no runs', async () => {
    fake.runs.mockResolvedValue([])
    const { target } = render(Runs)
    await settle()
    expect(target.textContent).toContain('No runs yet')
    expect(q(target, 'run-history')).toBeNull()
    expect(fake.runDetail).not.toHaveBeenCalled()
  })

  it('unmounts cleanly and removes its DOM', async () => {
    const { target } = render(Runs)
    await settle()
    await cleanup()
    expect(target.isConnected).toBe(false)
  })
})
