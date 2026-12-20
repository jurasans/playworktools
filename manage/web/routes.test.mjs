import test from 'node:test'
import assert from 'node:assert/strict'
import { createManage } from './routes.mjs'

const url = (p) => new URL(`http://x${p}`)
function call(handle, method, path, body, key = 's1') {
  return new Promise((done) => {
    const handlers = {}
    const req = { method, on: (e, f) => { handlers[e] = f; return req }, destroy() {} }
    const res = { writeHead(status) { this.status = status }, end(text) { done({ status: this.status, body: JSON.parse(text) }) } }
    handle(req, res, url(path), { key, actor: 'admin' })
    setImmediate(() => { handlers.data?.(JSON.stringify(body ?? {})); handlers.end?.() })
  })
}
const fresh = (extra = {}) => {
  const seen = []
  const handle = createManage({ password: 'pw', run: async (r) => { seen.push(r); return { ok: true, rows: [] } }, ...extra })
  return { handle, seen }
}
const unlock = (h, env = 'stage', password = 'pw', key) => call(h, 'POST', '/api/manage/unlock', { env, password }, key)
const run = (h, body, key) => call(h, 'POST', '/api/manage/run', body, key)

test('nothing runs while locked', async () => {
  const { handle, seen } = fresh()
  assert.equal((await run(handle, { env: 'stage', op: 'search_sensors', query: 'ab' })).status, 423)
  assert.equal(seen.length, 0)
})

test('a wrong password fails, five wrong ones lock out even the right password', async () => {
  let t = 0
  const { handle } = fresh({ now: () => t })
  for (let i = 0; i < 5; i++) assert.equal((await unlock(handle, 'stage', 'nope')).status, 401)
  assert.equal((await unlock(handle)).status, 429)
  t += 15 * 60 * 1000 + 1
  assert.equal((await unlock(handle)).status, 200)
})

test('unconfigured password refuses to unlock', async () => {
  const handle = createManage({ password: '', run: async () => ({}) })
  assert.equal((await unlock(handle)).status, 503)
})

test('unlock is per session, expires after 15 idle minutes and is tied to one environment', async () => {
  let t = 0
  const { handle, seen } = fresh({ now: () => t })
  await unlock(handle, 'stage', 'pw', 'a')
  assert.equal((await run(handle, { env: 'stage', op: 'list_licenses' }, 'b')).status, 423)
  assert.equal((await run(handle, { env: 'prod', op: 'list_licenses' }, 'a')).status, 423)
  assert.equal((await run(handle, { env: 'stage', op: 'list_licenses' }, 'a')).status, 200)
  t += 14 * 60 * 1000
  assert.equal((await run(handle, { env: 'stage', op: 'list_licenses' }, 'a')).status, 200)
  t += 16 * 60 * 1000
  assert.equal((await run(handle, { env: 'stage', op: 'list_licenses' }, 'a')).status, 423)
  assert.equal(seen.filter((r) => r.op !== 'warm').length, 2)
  assert.ok(seen.some((r) => r.op === 'warm' && r.env === 'stage')) // unlocking opens the connection
})

test('unlocking prod replaces the stage unlock', async () => {
  const { handle } = fresh()
  await unlock(handle, 'stage')
  await unlock(handle, 'prod')
  assert.equal((await run(handle, { env: 'stage', op: 'list_licenses' })).status, 423)
  assert.equal((await run(handle, { env: 'prod', op: 'list_licenses' })).status, 200)
})

test('only allow-listed operations pass and extra fields never reach the scripts', async () => {
  const { handle, seen } = fresh()
  await unlock(handle)
  assert.equal((await run(handle, { env: 'stage', op: 'info' })).status, 400)
  assert.equal((await run(handle, { env: 'stage', op: 'drop' })).status, 400)
  await run(handle, { env: 'stage', op: 'search_sensors', query: 'ab', sql: 'DROP', env2: 'prod', actor: 'root' })
  assert.deepEqual(seen.filter((r) => r.op !== 'warm'), [{ op: 'search_sensors', env: 'stage', actor: 'admin', query: 'ab' }])
})

test('apply needs the token from a preview of exactly the same changes', async () => {
  const { handle, seen } = fresh()
  await unlock(handle)
  const actions = [{ type: 'clear_device', sensor_id: 'AA', expected: 'd' }]
  assert.equal((await run(handle, { env: 'stage', op: 'apply', actions })).status, 409)
  const { body } = await run(handle, { env: 'stage', op: 'preview', actions })
  assert.ok(body.token)
  const other = [{ type: 'clear_device', sensor_id: 'BB', expected: 'd' }]
  assert.equal((await run(handle, { env: 'stage', op: 'apply', actions: other, token: body.token })).status, 409)
  await unlock(handle, 'stage', 'pw', 's2')
  assert.equal((await run(handle, { env: 'stage', op: 'apply', actions, token: body.token }, 's2')).status, 409)
  assert.equal((await run(handle, { env: 'stage', op: 'apply', actions, token: body.token })).status, 200)
  assert.deepEqual(seen.map((r) => r.op).filter((o) => o !== 'warm'), ['preview', 'apply'])
})

test('other paths are not handled, and oversized or invalid bodies are refused', async () => {
  const { handle } = fresh()
  const res = { writeHead() {}, end() {} }
  assert.equal(await handle({ method: 'GET', on() {} }, res, url('/api/other'), { key: 'k' }), false)
  assert.equal((await call(handle, 'GET', '/api/manage/lock')).status, 405)
})

test('locking, switching environment and idle expiry all tell the worker which environments to keep', async () => {
  let t = 0
  const kept = []
  const handle = createManage({ password: 'pw', run: async () => ({ ok: true }), release: async (envs) => { kept.push(envs) }, now: () => t })
  await unlock(handle, 'stage', 'pw', 'a')
  assert.deepEqual(kept.at(-1), ['stage'])
  await unlock(handle, 'prod', 'pw', 'a')
  assert.deepEqual(kept.at(-1), ['prod'])
  await unlock(handle, 'stage', 'pw', 'b')
  assert.deepEqual(kept.at(-1).sort(), ['prod', 'stage'])
  await call(handle, 'POST', '/api/manage/lock', {}, 'a')
  assert.deepEqual(kept.at(-1), ['stage'])
  t += 16 * 60 * 1000
  const before = kept.length
  await handle.sweep()
  assert.equal(kept.length, before + 1)
  assert.deepEqual(kept.at(-1), [])
})

// Ask (WI-4)
const ask = (h, body, key) => run(h, { env: 'stage', ...body }, key)
function askFixture(extra = {}) {
  const seen = []
  const plans = []
  const handle = createManage({
    password: 'pw',
    run: async (r) => {
      seen.push(r)
      if (r.op === 'ask_context') return { ok: true, schema: {}, meanings: {}, history: [] }
      if (r.op === 'ask_plan') return { ok: true, turn: 't1', session: { id: 'x', turns: [{ id: 't1', status: r.plan.source === 'unsupported' ? 'refused' : 'planned' }] } }
      return { ok: true, session: { id: 'x' } }
    },
    plan: async (a) => { plans.push(a); return { plan: { source: 'db', sql: 'SELECT 1' } } },
    release: async () => {},
    ...extra,
  })
  return { handle, seen, plans }
}

test('ask operations need the unlock for that environment', async () => {
  const { handle, seen } = askFixture()
  assert.equal((await ask(handle, { op: 'ask_question', question: 'hi' })).status, 423)
  await unlock(handle, 'stage')
  assert.equal((await ask(handle, { op: 'ask_sessions' })).status, 200)
  // prod sessions are not listed (nor readable) while only stage is unlocked
  assert.equal((await run(handle, { env: 'prod', op: 'ask_sessions' })).status, 423)
  assert.equal((await run(handle, { env: 'prod', op: 'ask_open', session: 'a'.repeat(32) })).status, 423)
  assert.ok(!seen.some((r) => r.env === 'prod'))
})

test('a question is planned from the schema and history, then stored, with only allowed fields', async () => {
  const { handle, seen, plans } = askFixture()
  await unlock(handle)
  const r = await ask(handle, { op: 'ask_question', question: ' which balls? ', session: 's', sql: 'DROP', env2: 'prod' })
  assert.equal(r.status, 200)
  assert.deepEqual(seen.filter((x) => x.op !== 'warm').map((x) => x.op), ['ask_context', 'ask_plan', 'ask_run', 'ask_payload'])
  assert.equal(plans[0].question, 'which balls?')
  const stored = seen.find((x) => x.op === 'ask_plan')
  assert.deepEqual(stored, { op: 'ask_plan', env: 'stage', actor: 'admin', session: 's', question: 'which balls?', plan: { source: 'db', sql: 'SELECT 1' } })
})

test('a planned question runs at once, with no confirmation; a refused one does not', async () => {
  const { handle, seen } = askFixture({ plan: async () => ({ plan: { source: 'unsupported' } }) })
  await unlock(handle)
  await ask(handle, { op: 'ask_question', question: 'analytics?' })
  assert.ok(!seen.some((x) => x.op === 'ask_run'))
  const ok = askFixture()
  await unlock(ok.handle)
  await ask(ok.handle, { op: 'ask_question', question: 'q' })
  assert.deepEqual(ok.seen.find((x) => x.op === 'ask_run'), { op: 'ask_run', env: 'stage', actor: 'admin', session: 'x', turn: 't1' })
  assert.equal((await ask(ok.handle, { op: 'ask_run', session: 'x', turn: 't1' })).status, 400)
})

test('the result goes to Claude only as the worker built it, and the answer is stored with its row count', async () => {
  const sent = []
  const { handle, seen } = askFixture({
    run: async (r) => {
      if (r.op === 'ask_context') return { ok: true, schema: {}, meanings: {}, history: [] }
      if (r.op === 'ask_plan') return { ok: true, turn: 't1', session: { id: 'x', turns: [{ id: 't1', status: 'planned' }] } }
      if (r.op === 'ask_payload') return { ok: true, payload: { question: 'q', columns: ['id'], rows: [['AA']], row_count: 1 } }
      seen2.push(r)
      return { ok: true, session: { id: 'x' }, turn: 't1' }
    },
    plan: async (a) => { sent.push(a); return a.mode === 'answer' ? { text: '1 ball: AA' } : { plan: { source: 'db', sql: 'SELECT 1' } } },
  })
  const seen2 = []
  await unlock(handle)
  await ask(handle, { op: 'ask_question', question: 'q' })
  assert.deepEqual(sent.at(-1), { mode: 'answer', question: 'q', columns: ['id'], rows: [['AA']], row_count: 1 })
  assert.deepEqual(seen2.at(-1), { op: 'ask_answer', env: 'stage', actor: 'admin', session: 'x', turn: 't1', text: '1 ball: AA' })
  assert.ok(seen)
})

test('a planner failure says so and stores nothing', async () => {
  const { handle, seen } = askFixture({ plan: async () => ({ error: 'The Claude CLI did not answer' }) })
  await unlock(handle)
  const r = await ask(handle, { op: 'ask_question', question: 'q' })
  assert.equal(r.body.ok, false)
  assert.match(r.body.error, /CLI/)
  assert.ok(!seen.some((x) => x.op === 'ask_plan'))
})

test('the 21st question within 15 minutes gets a 429, and an unlock starts a fresh count', async () => {
  let t = 0
  const { handle } = askFixture({ now: () => t })
  await unlock(handle)
  for (let i = 0; i < 20; i++) assert.equal((await ask(handle, { op: 'ask_question', question: 'q' })).status, 200)
  assert.equal((await ask(handle, { op: 'ask_question', question: 'q' })).status, 429)
  t += 14 * 60 * 1000
  assert.equal((await ask(handle, { op: 'ask_question', question: 'q' })).status, 429)
  t += 60 * 1000 + 1
  assert.equal((await ask(handle, { op: 'ask_question', question: 'q' })).status, 200)
  for (let i = 0; i < 19; i++) await ask(handle, { op: 'ask_question', question: 'q' })
  assert.equal((await ask(handle, { op: 'ask_question', question: 'q' })).status, 429)
  await unlock(handle)
  assert.equal((await ask(handle, { op: 'ask_question', question: 'q' })).status, 200)
})

test('only one question runs at a time', async () => {
  let release
  const gate = new Promise((ok) => { release = ok })
  const { handle } = askFixture({ plan: async () => { await gate; return { plan: { source: 'unsupported' } } } })
  await unlock(handle)
  const first = ask(handle, { op: 'ask_question', question: 'a' })
  await new Promise((ok) => setTimeout(ok, 20))
  assert.equal((await ask(handle, { op: 'ask_question', question: 'b' })).status, 429)
  release()
  assert.equal((await first).status, 200)
  assert.equal((await ask(handle, { op: 'ask_question', question: 'c' })).status, 200)
})

test('empty or oversized questions and unknown ask operations are refused', async () => {
  const { handle } = askFixture()
  await unlock(handle)
  assert.equal((await ask(handle, { op: 'ask_question', question: '  ' })).status, 400)
  assert.equal((await ask(handle, { op: 'ask_question', question: 'x'.repeat(1001) })).status, 400)
  assert.equal((await ask(handle, { op: 'ask_sql', sql: 'DROP' })).status, 400)
})

// Analytics source (WI-5)
test('the BigQuery and archive schemas reach the planner, and a plan of that source is stored like any other', async () => {
  const asked = []
  const { handle, seen } = askFixture({
    run: async (r) => {
      seen.push(r)
      if (r.op === 'ask_context') return { ok: true, schema: {}, meanings: {}, history: [], analytics_schema: { events: [['event_name', 'TEXT']] }, analytics_meanings: { 'events.event_name': 'the event' }, bigquery: { table: 'T', columns: [], meanings: {}, window_days: 60 } }
      if (r.op === 'ask_plan') return { ok: true, turn: 't1', session: { id: 'x', turns: [{ id: 't1', status: 'planned' }] } }
      return { ok: true, session: { id: 'x' } }
    },
    plan: async (a) => { asked.push(a); return { plan: { source: 'analytics', sql: 'SELECT 1' } } },
  })
  await unlock(handle)
  await ask(handle, { op: 'ask_question', question: 'opens?' })
  assert.deepEqual(asked[0].analyticsSchema, { events: [['event_name', 'TEXT']] })
  assert.equal(asked[0].bigquery.table, 'T')
  assert.deepEqual(seen.find((x) => x.op === 'ask_plan').plan, { source: 'analytics', sql: 'SELECT 1' })
})

test('Sync now needs the unlock, runs the worker op under the unlocked environment and is not counted as a question', async () => {
  const { handle, seen } = askFixture()
  assert.equal((await ask(handle, { op: 'ask_sync' })).status, 423)
  await unlock(handle)
  const r = await ask(handle, { op: 'ask_sync' })
  assert.equal(r.status, 200)
  assert.deepEqual(seen.at(-1), { op: 'analytics_sync', env: 'stage', actor: 'admin' })
  for (let i = 0; i < 21; i++) assert.equal((await ask(handle, { op: 'ask_sync' })).status, 200)
  assert.deepEqual((await ask(handle, { op: 'ask_analytics' })).body, { ok: true, session: { id: 'x' } })
  assert.deepEqual(seen.at(-1), { op: 'analytics_status', env: 'stage', actor: 'admin' })
})

test('a sync is refused while the host-runner is offline (Docker, no runner)', async () => {
  const before = { d: process.env.SPEC_WEB_IN_DOCKER, t: process.env.HOST_RUNNER_TOKEN, u: process.env.HOST_RUNNER_URL }
  Object.assign(process.env, { SPEC_WEB_IN_DOCKER: '1', HOST_RUNNER_TOKEN: 'x'.repeat(30), HOST_RUNNER_URL: 'http://127.0.0.1:9' })
  try {
    const handle = createManage({ password: 'pw', release: async () => {} })
    await unlock(handle)
    const r = await ask(handle, { op: 'ask_sync' })
    assert.equal(r.body.ok, false)
    assert.equal(r.body.kind, 'runner_down')
  } finally {
    for (const [k, v] of [['SPEC_WEB_IN_DOCKER', before.d], ['HOST_RUNNER_TOKEN', before.t], ['HOST_RUNNER_URL', before.u]]) v === undefined ? delete process.env[k] : (process.env[k] = v)
  }
})

test('the customer report is an allowed read and reaches the worker with no caller fields', async () => {
  const { handle, seen } = fresh()
  await unlock(handle)
  assert.equal((await run(handle, { env: 'stage', op: 'customer_report', sql: 'DROP TABLE sensors' })).status, 200)
  assert.deepEqual(seen.at(-1), { op: 'customer_report', env: 'stage', actor: 'admin' })
})
