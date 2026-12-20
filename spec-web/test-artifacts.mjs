/**
 * The contract between the test suites and spec-web: state file names, the screenshot tree layout, screenshot test
 * titles and the pure parsers server.mjs uses to read them. Producers (record-test-run.mjs, e2e/*) and the consumer
 * (server.mjs) both import from here, and tools/spec/test-contracts.test.mjs pins it, so a rename breaks a test.
 */

/** Files under tools/spec-web/documentation/state/ that test runs write and spec-web reads. */
export const STATE_FILES = {
  status: 'test-status.json',
  run: 'test-run.json',
  unitJson: 'unit-results.json',
  e2eJson: 'e2e-results.json',
  screenshotsJson: 'screenshots-results.json',
  // Per-file mutation scores from the last Stryker run (S-359); the full report stays in <repo>/reports/mutation/.
  mutationJson: 'mutation-results.json',
  // Coverage totals and per-floor numbers from the last unit run, beside the floors they are held to.
  coverageJson: 'coverage-results.json',
}

/**
 * Which test layer a Vitest file belongs to (docs/spec/structure-and-build.md): the file name decides it, the same rule
 * vitest.config.ts uses to pick the project (*.test.tsx → component).
 */
export function testLayer(file) {
  const f = String(file).replace(/\\/g, '/')
  if (f.startsWith('tools/')) return 'tools'
  if (/\.test\.tsx$/.test(f)) return 'component'
  if (/\.property\.test\.ts$/.test(f)) return 'property'
  return 'unit'
}
export const TEST_LAYERS = ['unit', 'property', 'component', 'tools']

/** Suite keys record-test-run.mjs accepts; test-status.json is keyed by them. */
export const SUITE_KEYS = ['unit', 'e2e', 'screenshots', 'mutation']

/** Device-matrix screenshots live at <repo>/e2e-artifacts/<device-id>/<orientation>/<NN-screen>.png. */
export const SCREENSHOTS_DIRNAME = 'e2e-artifacts'
export const ORIENTATIONS = ['portrait', 'landscape']
export const OVERFLOW_FILE = '_overflow.json'

/** Screenshot suite test title: "<device label> — <orientation>" (em dash). */
export const screenshotTitle = (label, orientation) => `${label} — ${orientation}`
export const SCREENSHOT_TITLE_RE = /^(.*) — (portrait|landscape)$/

/** File name of one capture: numeric order prefix (optional letter suffix) + screen id. */
export const screenshotFileName = (order, screen, ext = 'png') => `${order}-${screen}.${ext}`

/** Matches a capture of `screen` whatever its order prefix, which drifts between suite runs. */
export function screenshotNameRe(screen) {
  return new RegExp('^\\d+[a-z]?-' + String(screen).replace(/[^a-z0-9-]/gi, '') + '\\.(png|webp|jpe?g)$', 'i')
}

/** Splits "NN-screen.png" into its order prefix and screen id; null when the name does not follow the scheme. */
export function parseScreenshotFileName(name) {
  const m = /^(\d+[a-z]?)-([a-z0-9-]+)\.(png|webp|jpe?g)$/i.exec(name)
  return m ? { order: m[1], screen: m[2] } : null
}

/** Reads id/label/note of each device straight from e2e/devices.ts source (spec-web has no TS loader). */
export function parseDevicesSrc(src) {
  const devices = []
  const re = /id:\s*'([^']+)'[\s\S]*?label:\s*'([^']+)'[\s\S]*?note:\s*'((?:[^'\\]|\\.)*)'/g
  let m
  while ((m = re.exec(src))) devices.push({ id: m[1], label: m[2], note: m[3].replace(/\\'/g, "'") })
  return devices
}

/** Flattens Playwright's JSON reporter (nested suites → specs → tests) into one row per test, last attempt wins. */
export function flattenPlaywrightJson(report) {
  const rows = []
  function walk(suite, file) {
    const f = suite.file || file
    for (const spec of suite.specs || []) {
      for (const t of spec.tests || []) {
        const result = t.results?.[t.results.length - 1]
        rows.push({
          file: spec.file || f,
          line: spec.line ?? null,
          title: spec.title,
          project: t.projectName ?? null,
          status: result?.status ?? t.status ?? 'unknown',
          duration: result?.duration ?? null,
          retries: Math.max(0, (t.results?.length ?? 1) - 1),
        })
      }
    }
    for (const child of suite.suites || []) walk(child, f)
  }
  for (const s of report.suites || []) walk(s, s.file)
  return rows
}

/** Repo-relative path of a vitest result file. The JSON holds the runner machine's absolute path, which differs from
 *  the container's, so anchor on the first /src/ or /tools/ segment instead of relative(). */
export function relFromTestName(name) {
  const norm = String(name).replace(/\\/g, '/')
  const idx = norm.search(/\/(src|tools)\//)
  return idx >= 0 ? norm.slice(idx + 1) : norm
}
