import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'module'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
const require = createRequire(import.meta.url)
const { spawn } = require('child_process')
const here = path.dirname(fileURLToPath(import.meta.url))
const claimPath = path.resolve(here, '../lib/staging-claim.js')
const { claimStaging, _held } = require('../lib/staging-claim.js')

const tmps = []
const mk = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-claim-'))
  tmps.push(d)
  return d
}
afterEach(() => {
  _held.clear()
  while (tmps.length) fs.rmSync(tmps.pop(), { recursive: true, force: true })
})

describe('claimStaging', () => {
  it('gives the first process the usual folder and repeats it for the same process', () => {
    const root = mk()
    const dir = claimStaging(root, 'headless-scene')
    expect(dir).toBe(path.join(root, 'headless-scene'))
    expect(claimStaging(root, 'headless-scene')).toBe(dir)
    expect(fs.readFileSync(path.join(root, 'headless-scene.claim'), 'utf8')).toBe(String(process.pid))
  })

  it('gives a second live process its own folder, and a different lane its own claim', () => {
    const root = mk()
    fs.writeFileSync(path.join(root, 'headless-scene.claim'), String(process.ppid)) // a live other process
    const dir = claimStaging(root, 'headless-scene')
    expect(dir).toBe(path.join(root, `headless-scene.${process.pid}`))
    expect(claimStaging(root, 'headless-coverage')).toBe(path.join(root, 'headless-coverage'))
  })

  it('takes over a claim whose process is gone and sweeps its leftover folder', () => {
    const root = mk()
    fs.writeFileSync(path.join(root, 'headless-scene.claim'), '999999')
    fs.mkdirSync(path.join(root, 'headless-scene.999999'))
    fs.mkdirSync(path.join(root, `headless-scene.${process.ppid}`)) // a live process's folder stays
    const dir = claimStaging(root, 'headless-scene', { isAlive: (pid) => pid !== 999999 })
    expect(dir).toBe(path.join(root, 'headless-scene'))
    expect(fs.existsSync(path.join(root, 'headless-scene.999999'))).toBe(false)
    expect(fs.existsSync(path.join(root, `headless-scene.${process.ppid}`))).toBe(true)
  })

  it('releases the claim and the per-process folder when the process exits', async () => {
    const root = mk()
    fs.writeFileSync(path.join(root, 'headless-scene.claim'), String(process.ppid))
    const src = `const c=require(${JSON.stringify(claimPath)}); const d=c.claimStaging(${JSON.stringify(root)},'headless-scene'); require('fs').mkdirSync(d,{recursive:true}); require('fs').writeFileSync(d+'/x','1'); console.log(d)`
    const out = await new Promise((resolve) => {
      let s = ''
      const p = spawn(process.execPath, ['-e', src], { stdio: ['ignore', 'pipe', 'inherit'] })
      p.stdout.on('data', (d) => (s += d))
      p.on('exit', () => resolve(s.trim()))
    })
    expect(path.basename(out)).toMatch(/^headless-scene\.\d+$/)
    expect(fs.existsSync(out)).toBe(false)
    expect(fs.readFileSync(path.join(root, 'headless-scene.claim'), 'utf8')).toBe(String(process.ppid)) // not ours: untouched
  })
})

describe('parallel builds of one project', () => {
  it('four runs started together all build their package (they used to empty each other)', async () => {
    const proj = mk()
    fs.mkdirSync(path.join(proj, 'source'))
    fs.writeFileSync(path.join(proj, 'manifest'), 'title=t\nmajor_version=1\nminor_version=0\nbuild_version=1\n')
    fs.writeFileSync(path.join(proj, 'source', 'main.brs'), 'sub main()\nend sub\n')
    fs.writeFileSync(
      path.join(proj, 'source', 'a.spec.bs'),
      'namespace tests\n@suite("a")\nclass ASpec extends rooibos.BaseTestSuite\n@describe("g")\n@it("x")\nfunction _()\nm.assertTrue(true)\nend function\nend class\nend namespace\n',
    )
    const child = `
      const { writeBsConfig, loadConfig } = require(${JSON.stringify(path.resolve(here, '../lib/config.js'))});
      const { runBsc } = require(${JSON.stringify(path.resolve(here, '../lib/bsc-build.js'))});
      const { resolveBin } = require(${JSON.stringify(path.resolve(here, '../lib/tools.js'))});
      const cfg = loadConfig(${JSON.stringify(proj)}, null);
      // Barrier: say we are ready, then wait for the go file (no clock to miss when the machine is loaded).
      require('fs').writeFileSync(process.env.READY + '.' + process.pid, '');
      while (!require('fs').existsSync(process.env.GO)) {}
      const { bsconfigPath, pkgPath } = writeBsConfig(cfg, 'headless-scene', {});
      const r = runBsc(resolveBin('brighterscript', 'bsc'), bsconfigPath);
      console.log(JSON.stringify({ ok: r.ok && require('fs').existsSync(pkgPath), pkgPath, err: (r.stdout + r.stderr).slice(-600) }));
    `
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-barrier-'))
    const go = path.join(barrier, 'go')
    const ready = path.join(barrier, 'ready')
    const runs = [1, 2, 3, 4].map(
      () =>
        new Promise((resolve) => {
          let s = ''
          const p = spawn(process.execPath, ['-e', child], {
            cwd: proj,
            stdio: ['ignore', 'pipe', 'inherit'],
            env: { ...process.env, GO: go, READY: ready },
          })
          p.stdout.on('data', (d) => (s += d))
          p.on('exit', () => resolve(JSON.parse(s.trim().split('\n').pop() || '{}')))
        }),
    )
    const deadline = Date.now() + 60000
    while (fs.readdirSync(barrier).length < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    fs.writeFileSync(go, '')
    const results = await Promise.all(runs)
    fs.rmSync(barrier, { recursive: true, force: true })
    for (const r of results) expect(r.ok, r.err).toBe(true)
    expect(new Set(results.map((r) => r.pkgPath)).size).toBeGreaterThanOrEqual(3)
  }, 120000)
})
