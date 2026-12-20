/**
 * Pure summary parsers for record-test-run.mjs, split out so tools/spec/test-contracts.test.mjs can pin them
 * against real reporter output without spawning a run.
 */

// eslint-disable-next-line no-control-regex
export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')

// Vitest's count line is "N failed | N passed | N expected fail | N skipped | N todo (total)", any segment optional.
// Matching only "failed | passed (total)" returned null once an it.fails (a pinned known bug) appeared.
function vitestCounts(t, label) {
  const m = t.match(new RegExp(`\\b${label}\\s+((?:\\d+ [a-z ]+?(?: \\| )?)+) \\((\\d+)\\)`))
  if (!m) return null
  const counts = {}
  for (const seg of m[1].split(' | ')) {
    const sm = /^(\d+) (.+)$/.exec(seg.trim())
    if (sm) counts[sm[2]] = Number(sm[1])
  }
  if (counts.passed === undefined && counts.failed === undefined) return null
  return { counts, total: Number(m[2]) }
}

export function parseUnit(text) {
  const t = stripAnsi(text)
  const files = vitestCounts(t, 'Test Files')
  const tests = vitestCounts(t, 'Tests')
  const durM   = t.match(/Duration\s+([\d.]+m?s)/)
  if (!tests) return null
  const failed = tests.counts.failed ?? 0
  const passed = tests.counts.passed ?? 0
  const expectedFail = tests.counts['expected fail'] ?? 0
  const skipped = tests.counts.skipped ?? 0
  const total  = tests.total
  const extras = [failed ? `${failed} failed` : '', expectedFail ? `${expectedFail} known bugs pinned` : '', skipped ? `${skipped} skipped` : '']
  return {
    passed, failed, total,
    ...(expectedFail ? { expectedFail } : {}),
    ...(skipped ? { skipped } : {}),
    testFiles: files ? { failed: files.counts.failed ?? 0, passed: files.counts.passed ?? 0, total: files.total } : null,
    duration: durM ? durM[1] : null,
    summary: `${passed} passed${extras.filter(Boolean).map((e) => `, ${e}`).join('')} (${total})`,
  }
}

/**
 * Playwright's list-reporter summary has up to four headers in this order: "N failed", "N flaky", "N skipped",
 * "N passed (duration)". Each title list is bounded by the NEXT header of any kind; bounding only at "passed" once
 * swallowed flaky titles into failedTitles.
 */
export function parseE2e(text) {
  const t = stripAnsi(text)
  const lines = t.split('\n')
  const headerRe = /^\s*(\d+)\s+(failed|flaky|skipped|passed)\b(?:[^(]*\(([\d.]+(?:ms|m|s))\))?/
  const headers = []
  lines.forEach((line, i) => {
    const m = headerRe.exec(line)
    if (m) headers.push({ i, count: Number(m[1]), kind: m[2], duration: m[3] })
  })
  const passedHeader = [...headers].reverse().find((h) => h.kind === 'passed')
  if (!passedHeader) return null

  const titlesFor = (kind) => {
    const h = headers.find((x) => x.kind === kind)
    if (!h) return []
    const nextI = headers.find((x) => x.i > h.i)?.i ?? lines.length
    return lines.slice(h.i + 1, nextI)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('['))
      .map((l) => l.replace(/^\[[\w-]+\]\s*›\s*/, ''))
  }

  const passed  = passedHeader.count
  const failed  = headers.find((h) => h.kind === 'failed')?.count ?? 0
  const flaky   = headers.find((h) => h.kind === 'flaky')?.count ?? 0
  const skipped = headers.find((h) => h.kind === 'skipped')?.count ?? 0
  const duration = passedHeader.duration
  const failedTitles = titlesFor('failed')
  const flakyTitles  = titlesFor('flaky')
  const total = passed + failed + skipped
  return {
    passed, failed, flaky, skipped, total,
    duration,
    failedTitles: failedTitles.length ? failedTitles : undefined,
    flakyTitles: flakyTitles.length ? flakyTitles : undefined,
    summary: `${passed} passed${failed ? `, ${failed} failed` : ''}${flaky ? `, ${flaky} flaky` : ''} (${duration})`,
  }
}

/**
 * Summary of Stryker's JSON report (mutation-testing-report-schema): counts per status and the score per file.
 * score = killed+timeout over everything that ran or was uncovered, the same "mutation score" Stryker prints.
 */
export function summarizeMutationReport(report) {
  const counts = { killed: 0, survived: 0, timeout: 0, noCoverage: 0, ignored: 0, compileErrors: 0, runtimeErrors: 0 }
  const key = { Killed: 'killed', Survived: 'survived', Timeout: 'timeout', NoCoverage: 'noCoverage', Ignored: 'ignored',
    CompileError: 'compileErrors', RuntimeError: 'runtimeErrors' }
  const score = (c) => {
    const valid = c.killed + c.timeout + c.survived + c.noCoverage
    return valid ? Math.round(((c.killed + c.timeout) / valid) * 1000) / 10 : null
  }
  const files = {}
  for (const [file, f] of Object.entries(report?.files ?? {})) {
    const c = { killed: 0, survived: 0, timeout: 0, noCoverage: 0 }
    for (const m of f.mutants ?? []) {
      const k = key[m.status]
      if (k) counts[k]++
      if (k in c) c[k]++
    }
    files[file.replace(/\\/g, '/')] = { ...c, score: score(c) }
  }
  return { ...counts, score: score(counts), files }
}

const COVERAGE_METRICS = ['statements', 'branches', 'functions', 'lines']
const pct = (covered, total) => (total ? Math.round((covered / total) * 1000) / 10 : 100)

/**
 * Coverage for spec-web's card from Istanbul's coverage-summary.json and coverage-floors.json. A floor glob is judged on
 * its matched files pooled, the way Vitest's glob thresholds are, so the card and the gate never disagree.
 */
export function summarizeCoverage(summary, floors, matchesGlob) {
  const rel = (k) => k.replace(/\\/g, '/').replace(/^.*?(?=src\/)/, '')
  const files = Object.entries(summary ?? {}).filter(([k]) => k !== 'total').map(([k, v]) => [rel(k), v])
  const total = Object.fromEntries(COVERAGE_METRICS.map((m) => [m, summary?.total?.[m]?.pct ?? null]))
  const below = (got, floor) => Object.keys(floor ?? {}).filter((m) => got[m] != null && got[m] < floor[m])
  const modules = Object.entries(floors?.modules ?? {}).map(([pattern, floor]) => {
    const hit = files.filter(([f]) => matchesGlob(f, pattern))
    const got = Object.fromEntries(COVERAGE_METRICS.map((m) => {
      const c = hit.reduce((a, [, v]) => a + (v[m]?.covered ?? 0), 0)
      const t = hit.reduce((a, [, v]) => a + (v[m]?.total ?? 0), 0)
      return [m, hit.length ? pct(c, t) : null]
    }))
    return { pattern, files: hit.length, ...got, floor, below: below(got, floor) }
  })
  const globalBelow = below(total, floors?.global)
  return { total, floor: floors?.global ?? {}, globalBelow, modules, belowFloor: globalBelow.length > 0 || modules.some((m) => m.below.length) }
}
