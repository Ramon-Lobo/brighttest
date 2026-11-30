import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
const { check, leastCovered, render } = createRequire(import.meta.url)('../scripts/coverage-floor.js')

const stat = (pct, total = 10) => ({ lines: { pct, total }, branches: { pct }, functions: { pct } })
const summary = (totalPct) => {
  const s = { total: stat(totalPct) }
  for (let i = 0; i < 12; i++) s[`${process.cwd()}/lib/f${i}.js`] = stat(i * 5)
  return s
}

describe('coverage floor', () => {
  it('passes when total line coverage meets the floor', () => {
    expect(check(summary(60), 60).ok).toBe(true)
    expect(check(summary(71.2), 60).ok).toBe(true)
  })
  it('fails when total line coverage is below the floor', () => {
    expect(check(summary(59.9), 60).ok).toBe(false)
  })
  it('lists the ten least-covered files, lowest first, with repo-relative paths', () => {
    const w = leastCovered(summary(60))
    expect(w).toHaveLength(10)
    expect(w[0]).toMatchObject({ file: 'lib/f0.js', pct: 0 })
    expect(w[9].pct).toBe(45)
  })
  it('renders a verdict and table', () => {
    expect(render(check(summary(50), 60))).toContain('BELOW FLOOR')
    expect(render(check(summary(60), 60))).toContain('| lib/f0.js | 0% | 10 |')
  })
})
