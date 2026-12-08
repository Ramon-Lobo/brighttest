import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { locator, decodeFirstSegments } = require('../lib/source-locate.js')

// A source map with one source and generated lines 1..4: line 1 -> source line 1, line 2 has no segment,
// line 3 -> source line 11, line 4 -> source line 12 (segments are [genCol, srcIdx, srcLine, srcCol] deltas, base64 VLQ).
//   AAAA          gen col 0, src 0, line +0, col 0   -> line 1
//   (empty)       no segment
//   AAUA          line +10 -> 11
//   AACA          line +1  -> 12
const MAPPINGS = 'AAAA;;AAUA;AACA'

describe('decodeFirstSegments', () => {
  it('gives the first source segment of each generated line, and nothing for an unmapped line', () => {
    expect(decodeFirstSegments(MAPPINGS)).toEqual([[0, 1], undefined, [0, 11], [0, 12]])
  })

  it('reads several segments per line and a second source', () => {
    // line 1: two segments (the first wins); line 2 moves to source 1, line 4 of it
    expect(decodeFirstSegments('AAAA,CACA;ACEA')).toEqual([
      [0, 1],
      [1, 4],
    ])
  })

  it('survives an empty or missing mapping', () => {
    expect(decodeFirstSegments('')).toEqual([undefined])
    expect(decodeFirstSegments(undefined)).toEqual([undefined])
  })
})

describe('locator', () => {
  let root, build
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-locate-'))
    build = path.join(root, '.brighttest', 'headless-scene', 'build')
    fs.mkdirSync(path.join(build, 'source', 'tests'), { recursive: true })
    fs.writeFileSync(
      path.join(build, 'source', 'tests', 'A.spec.brs.map'),
      JSON.stringify({ version: 3, sources: [path.join(root, 'source', 'tests', 'A.spec.bs')], mappings: MAPPINGS }),
    )
    fs.writeFileSync(
      path.join(build, 'source', 'outside.brs.map'),
      JSON.stringify({ version: 3, sources: [path.join(os.tmpdir(), 'elsewhere', 'o.bs')], mappings: 'AAAA' }),
    )
    fs.writeFileSync(path.join(build, 'source', 'broken.brs.map'), '{not json')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('maps a staged line to the project file (relative, POSIX) and original line', () => {
    const locate = locator(build, root)
    expect(locate('pkg:/source/tests/A.spec.brs', 3)).toEqual({ file: 'source/tests/A.spec.bs', line: 11 })
    expect(locate('pkg:/source/tests/A.spec.brs', 4)).toEqual({ file: 'source/tests/A.spec.bs', line: 12 })
  })

  it('answers the staged location unchanged when it cannot map it', () => {
    const locate = locator(build, root)
    const same = (f, l) => expect(locate(f, l)).toEqual({ file: f, line: l })
    same('pkg:/source/tests/A.spec.brs', 2) // line with no segment (generated glue)
    same('pkg:/source/tests/A.spec.brs', 99) // past the map
    same('pkg:/source/tests/Missing.brs', 1) // no map file
    same('pkg:/source/broken.brs', 1) // unreadable map
    same('pkg:/source/outside.brs', 1) // source outside the project
    same('source/tests/A.spec.brs', 3) // not a pkg:/ path
    same('pkg:/source/tests/A.spec.brs', 0)
  })

  it('answers unchanged without a build dir or root', () => {
    expect(locator('', root)('pkg:/source/tests/A.spec.brs', 3)).toEqual({
      file: 'pkg:/source/tests/A.spec.brs',
      line: 3,
    })
    expect(locator(build, '')('pkg:/source/tests/A.spec.brs', 3)).toEqual({
      file: 'pkg:/source/tests/A.spec.brs',
      line: 3,
    })
  })
})
