#!/usr/bin/env node
/**
 * record-test-run.mjs — runs a test suite (unit + coverage, e2e, screenshots, mutation) and records a small
 * pass/fail summary (+ timestamp) that the spec-web tool's Tests tab reads
 * back via `GET /api/test-status`.
 *
 * This is a thin wrapper, not a replacement for `npm run test` / `npm run
 * test:e2e` — it runs the exact same underlying command, just with its
 * stdout/stderr passed through live (so it's still usable interactively)
 * while also buffering the tail of the output to parse a summary line out
 * of it. The wrapper's exit code matches the underlying command's, with two
 * deliberate rules (S-355): a flaky e2e/screenshots result (passed only on
 * retry) fails the gate, and a failure confined to files in E2E_QUARANTINE is
 * recorded under `quarantined` without failing it, until that entry's expiry.
 *
 * Usage:
 *   node tools/spec/record-test-run.mjs unit
 *   node tools/spec/record-test-run.mjs e2e
 *   node tools/spec/record-test-run.mjs mutation   (Stryker over the core modules, S-359; slow, manual or --only)
 *   node tools/spec/record-test-run.mjs e2e -- e2e/some.spec.ts   (extra args
 *     forwarded verbatim to the underlying playwright/vitest invocation)
 *
 * Status file: tools/spec-web/documentation/state/test-status.json (gitignored) — one
 * entry per suite, keyed "unit"/"e2e", never clobbering the other suite's
 * last-known result.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, dirname, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseUnit, parseE2e, summarizeMutationReport, summarizeCoverage } from './test-run-parse.mjs'
import { STATE_FILES } from '../spec-web/test-artifacts.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const STATUS_DIR  = resolve(ROOT, 'tools', 'spec-web', 'documentation', 'state')
const STATUS_FILE = resolve(STATUS_DIR, STATE_FILES.status)

const [, , suiteArg, ...rest] = process.argv
const extra = rest[0] === '--' ? rest.slice(1) : rest

// Playwright's own JSON reporter — "standard tooling" rather than scraping
// stdout a second time — gives real per-test rows (title/file/status/
// duration) that /api/tests/details reads back for the Tests page's
// row-by-row test detail view. Run ALONGSIDE the list reporter (not instead
// of it) so parseE2e()'s stdout-based summary parsing below is unaffected;
// PLAYWRIGHT_JSON_OUTPUT_NAME routes the JSON reporter to a file instead of
// stdout, so the two reporters' output never mixes on the console either.
const E2E_JSON_OUT = resolve(STATUS_DIR, STATE_FILES.e2eJson)
const SCREENSHOTS_JSON_OUT = resolve(STATUS_DIR, STATE_FILES.screenshotsJson)
// Same idea for the unit suite — vitest's own JSON reporter (Jest-compatible
// shape), run ALONGSIDE the default reporter (not instead of it) via two
// --reporter flags + cac's dot-notation --outputFile.json=<path>, so the
// JSON file doesn't disturb parseUnit()'s existing stdout scraping below and
// the console output looks exactly as it always has. Read by server.mjs's
// unitDetails() for the Tests tab's per-file "green dots" square.
const UNIT_JSON_OUT = resolve(STATUS_DIR, STATE_FILES.unitJson)
// Stryker writes its full report under reports/ (gitignored); the recorder keeps only the per-file summary for spec-web.
const MUTATION_REPORT = resolve(ROOT, 'reports', 'mutation', 'mutation.json')
const MUTATION_JSON_OUT = resolve(STATUS_DIR, STATE_FILES.mutationJson)
// The unit run also measures coverage; vitest itself fails it under the floors, this only keeps the numbers for spec-web.
const COVERAGE_SUMMARY = resolve(ROOT, 'coverage', 'coverage-summary.json')
const COVERAGE_FLOORS = resolve(ROOT, 'coverage-floors.json')
const COVERAGE_JSON_OUT = resolve(STATUS_DIR, STATE_FILES.coverageJson)
// The gate fails only on a real drop: the S-359 baseline (2026-12-20) was 69.9%. Raise it as tests that kill survivors land.
const MUTATION_BREAK = Number(process.env.MUTATION_BREAK ?? 65)

// Quarantine (S-355): a failure in a listed file does not fail the gate until its expiry date, so no entry can
// become permanent. Empty since the e2e bundle removed the dev-server contention behind S-193-a.
const E2E_QUARANTINE = [
  // { file: 'some.spec.ts', until: '2027-01-31', reason: 'S-xxx: why' },
]
const activeQuarantine = (now = new Date()) => E2E_QUARANTINE.filter((q) => new Date(q.until) >= now).map((q) => q.file)

const SUITES = {
  unit: {
    cmd: 'npx',
    args: ['vitest', 'run', '--coverage', '--reporter=default', '--reporter=json', `--outputFile.json=${UNIT_JSON_OUT}`, ...extra],
    label: 'npx vitest run --coverage',
  },
  e2e:  {
    cmd: 'npx', args: ['playwright', 'test', '--reporter=list,json', ...extra],
    label: 'npx playwright test', env: { PLAYWRIGHT_JSON_OUTPUT_NAME: E2E_JSON_OUT },
  },
  // Device-matrix walk (docs/spec/device-screenshots.md): writes e2e-artifacts/ for /api/screenshots and, since S-358,
  // fails on scale, language-panel and new-overflow checks. The JSON reporter feeds the Tests page's per-device rows.
  screenshots: {
    cmd: 'npx', args: ['playwright', 'test', '--config=playwright.screenshots.config.ts', '--reporter=list,json', ...extra],
    label: 'npx playwright test --config=playwright.screenshots.config.ts', env: { PLAYWRIGHT_JSON_OUTPUT_NAME: SCREENSHOTS_JSON_OUT },
  },
  // Mutation testing (S-359): incremental, so a re-run only retests mutants in changed code. Config: stryker.config.mjs.
  mutation: {
    cmd: 'npx', args: ['stryker', 'run', ...extra],
    label: 'npx stryker run',
  },
}

const suite = SUITES[suiteArg]
if (!suite) {
  console.error(`Usage: node tools/spec/record-test-run.mjs <unit|e2e|screenshots|mutation> [-- extra args]`)
  process.exit(2)
}

function readStatus() {
  if (!existsSync(STATUS_FILE)) return {}
  try { return JSON.parse(readFileSync(STATUS_FILE, 'utf8')) } catch { return {} }
}
function writeStatus(all) {
  mkdirSync(STATUS_DIR, { recursive: true })
  writeFileSync(STATUS_FILE, JSON.stringify(all, null, 2) + '\n')
}

// ── run ──────────────────────────────────────────────────────────────────────
mkdirSync(STATUS_DIR, { recursive: true }) // JSON reporter needs its target dir to exist up front
console.log(`\n[record-test-run] ${suite.label}\n`)

// Node warns (DEP0190) about passing an argv array alongside shell:true,
// since shell:true only ever really runs a single joined string — build that
// string explicitly instead. Every argument here is developer-supplied (this
// is a local CLI script, never fed untrusted input), so a plain join is fine.
const fullCommand = [suite.cmd, ...suite.args].join(' ')
const child = spawn(fullCommand, { cwd: ROOT, shell: true, env: { ...process.env, ...(suite.env ?? {}) } })
let buf = ''
child.stdout.on('data', (d) => { process.stdout.write(d); buf += d.toString() })
child.stderr.on('data', (d) => { process.stderr.write(d); buf += d.toString() })

// Reads Stryker's JSON report; Stryker itself never fails on score (thresholds.break is null), MUTATION_BREAK decides here.
function parseMutation(code, startedAt) {
  if (code !== 0 || !existsSync(MUTATION_REPORT)) return { parsed: null, finalCode: code || 1 }
  let report
  try { report = JSON.parse(readFileSync(MUTATION_REPORT, 'utf8')) } catch { return { parsed: null, finalCode: 1 } }
  const sum = summarizeMutationReport(report)
  writeFileSync(MUTATION_JSON_OUT, JSON.stringify({ timestamp: new Date().toISOString(), break: MUTATION_BREAK, ...sum }, null, 2) + '\n')
  const durationS = Math.round((Date.now() - startedAt) / 1000)
  const parsed = {
    score: sum.score, killed: sum.killed, survived: sum.survived, timeout: sum.timeout, noCoverage: sum.noCoverage,
    break: MUTATION_BREAK, duration: `${Math.floor(durationS / 60)}m ${durationS % 60}s`,
    summary: `score ${sum.score}% (break ${MUTATION_BREAK}%): ${sum.killed} killed, ${sum.survived} survived, ${sum.timeout} timeout, ${sum.noCoverage} no coverage`,
  }
  return { parsed, finalCode: sum.score != null && sum.score >= MUTATION_BREAK ? 0 : 1 }
}

function recordCoverage() {
  if (!existsSync(COVERAGE_SUMMARY)) return null
  try {
    const cov = summarizeCoverage(JSON.parse(readFileSync(COVERAGE_SUMMARY, 'utf8')),
      JSON.parse(readFileSync(COVERAGE_FLOORS, 'utf8')), (f, g) => posix.matchesGlob(f, g))
    writeFileSync(COVERAGE_JSON_OUT, JSON.stringify({ timestamp: new Date().toISOString(), ...cov }, null, 2) + '\n')
    return cov
  } catch { return null }
}

const startedAt = Date.now()
child.on('close', (code) => {
  const mutation = suiteArg === 'mutation' ? parseMutation(code, startedAt) : null
  if (mutation) code = mutation.finalCode
  const parsed = mutation ? mutation.parsed : suiteArg === 'unit' ? parseUnit(buf) : parseE2e(buf)

  // Quarantine applies only when EVERY failed title is in an unexpired E2E_QUARANTINE file.
  let finalCode = code
  let quarantined
  if (suiteArg === 'e2e' && code !== 0 && parsed?.failedTitles?.length) {
    const files = activeQuarantine()
    const isQuarantined = (title) => files.some((f) => title.includes(f))
    if (parsed.failedTitles.every(isQuarantined)) {
      quarantined = { count: parsed.failedTitles.length, titles: parsed.failedTitles }
      finalCode = 0
    }
  }

  // A test that only passed on retry is a defect to fix, not a pass (S-355).
  const flakyFailed = (suiteArg === 'e2e' || suiteArg === 'screenshots') && (parsed?.flaky ?? 0) > 0
  if (flakyFailed && finalCode === 0) finalCode = 1

  const coverage = suiteArg === 'unit' ? recordCoverage() : null
  const all = readStatus()
  all[suiteArg] = {
    status: finalCode === 0 ? 'pass' : 'fail',
    exitCode: code,
    timestamp: new Date().toISOString(),
    command: suite.label,
    ...(parsed ?? { summary: finalCode === 0 ? '(exit 0, summary unparsed)' : '(exit non-zero, summary unparsed)' }),
    ...(flakyFailed ? { flakyFailsGate: true } : {}),
    ...(coverage ? { coverage: { ...coverage.total, belowFloor: coverage.belowFloor } } : {}),
    ...(quarantined ? { quarantined, summary: `${parsed.summary} — ${quarantined.count} quarantined` } : {}),
  }
  writeStatus(all)
  console.log(`\n[record-test-run] recorded ${suiteArg} → ${all[suiteArg].status} (${all[suiteArg].summary})`)
  if (quarantined) console.log(`[record-test-run] ${quarantined.count} failure(s) quarantined (still visible under "quarantined", did not fail the gate): ${quarantined.titles.join(' | ')}`)
  console.log(`[record-test-run] status file: ${STATUS_FILE}\n`)
  process.exit(finalCode)
})
