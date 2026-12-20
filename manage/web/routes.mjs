// /manage page and /api/manage/* for spec-web. The caller has already checked the admin role; this adds the
// second password, a preview-before-apply token and the op allow-list. Data work happens in the python scripts.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runManage, keepManage } from './run-python.mjs'
import { planQuestion, PLAN_TIMEOUT_MS } from './ask-plan.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const IDLE_MS = 15 * 60 * 1000
const MAX_TRIES = 5
const LOCKOUT_MS = 15 * 60 * 1000
const MAX_BODY = 128 * 1024
const ENVS = ['stage', 'prod']
const READ_OPS = new Set(['search_sensors', 'list_licenses', 'search_customers', 'customer_schema', 'customer_report', 'metrics'])
const FIELDS = ['query', 'field', 'limit', 'offset', 'sort', 'dir', 'hours', 'level']
// Ask (WI-4): session ops pass straight through with only these fields; asking and re-running are rate limited below.
const ASK_FIELDS = ['session', 'turn', 'title', 'search', 'archived']
const ASK_OPS = new Set(['ask_sessions', 'ask_open', 'ask_export', 'ask_rename', 'ask_archive', 'ask_restore', 'ask_delete', 'ask_rerun', 'ask_question', 'ask_analytics', 'ask_sync'])
const ASK_LIMIT = 20
const ASK_WINDOW_MS = 15 * 60 * 1000

const same = (a, b) => {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  return x.length === y.length && timingSafeEqual(x, y)
}

export function createManage({ password = process.env.MANAGE_PASSWORD, run = defaultRunner, release: releaseFn = defaultRelease, plan = defaultPlan, now = () => Date.now() } = {}) {
  const secret = randomBytes(32)
  const unlocked = new Map() // session key -> { env, until }
  let fails = 0
  let lockedUntil = 0

  // The worker keeps one database connection per unlocked environment; anything no longer unlocked is closed.
  const liveEnvs = () => [...new Set([...unlocked.values()].map((u) => u.env))]
  const release = async () => { try { await releaseFn(liveEnvs()) } catch { /* the worker's own idle timer is the backstop */ } }
  const reap = () => { let n = 0; for (const [k, u] of unlocked) if (u.until <= now()) { unlocked.delete(k); n++ } return n }
  const sweep = async () => { if (reap()) await release() }
  setInterval(sweep, 30_000).unref()

  const token = (key, env, actions) => createHmac('sha256', secret).update(JSON.stringify([key, env, actions])).digest('hex')
  const stateFor = (key) => {
    const u = unlocked.get(key)
    if (u && u.until <= now()) { unlocked.delete(key); void release() }
    const live = unlocked.get(key)
    return { configured: !!password, unlocked: !!live, env: live?.env ?? null, idleSeconds: live ? Math.round((live.until - now()) / 1000) : 0,
      lockedOutSeconds: lockedUntil > now() ? Math.ceil((lockedUntil - now()) / 1000) : 0 }
  }

  async function unlock(key, body) {
    if (!password) return [503, { error: 'MANAGE_PASSWORD is not set for spec-web' }]
    if (!ENVS.includes(body.env)) return [400, { error: 'unknown environment' }]
    if (lockedUntil > now()) return [429, { error: 'too many wrong passwords; try again later', ...stateFor(key) }]
    if (!same(body.password ?? '', password)) {
      if (++fails >= MAX_TRIES) { lockedUntil = now() + LOCKOUT_MS; fails = 0 }
      return [401, { error: 'wrong password', ...stateFor(key) }]
    }
    fails = 0
    unlocked.set(key, { env: body.env, until: now() + IDLE_MS, asks: [], busy: false })
    await release() // switching environment closes the other one's connection
    void Promise.resolve(run({ op: 'warm', env: body.env })).catch(() => {}) // the connection opens now, not on the first search
    return [200, stateFor(key)]
  }

  // One question at a time and 20 per unlock per 15 minutes; a refused try is not counted.
  async function guarded(key, count, work) {
    const live = unlocked.get(key)
    live.asks = live.asks.filter((t) => t > now() - ASK_WINDOW_MS)
    if (live.busy) return [429, { ok: false, kind: 'busy', error: 'One question at a time: wait for the current one to finish.' }]
    if (count && live.asks.length >= ASK_LIMIT) return [429, { ok: false, kind: 'rate', error: `At most ${ASK_LIMIT} questions per 15 minutes after an unlock; try again later.` }]
    if (count) live.asks.push(now())
    live.busy = true
    try { return [200, await work()] } finally { live.busy = false }
  }

  // Read-only is authorized always: a plan that passed the statement check runs at once, with no confirmation step.
  async function runPlanned(u, actor, planned) {
    if (!planned.ok) return planned
    const turn = planned.session?.turns?.find((t) => t.id === planned.turn)
    if (!turn || turn.status !== 'planned') return planned
    const done = await run({ op: 'ask_run', env: u.env, actor, session: planned.session.id, turn: planned.turn })
    return done.ok ? wordAnswer(u, actor, done) : { ...done, session: planned.session } // the page reopens the chat to show the stored failure
  }

  // Claude words the answer from the asked columns, at most 50 rows, user_id/device_id masked (the worker builds that payload);
  // if it cannot answer, the worker's own sentence stays.
  async function wordAnswer(u, actor, done) {
    const at = { env: u.env, actor, session: done.session.id, turn: done.turn }
    const got = await run({ op: 'ask_payload', ...at })
    if (!got.ok || !got.payload) return done
    const said = await plan({ mode: 'answer', ...got.payload })
    const stored = await run({ op: 'ask_answer', ...at, text: said.text || '' })
    return stored.ok ? stored : done
  }

  async function ask(key, actor, u, body) {
    const op = body.op
    const request = { op, env: u.env, actor }
    for (const f of ASK_FIELDS) if (body[f] !== undefined) request[f] = body[f]
    if (op === 'ask_question') {
      const question = String(body.question ?? '').trim()
      if (!question || question.length > 1000) return [400, { ok: false, kind: 'refused', error: 'type a question of up to 1000 characters' }]
      return guarded(key, true, async () => {
        const ctx = await run({ op: 'ask_context', env: u.env, actor, session: body.session })
        if (!ctx.ok) return ctx
        const planned = await plan({ schema: ctx.schema, meanings: ctx.meanings, analyticsSchema: ctx.analytics_schema, analyticsMeanings: ctx.analytics_meanings, bigquery: ctx.bigquery, history: ctx.history, question })
        if (planned.error) return { ok: false, kind: 'planner', error: planned.error }
        const plannedTurn = await run({ op: 'ask_plan', env: u.env, actor, session: body.session, question, plan: planned.plan })
        return runPlanned(u, actor, plannedTurn)
      })
    }
    if (op === 'ask_analytics') return [200, await run({ op: 'analytics_status', env: u.env, actor })]
    // Analytics is one Firebase project, so a sync runs under whichever environment is unlocked (it is audited there).
    if (op === 'ask_sync') return guarded(key, false, () => run({ op: 'analytics_sync', env: u.env, actor }))
    if (op === 'ask_rerun') return guarded(key, true, async () => { const r = await run(request); return r.ok ? wordAnswer(u, actor, r) : r })
    return [200, await run(request)]
  }

  async function operate(key, actor, body) {
    const u = stateFor(key)
    if (!u.unlocked) return [423, { error: 'locked: enter the manage password', ...u }]
    if (body.env !== u.env) return [423, { error: `unlocked for ${u.env} only; unlock ${body.env} first`, ...u }]
    const op = body.op
    if (String(op).startsWith('ask_')) {
      if (!ASK_OPS.has(op)) return [400, { ok: false, kind: 'refused', error: 'unknown operation' }]
      unlocked.get(key).until = now() + IDLE_MS
      return ask(key, actor, u, body)
    }
    let request
    if (READ_OPS.has(op)) {
      request = { op, env: u.env, actor }
      for (const f of FIELDS) if (body[f] !== undefined) request[f] = body[f]
    } else if (op === 'preview' || op === 'apply') {
      if (!Array.isArray(body.actions)) return [400, { ok: false, kind: 'refused', error: 'actions must be a list' }]
      if (op === 'apply' && !same(body.token ?? '', token(key, u.env, body.actions))) {
        return [409, { ok: false, kind: 'refused', error: 'preview these changes first' }]
      }
      request = { op, env: u.env, actor, actions: body.actions }
    } else {
      return [400, { ok: false, kind: 'refused', error: 'unknown operation' }]
    }
    unlocked.get(key).until = now() + IDLE_MS
    const answer = await run(request)
    if (op === 'preview' && answer.ok) answer.token = token(key, u.env, body.actions)
    return [200, answer]
  }

  const handle = async function handle(req, res, url, { key, actor }) {
    const path = url.pathname
    if (path === '/manage/page' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(await readFile(resolve(HERE, 'page.html'), 'utf8'))
      return true
    }
    if (!path.startsWith('/api/manage/')) return false
    const send = ([status, body]) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
      return true
    }
    if (path === '/api/manage/state' && req.method === 'GET') return send([200, stateFor(key)])
    if (req.method !== 'POST') return send([405, { error: 'POST only' }])
    let body
    try { body = await readJson(req) } catch (err) { return send([400, { error: err.message }]) }
    if (path === '/api/manage/unlock') return send(await unlock(key, body))
    if (path === '/api/manage/lock') { unlocked.delete(key); await release(); return send([200, stateFor(key)]) }
    if (path === '/api/manage/run') return send(await operate(key, actor, body))
    return send([404, { error: 'not found' }])
  }
  handle.sweep = sweep
  return handle
}

function readJson(req) {
  return new Promise((ok, bad) => {
    let text = ''
    req.on('data', (d) => { text += d; if (text.length > MAX_BODY) { bad(new Error('request too large')); req.destroy() } })
    req.on('end', () => { try { const v = JSON.parse(text || '{}'); v && typeof v === 'object' && !Array.isArray(v) ? ok(v) : bad(new Error('bad json')) } catch { bad(new Error('bad json')) } })
    req.on('error', bad)
  })
}

async function defaultRelease(envs) {
  if (process.env.SPEC_WEB_IN_DOCKER !== '1') return keepManage(envs)
  const token = process.env.HOST_RUNNER_TOKEN
  if (!token) return
  const base = process.env.HOST_RUNNER_URL || 'http://host.docker.internal:8899'
  await fetch(`${base}/manage/keep`, { method: 'POST', headers: { 'x-runner-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ envs }), signal: AbortSignal.timeout(10_000) })
}

// Planning needs the Claude CLI, which only the host has: in Docker the host-runner does it (same token as /manage/run).
async function defaultPlan(args) {
  if (process.env.SPEC_WEB_IN_DOCKER !== '1') return planQuestion(args)
  const token = process.env.HOST_RUNNER_TOKEN
  if (!token) return { error: 'HOST_RUNNER_TOKEN is not set for spec-web' }
  const base = process.env.HOST_RUNNER_URL || 'http://host.docker.internal:8899'
  try {
    const r = await fetch(`${base}/manage/plan`, { method: 'POST', headers: { 'x-runner-token': token, 'content-type': 'application/json' }, body: JSON.stringify(args), signal: AbortSignal.timeout(PLAN_TIMEOUT_MS + 5000) })
    return await r.json()
  } catch {
    return { error: 'The host-runner is not running on your PC. Start it: npm run spec:host-runner' }
  }
}

// In Docker the python scripts cannot run (no python, no AWS credentials): hand the request to the host-runner.
async function defaultRunner(request) {
  if (process.env.SPEC_WEB_IN_DOCKER !== '1') return runManage(request)
  const token = process.env.HOST_RUNNER_TOKEN
  if (!token) return { ok: false, kind: 'failed', error: 'HOST_RUNNER_TOKEN is not set for spec-web' }
  const base = process.env.HOST_RUNNER_URL || 'http://host.docker.internal:8899'
  const path = request.op === 'analytics_sync' ? '/manage/analytics-sync' : '/manage/run'
  try {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'x-runner-token': token, 'content-type': 'application/json' }, body: JSON.stringify(request), signal: AbortSignal.timeout(130_000) })
    return await r.json()
  } catch {
    return { ok: false, kind: 'runner_down', error: 'The host-runner is not running on your PC. Start it: npm run spec:host-runner' }
  }
}
