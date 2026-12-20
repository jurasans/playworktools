#!/usr/bin/env node
// Runs the test suites on the actual host for spec-web (in Docker). See
// tools/spec-web/README.md "Test running (host-runner)" for why this exists
// and how it's reached. Start with: npm run spec:host-runner
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, openSync, closeSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { timingSafeEqual } from 'node:crypto'
import { validRunId, startWorker } from '../spec-web/runs-lib.mjs'
import { rewriteWithClaude } from '../spec-web/images-rewrite.mjs'
import { runManage, keepManage } from '../manage/web/run-python.mjs'
import { planQuestion } from '../manage/web/ask-plan.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const RUN_FULL_SUITE_SCRIPT = resolve(ROOT, 'tools', 'spec', 'run-full-suite.mjs')

const AGENT_RUN_SCRIPT = resolve(ROOT, 'tools', 'spec', 'agent-run.mjs')

const PORT =Number(process.env.HOST_RUNNER_PORT || 8899)
const RUNNER_TOKEN = process.env.HOST_RUNNER_TOKEN || 'YANI_TOMER_ILIA_RUNNER'

function tokenOk(given) {
  if (typeof given !== 'string' || !given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(RUNNER_TOKEN)
  return a.length === b.length && timingSafeEqual(a, b)
}

let running = false

// The generation queue is always polled: the runner starts with the host-runner and is started again whenever it stops.
let genChild = null
let genTimer = null
function startGenRunner() {
  if (genChild) return false
  clearTimeout(genTimer)
  const child = spawn(process.execPath, [resolve(ROOT, 'tools', 'generate', 'gen-queue-runner.mjs')], { cwd: ROOT, stdio: 'inherit' })
  genChild = child
  const gone = (code) => {
    if (genChild !== child) return
    genChild = null
    genTimer = setTimeout(startGenRunner, code === 3 ? 60_000 : 5000) // 3: another runner holds the queue, so check back slowly
  }
  child.on('error', () => gone(-1))
  child.on('exit', gone)
  return true
}
let buildsRunning = false
let webappRunning = false

const server = createServer((req, res) => {
  const json = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  if (req.url === '/health' && req.method === 'GET') {
    return json(200, { ok: true, running })
  }

  if (req.url === '/run' && req.method === 'POST') {
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    running = true
    const child = spawn(process.execPath, [RUN_FULL_SUITE_SCRIPT], { cwd: ROOT, stdio: 'inherit', detached: true })
    child.unref()
    child.on('exit', () => { running = false })
    return json(200, { ok: true, started: true })
  }

  // Headless Claude run (S-282): spec-web already wrote the run file; this only spawns its worker on the host.
  if (req.url === '/agent/start' && req.method === 'POST') {
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    let body = ''
    req.on('data', (d) => { body += d; if (body.length > 1024) req.destroy() })
    req.on('end', () => {
      let runId
      try { runId = JSON.parse(body).runId } catch { return json(400, { error: 'bad json' }) }
      if (!validRunId(runId)) return json(400, { error: 'bad run id' })
      startWorker(runId)
      json(200, { ok: true, started: true })
    })
    return
  }

  // Rewrites a person's image notes into prompt wording with the Claude CLI (which only exists here on the host).
  if (req.url === '/prompt/rewrite' && req.method === 'POST') {
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    let body = ''
    req.on('data', (d) => { body += d; if (body.length > 16384) req.destroy() })
    req.on('end', async () => {
      let args
      try { args = JSON.parse(body) } catch { return json(400, { error: 'bad json' }) }
      const clip = (v, n) => String(v || '').slice(0, n)
      const result = await rewriteWithClaude({ subject: clip(args.subject, 200), basePrompt: clip(args.basePrompt, 2000), notes: clip(args.notes, 4000), mustAvoid: Array.isArray(args.mustAvoid) ? args.mustAvoid.slice(0, 30).map((t) => clip(t, 100)) : [], kind: args.kind === 'audio' ? 'audio' : 'image' })
      json(200, { result })
    })
    return
  }

  // Space Chase art queue (spec-web Images tab): the container cannot reach the host GPU, so the host runs the queue runner.
  if ((req.url === '/images/run' || req.url === '/gen/run') && req.method === 'POST') {
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    const started = startGenRunner()
    return json(200, { ok: true, started, already: !started })
  }

  // Rebuilds the four Downloads-tab APKs (tools/spec/rebuild-builds.mjs); progress is its state file, which spec-web reads.
  if (req.url.split('?')[0] === '/builds/rebuild' && req.method === 'POST') {
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    if (buildsRunning) return json(200, { ok: true, started: false, already: true })
    // ?only=nightly-prod,... refreshes just those builds (the per-card Refresh button); no value means all four.
    const only = new URL(req.url, 'http://runner').searchParams.get('only') || ''
    if (only && !/^[a-z,-]+$/.test(only)) return json(400, { error: 'bad only list' })
    buildsRunning = true
    const child = spawn(process.execPath, [resolve(ROOT, 'tools', 'spec', 'rebuild-builds.mjs'), ...(only ? ['--only', only] : [])], { cwd: ROOT, stdio: 'inherit' })
    child.on('error', () => { buildsRunning = false })
    child.on('exit', () => { buildsRunning = false })
    return json(200, { ok: true, started: true })
  }

  // Rebuilds the dev web build (spec-web /web-build/) from the working tree as it is; the script writes its own progress file.
  if (req.url === '/webapp/rebuild' && req.method === 'POST') {
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    if (webappRunning) return json(200, { ok: true, started: false, already: true })
    webappRunning = true
    const out = resolve(ROOT, 'tools', 'spec-web', 'documentation', 'state', 'webapp')
    mkdirSync(out, { recursive: true })
    const log = openSync(resolve(out, 'rebuild.log'), 'w')
    const child = spawn(process.execPath, [resolve(ROOT, 'tools', 'build', 'build-web-dev.mjs')], { cwd: ROOT, stdio: ['ignore', log, log] })
    const done = () => { webappRunning = false; try { closeSync(log) } catch { /* already closed */ } }
    child.on('error', done)
    child.on('exit', done)
    return json(200, { ok: true, started: true })
  }

  // Prod/stage license manage scripts (tools/manage). Never on the built-in default token: it can write to the database.
  if (req.url === '/manage/run' && req.method === 'POST') {
    if (!process.env.HOST_RUNNER_TOKEN || process.env.HOST_RUNNER_TOKEN.length < 24) return json(403, { error: 'set a HOST_RUNNER_TOKEN of 24+ characters to use /manage/run' })
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    let body = ''
    req.on('data', (d) => { body += d; if (body.length > 131072) req.destroy() })
    req.on('end', async () => {
      let request
      try { request = JSON.parse(body) } catch { return json(400, { error: 'bad json' }) }
      json(200, await runManage(request))
    })
    return
  }

  // Analytics sync (WI-5): BigQuery export to the local SQLite file. The daily task and spec-web's Sync now both come here.
  if (req.url === '/manage/analytics-sync' && req.method === 'POST') {
    if (!process.env.HOST_RUNNER_TOKEN || process.env.HOST_RUNNER_TOKEN.length < 24) return json(403, { error: 'set a HOST_RUNNER_TOKEN of 24+ characters to use /manage/analytics-sync' })
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    let body = ''
    req.on('data', (d) => { body += d; if (body.length > 4096) req.destroy() })
    req.on('end', async () => {
      let args
      try { args = JSON.parse(body || '{}') } catch { return json(400, { error: 'bad json' }) }
      const env = args.env === 'stage' ? 'stage' : 'prod'
      json(200, await runManage({ op: 'analytics_sync', env, actor: String(args.actor || 'daily task').slice(0, 60) }))
    })
    return
  }

  // Ask (WI-4): one-shot Claude plan from the schema and earlier plans only; no run window, answers in seconds. Never rows.
  if (req.url === '/manage/plan' && req.method === 'POST') {
    if (!process.env.HOST_RUNNER_TOKEN || process.env.HOST_RUNNER_TOKEN.length < 24) return json(403, { error: 'set a HOST_RUNNER_TOKEN of 24+ characters to use /manage/plan' })
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    let body = ''
    req.on('data', (d) => { body += d; if (body.length > 131072) req.destroy() })
    req.on('end', async () => {
      let args
      try { args = JSON.parse(body) } catch { return json(400, { error: 'bad json' }) }
      json(200, await planQuestion(args))
    })
    return
  }

  // Closes the manage worker's database connections for every environment not listed (all of them when empty).
  if (req.url === '/manage/keep' && req.method === 'POST') {
    if (!process.env.HOST_RUNNER_TOKEN || process.env.HOST_RUNNER_TOKEN.length < 24) return json(403, { error: 'set a HOST_RUNNER_TOKEN of 24+ characters' })
    if (!tokenOk(req.headers['x-runner-token'])) return json(401, { error: 'bad or missing token' })
    let body = ''
    req.on('data', (d) => { body += d; if (body.length > 1024) req.destroy() })
    req.on('end', async () => {
      let envs
      try { envs = JSON.parse(body).envs } catch { return json(400, { error: 'bad json' }) }
      if (!Array.isArray(envs)) return json(400, { error: 'envs must be a list' })
      await keepManage(envs.filter((e) => typeof e === 'string'))
      json(200, { ok: true })
    })
    return
  }

  json(404, { error: 'not found' })
})

server.listen(PORT, '0.0.0.0', () => {
  startGenRunner()
  console.log('')
  console.log('  host-runner — runs the test suites on the host, for spec-web (in Docker)')
  console.log(`  listening : 0.0.0.0:${PORT}`)
  console.log(`  reachable from the container as: http://host.docker.internal:${PORT}`)
  console.log('  keep this running whenever you want the spec-web TEST button to work')
  console.log('')
})
