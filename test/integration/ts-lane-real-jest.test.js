import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { makeEmptyDir, runCli, readFile, cleanupTemp } from './helpers.js'

afterAll(cleanupTemp)

// Opt-in (BT_TS_JEST=1, needs the network): installs plain Jest in a temp project and runs `brighttest ts` on it.
// It uses no Roku SDK package. Not part of the default run.
describe.skipIf(!process.env.BT_TS_JEST)('brighttest ts with real Jest', () => {
  it('reports one passing and one failing test, and writes TypeScript coverage', () => {
    const root = makeEmptyDir()
    const app = path.join(root, 'app')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.mkdirSync(app)
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        private: true,
        devDependencies: {
          jest: '^30',
          'babel-jest': '^30',
          '@babel/core': '^7',
          '@babel/preset-env': '^7',
          '@babel/preset-typescript': '^7',
        },
      }),
    )
    fs.writeFileSync(
      path.join(root, 'babel.config.js'),
      "module.exports={presets:[['@babel/preset-env',{targets:{node:'current'}}],'@babel/preset-typescript']}\n",
    )
    fs.writeFileSync(
      path.join(root, 'jest.config.js'),
      "module.exports={testEnvironment:'node',collectCoverageFrom:['src/**/*.ts'],coverageReporters:['lcov']}\n",
    )
    fs.writeFileSync(
      path.join(root, 'src', 'math.ts'),
      'export const add = (a: number, b: number): number => a + b\nexport const sub = (a: number, b: number): number => a - b\n',
    )
    fs.writeFileSync(
      path.join(root, 'src', 'math.test.ts'),
      "import { add } from './math'\ntest('adds', () => expect(add(1, 2)).toBe(3))\ntest('fails on purpose', () => expect(add(1, 1)).toBe(3))\n",
    )
    const install = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 240000,
    })
    expect(install.status, install.stderr).toBe(0)
    const r = runCli(app, ['ts', '--coverage', '--junit', 'j.xml'])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('TypeScript: 1 passed, 1 failed')
    expect(r.stdout).toContain('Coverage: TypeScript')
    expect(readFile(app, 'coverage/ts/lcov.info')).toMatch(/SF:src\/math\.ts/)
    expect(readFile(app, 'j.xml')).toContain('tests="2" failures="1"')
  }, 300000)
})
