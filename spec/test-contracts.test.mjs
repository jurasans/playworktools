/**
 * Pins what spec-web reads from test runs (S-354): state file names, suite keys, screenshot tree and titles,
 * catalog screen ids and manual images. A refactor of the suites that breaks spec-web fails here, not in the UI.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, dirname, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  STATE_FILES, SUITE_KEYS, SCREENSHOTS_DIRNAME, OVERFLOW_FILE, ORIENTATIONS, screenshotTitle, SCREENSHOT_TITLE_RE,
  screenshotNameRe, parseScreenshotFileName, parseDevicesSrc, flattenPlaywrightJson, relFromTestName, testLayer,
} from '../spec-web/test-artifacts.mjs'
import { parseUnit, parseE2e, summarizeMutationReport, summarizeCoverage } from './test-run-parse.mjs'
import * as e2eContract from '../../e2e/screenshot-contract.ts'
import { DEVICES } from '../../e2e/devices.ts'
import { SCREENS, ALL_SCREENS, MANUAL_SHOTS, captureName, screensFor } from '../../e2e/screens/registry.ts'
import { DRIVERS, FLOWS } from '../../e2e/screens/drivers.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => readFileSync(resolve(ROOT, p), 'utf8')

// Both suites walk the screen registry (S-358), so the capture names come from it rather than from the spec source.
const deviceShots = () => SCREENS.map(captureName)
const manualShots = () => MANUAL_SHOTS.map(([name]) => name)

describe('state files and suites', () => {
  it('keeps the state file names spec-web reads', () => {
    expect(STATE_FILES).toEqual({
      status: 'test-status.json', run: 'test-run.json', unitJson: 'unit-results.json',
      e2eJson: 'e2e-results.json', screenshotsJson: 'screenshots-results.json', mutationJson: 'mutation-results.json',
      coverageJson: 'coverage-results.json',
    })
  })

  it('every worker and the full-suite runner use a suite key the recorder accepts', () => {
    const jobs = [...read('tools/spec/workers/jobs.mjs').matchAll(/record-test-run\.mjs', '([a-z0-9]+)'/g)].map((m) => m[1])
    expect(jobs.sort()).toEqual([...SUITE_KEYS].sort())
    const full = [...read('tools/spec/run-full-suite.mjs').matchAll(/key: '([a-z0-9]+)'/g)].map((m) => m[1])
    for (const k of full) expect(SUITE_KEYS).toContain(k)
    const rec = read('tools/spec/record-test-run.mjs')
    for (const k of SUITE_KEYS) expect(rec).toMatch(new RegExp(`\\b${k}: *\\{`))
  })
})

describe('summary parsers', () => {
  it('reads a green and a red vitest summary', () => {
    const green = parseUnit(' Test Files  93 passed (93)\n      Tests  859 passed (859)\n   Duration  17.08s')
    expect(green).toMatchObject({ passed: 859, failed: 0, total: 859, duration: '17.08s', testFiles: { passed: 93, total: 93 } })
    const red = parseUnit('\x1b[31m Test Files  2 failed | 91 passed (93)\x1b[0m\n      Tests  3 failed | 856 passed (859)\n   Duration  1.2m')
    expect(red).toMatchObject({ passed: 856, failed: 3, total: 859 })
    expect(parseUnit('no summary')).toBeNull()
  })

  it('reads a vitest summary with pinned known bugs (it.fails) and skips', () => {
    const r = parseUnit(' Test Files  9 passed (9)\n      Tests  8 passed | 1 expected fail | 2 skipped (11)\n   Duration  3.1s')
    expect(r).toMatchObject({ passed: 8, failed: 0, expectedFail: 1, skipped: 2, total: 11, testFiles: { passed: 9, total: 9 } })
  })

  it('summarizes a Stryker JSON report into counts and per-file scores', () => {
    const m = (status) => ({ status })
    const r = summarizeMutationReport({ files: {
      'src\\a.ts': { mutants: [m('Killed'), m('Killed'), m('Survived'), m('Timeout')] },
      'src/b.ts': { mutants: [m('NoCoverage'), m('Ignored'), m('CompileError')] },
    } })
    expect(r).toMatchObject({ killed: 2, survived: 1, timeout: 1, noCoverage: 1, ignored: 1, compileErrors: 1, score: 60 })
    expect(r.files['src/a.ts']).toEqual({ killed: 2, survived: 1, timeout: 1, noCoverage: 0, score: 75 })
    expect(r.files['src/b.ts'].score).toBe(0)
    expect(summarizeMutationReport({ files: {} }).score).toBeNull()
  })

  it('judges each coverage floor glob on its matched files pooled, like vitest does', () => {
    const v = (c, t) => ({ covered: c, total: t, pct: (100 * c) / t })
    const row = (c, t) => ({ statements: v(c, t), branches: v(c, t), functions: v(c, t), lines: v(c, t) })
    const summary = { total: row(50, 100), 'B:/repo/src/a.ts': row(9, 10), 'B:\\repo\\src\\b.ts': row(1, 10), 'B:/repo/src/c.ts': row(10, 10) }
    const floors = { global: { lines: 40 }, modules: { 'src/{a,b}.ts': { lines: 60 }, 'src/c.ts': { lines: 100 } } }
    const r = summarizeCoverage(summary, floors, (f, g) => posix.matchesGlob(f, g))
    expect(r.modules[0]).toMatchObject({ pattern: 'src/{a,b}.ts', files: 2, lines: 50, below: ['lines'] })
    expect(r.modules[1]).toMatchObject({ files: 1, lines: 100, below: [] })
    expect(r).toMatchObject({ globalBelow: [], belowFloor: true })
  })

  it('the coverage floors file holds global and per-module floors vitest.config.ts spreads into its thresholds', () => {
    const floors = JSON.parse(read('coverage-floors.json'))
    expect(Object.keys(floors.global).sort()).toEqual(['branches', 'functions', 'lines', 'statements'])
    expect(Object.keys(floors.modules).length).toBeGreaterThan(0)
    expect(read('vitest.config.ts')).toMatch(/thresholds: \{ \.\.\.floors\.global, \.\.\.floors\.modules \}/)
  })

  it('sorts Vitest files into the layers the Tests page shows, by the same suffix rule as vitest.config.ts', () => {
    expect(['src/a.test.ts', 'src/a.property.test.ts', 'src/a.test.tsx', 'tools/spec/a.test.mjs'].map(testLayer))
      .toEqual(['unit', 'property', 'component', 'tools'])
  })

  it('keeps failed, flaky and skipped titles apart', () => {
    const out = [
      '  2 failed',
      '    [chromium] › e2e/a.spec.ts:3:1 › a',
      '    [chromium-serial] › e2e/b.spec.ts:9:1 › b',
      '  1 flaky',
      '    [chromium] › e2e/c.spec.ts:4:1 › c',
      '  1 skipped',
      '  80 passed (2.1m)',
    ].join('\n')
    const r = parseE2e(out)
    expect(r).toMatchObject({ passed: 80, failed: 2, flaky: 1, skipped: 1, total: 83, duration: '2.1m' })
    expect(r.failedTitles).toEqual(['e2e/a.spec.ts:3:1 › a', 'e2e/b.spec.ts:9:1 › b'])
    expect(r.flakyTitles).toEqual(['e2e/c.spec.ts:4:1 › c'])
  })

  it('flattens Playwright JSON, last attempt wins, retries counted', () => {
    const rows = flattenPlaywrightJson({ suites: [{ file: 'x.spec.ts', suites: [{ specs: [{ title: 't', line: 4, tests: [
      { projectName: 'chromium', results: [{ status: 'failed', duration: 9 }, { status: 'passed', duration: 5 }] },
    ] }] }] }] })
    expect(rows).toEqual([{ file: 'x.spec.ts', line: 4, title: 't', project: 'chromium', status: 'passed', duration: 5, retries: 1 }])
  })

  it('maps host and container vitest paths to repo paths', () => {
    expect(relFromTestName('C:\\repo\\src\\db\\queries.test.ts')).toBe('src/db/queries.test.ts')
    expect(relFromTestName('/repo/src/x.test.ts')).toBe('src/x.test.ts')
    expect(relFromTestName('B:/w/new-playwork/tools/spec/test-contracts.test.mjs')).toBe('tools/spec/test-contracts.test.mjs')
  })
})

describe('device-matrix screenshots', () => {
  it('e2e and spec-web agree on names', () => {
    expect(e2eContract.SCREENSHOTS_DIRNAME).toBe(SCREENSHOTS_DIRNAME)
    expect(e2eContract.OVERFLOW_FILE).toBe(OVERFLOW_FILE)
    for (const d of DEVICES) for (const o of ORIENTATIONS) {
      const title = e2eContract.screenshotTitle(d.label, o)
      expect(title).toBe(screenshotTitle(d.label, o))
      const m = SCREENSHOT_TITLE_RE.exec(title)
      expect(m?.[1]).toBe(d.label)
      expect(m?.[2]).toBe(o)
    }
  })

  it("spec-web's source parser reads every device in devices.ts", () => {
    const parsed = parseDevicesSrc(read('e2e/devices.ts'))
    expect(parsed).toEqual(DEVICES.map((d) => ({ id: d.id, label: d.label, note: d.note })))
    expect(new Set(DEVICES.map((d) => d.label)).size).toBe(DEVICES.length)
  })

  it('every capture name follows NN-screen and is unique', () => {
    const shots = deviceShots()
    expect(shots.length).toBeGreaterThan(20)
    const screens = shots.map((s) => parseScreenshotFileName(`${s}.png`))
    expect(screens.every(Boolean)).toBe(true)
    expect(new Set(screens.map((s) => s.screen)).size).toBe(shots.length)
  })

  it("every catalog screen id resolves to a capture the walk produces", () => {
    const ids = [...read('tools/spec-web/audio-catalog.mjs').matchAll(/screen: '([a-z0-9-]+)'/g)].map((m) => m[1])
    expect(ids.length).toBeGreaterThan(0)
    const files = deviceShots().map((s) => `${s}.png`)
    const missing = [...new Set(ids)].filter((id) => !files.some((f) => screenshotNameRe(id).test(f)))
    expect(missing).toEqual([])
  })
})

// Captured but used by no English article yet (S-354 finding): drop the capture or reference it, then empty this.
const KNOWN_UNUSED_MANUAL_IMAGES = ['game-countdown.jpg']

describe('screen registry (S-358)', () => {
  it('every screen id is unique, has a driver and an entered flow', () => {
    const ids = ALL_SCREENS.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(Object.keys(DRIVERS).sort()).toEqual([...ids].sort())
    for (const s of ALL_SCREENS) expect(FLOWS[s.flow], s.id).toBeTypeOf('function')
  })

  it('every registry screen is captured by the device walk or the manual run', () => {
    const walked = new Set([...screensFor('portrait'), ...screensFor('landscape')].map((s) => s.id))
    expect(SCREENS.filter((s) => !walked.has(s.id)).map((s) => s.id)).toEqual([])
    const manual = new Set(MANUAL_SHOTS.map(([, id]) => id))
    expect(ALL_SCREENS.filter((s) => !walked.has(s.id) && !manual.has(s.id)).map((s) => s.id)).toEqual([])
    // Landscape-locked screens stay out of the portrait walk.
    expect(screensFor('portrait').length).toBe(14)
    expect(screensFor('landscape').length).toBe(SCREENS.length)
  })

  it('the device spec and the manual run walk the registry, not their own lists', () => {
    const dev = read('e2e/device-screenshots.spec.ts')
    expect(dev).toMatch(/screensFor\(orientation\)/)
    expect(dev).toMatch(/captureName\(screen\)/)
    expect(read('e2e/manual-shots.shots.ts')).toMatch(/for \(const \[name, screen\] of MANUAL_SHOTS\)/)
  })

  it('every manual image names a registry screen the landscape manual can reach', () => {
    const names = MANUAL_SHOTS.map(([n]) => n)
    expect(new Set(names).size).toBe(names.length)
    for (const [name, id] of MANUAL_SHOTS) {
      const s = ALL_SCREENS.find((x) => x.id === id)
      expect(s, `${name} -> ${id}`).toBeTruthy()
      expect(s.orientations, `${name} -> ${id}`).toContain('landscape')
    }
  })

  it('the overflow baseline only names known devices, orientations and matrix screens', () => {
    const baseline = JSON.parse(read('e2e/screens/overflow-baseline.json'))
    const ids = new Set(SCREENS.map((s) => s.id))
    for (const [slot, keys] of Object.entries(baseline)) {
      const [dev, o] = slot.split('/')
      expect(DEVICES.map((d) => d.id), slot).toContain(dev)
      expect(ORIENTATIONS, slot).toContain(o)
      for (const k of keys) expect(ids.has(k.split('|')[0]), `${slot}: ${k}`).toBe(true)
    }
  })
})

describe('manual screenshots', () => {
  it('the manual run produces exactly the images the English manual uses', () => {
    const produced = new Set(manualShots().map((n) => `${n}.jpg`))
    const used = new Set()
    for (const f of readdirSync(resolve(ROOT, 'docs/manual/en'))) {
      for (const m of read(`docs/manual/en/${f}`).matchAll(/\(img:([^)]+)\)/g)) used.add(m[1])
    }
    expect([...used].filter((u) => !produced.has(u))).toEqual([])
    expect([...produced].filter((p) => !used.has(p))).toEqual(KNOWN_UNUSED_MANUAL_IMAGES)
    const onDisk = readdirSync(resolve(ROOT, e2eContract.MANUAL_IMG_DIR)).filter((f) => f.endsWith('.jpg'))
    expect(onDisk.sort()).toEqual([...produced].sort())
  })
})
