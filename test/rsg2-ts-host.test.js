import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(import.meta.dirname, '..')
const engineMain = require.resolve('@ramonlobo/brs-node')
const LAUNCH = path.join(ROOT, 'test/support/rsg2-engine-launch.js')
const EXT = path.join(ROOT, 'test/support/rsg2-ts-host-ext.js')
const APP = path.join(ROOT, 'test/fixtures/rsg2-ts-host-app')
const BUNDLE = path.join(ROOT, 'test/fixtures/rsg2-ts-bundle/index.js')

let scratch
beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rsg2-ts-host-'))
})
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }))

// Runs the fixture app on the engine with the TypeScript host extension and the given bundle file.
function run(bundle, extraEnv = {}) {
  const env = { ...process.env, BT_RSG2_ENGINE: engineMain, BT_RSG2_BUNDLE: bundle, ...extraEnv }
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [LAUNCH, engineMain, APP, EXT],
      { env, timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && error.killed) return reject(new Error(`engine run timed out\n${stdout}\n${stderr}`))
        resolve({ stdout, stderr })
      },
    )
  })
}
const bundleFile = (name, code) => {
  const file = path.join(scratch, name)
  fs.writeFileSync(file, code)
  return file
}

describe('TypeScript host on the headless engine', () => {
  test('BrightScript writes anchor inputs and the bundle answers through outputs, tree edits and node events', async () => {
    const { stdout, stderr } = await run(BUNDLE)
    expect(stderr).toBe('')
    expect(stdout).toContain('[ts] anchor created')
    // XML attribute step=3 reaches the bundle on adoption; the bundle sets total, the Label child text, and answers the
    // Label's text change with `echo` (a node field-change event, bundle -> engine -> bundle -> engine).
    expect(stdout).toMatch(/STEP1 total=\s*3 label=total 3 echo=label:total 3/)
    expect(stdout).toMatch(/STEP2 total=\s*7 label=total 7 sendData=\{"step":4,"total":7\}/)
    expect(stdout).toMatch(/STEP3 total=\s*0 label=total 0 echo=label:total 0/)
    expect(stdout).toContain('DONE')
  }, 120000)

  test('an unsupported roku member ends the host with BT-RSG2-UNSUPPORTED and a message; the app does not hang', async () => {
    const file = bundleFile('unsupported.js', '"use strict";(()=>{roku.crypto.randomBytes(4)})()')
    const { stdout, stderr } = await run(file)
    expect(stderr).toMatch(/\[brighttest\] ts-host error \(BT-RSG2-UNSUPPORTED\) in onInit: .*roku\.crypto/)
    expect(stdout).not.toContain('STEP1 total=3')
  }, 120000)

  test('a bundle that loops inside an input handler is cut off by the round-trip timeout', async () => {
    const code = fs
      .readFileSync(BUNDLE, 'utf8')
      .replace(
        'updateAnchorNodePropInt(ref, field, value) {',
        'updateAnchorNodePropInt(ref, field, value) {\n      for (;;) {}',
      )
    const file = bundleFile('loop.js', code)
    const { stderr } = await run(file, { BT_RSG2_TIMEOUT_MS: '1500' })
    expect(stderr).toMatch(/ts-host error \(BT-RSG2-TS-TIMEOUT\).*did not finish reacting to the host within 1500 ms/)
  }, 120000)

  test('writing an output field the component did not declare is an error', async () => {
    const code = fs.readFileSync(BUNDLE, 'utf8').replace("name('echo'), 'label:'", "name('undeclared'), 'label:'")
    const { stderr } = await run(bundleFile('undeclared.js', code))
    expect(stderr).toMatch(/ts-host error \(BT-RSG2-UNDECLARED-FIELD\).*"undeclared" on CounterPanel/)
  }, 120000)

  test('a bundle that never calls initApiObject is reported, not waited for', async () => {
    const file = bundleFile('silent.js', '"use strict";(()=>{})()')
    const { stderr } = await run(file)
    expect(stderr).toMatch(/ts-host error \(BT-RSG2-NOT-READY\).*initApiObject/)
  }, 120000)
})
