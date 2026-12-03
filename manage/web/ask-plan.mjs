// Ask planner (WI-4): turns a question into a JSON plan with the Claude CLI from the schema and earlier plans only, then
// words the answer from the result (at most 50 rows, masked, built by the worker). Runs on the machine that has the CLI: the host-runner when spec-web is in Docker, else spec-web itself.
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'

export const PLAN_MODEL = 'claude-sonnet-5-5'
export const PLAN_EFFORT = 'medium'
export const PLAN_TIMEOUT_MS = 20_000
const MAX_PROMPT = 60_000

const INSTRUCTIONS = `You turn one question about the Playwork licensing data into a plan. Reply with ONE JSON object and nothing else.
Shapes:
{"source":"db","sql":"SELECT ...","explanation":"..."}  a PostgreSQL SELECT (or WITH ... SELECT) over the tables below.
{"source":"metrics","hours":24,"level":"ALL","explanation":"..."}  traffic and error figures from CloudWatch for the register API (hours 1 to 336; level ALL, INFO, WARNING, ERROR or CRITICAL).
{"source":"analytics","store":"bigquery","sql":"SELECT ...","explanation":"..."}  a BigQuery Standard SQL SELECT over the events table below: the live source for the last 60 days, and the default when the question names no period (app usage events from Firebase; only users who gave analytics consent).
{"source":"analytics","store":"archive","sql":"SELECT ...","explanation":"..."}  a SQLite SELECT over the archive table below: only when the question reaches back further than 60 days. Never combine the two in one statement.
{"source":"unsupported","why":"...","explanation":""}  anything else.
Rules:
- One statement, no semicolon, no comments, read-only, and put a LIMIT of at most 200 on it.
- Use only the tables and columns listed. Do not invent columns.
- Select only the columns the question needs (for "balls that start with 2 in their MAC" that is the MAC and what was asked), never SELECT *.
- "explanation" is Markdown, at most 400 characters: what you will run and why, about the question and the schema only.
- Questions about analytics, Firebase events or app usage use the BigQuery table (or, for periods older than 60 days, the archive) when listed below. In BigQuery always filter the days with _TABLE_SUFFIX and read a parameter with (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'name'); in the archive json_extract(params, '$.name') reads one and sensor_mac is the ball's MAC. When neither is listed they are not available: answer {"source":"unsupported","why":"Analytics export not set up yet.","explanation":""}.
- A follow-up question refines the earlier plans listed under "Earlier questions".`

// One shell line on Windows (claude is a .cmd shim there), so the arguments carry no spaces; the prompt goes in on stdin.
export function askClaude(prompt, timeoutMs = PLAN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const child = spawn('claude', ['-p', '--model', PLAN_MODEL, '--effort', PLAN_EFFORT, '--output-format', 'text', '--no-session-persistence', '--disable-slash-commands'],
      { cwd: tmpdir(), shell: true, stdio: ['pipe', 'pipe', 'ignore'] })
    let out = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* already gone */ } resolve(null) }, timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.on('error', () => { clearTimeout(timer); resolve(null) })
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? out : null) })
    child.stdin.on('error', () => { /* the CLI exited before reading */ })
    child.stdin.end(prompt)
  })
}

const clip = (v, n) => String(v ?? '').slice(0, n)

const tablesText = (schema) => Object.entries(schema && typeof schema === 'object' ? schema : {})
  .map(([t, cols]) => `${clip(t, 60)}(${(Array.isArray(cols) ? cols : []).slice(0, 60).map(([c, k]) => `${clip(c, 60)} ${clip(k, 40)}`).join(', ')})`).join('\n')
const notesText = (meanings) => Object.entries(meanings && typeof meanings === 'object' ? meanings : {}).slice(0, 40).map(([k, v]) => `${clip(k, 80)}: ${clip(v, 200)}`).join('\n')

export function buildPrompt({ schema, meanings, analyticsSchema, analyticsMeanings, bigquery, history, question }) {
  const tables = tablesText(schema)
  const notes = notesText(meanings)
  const live = bigquery && bigquery.table ? `

BigQuery table (live, last ${Number(bigquery.window_days) || 60} days): ${clip(bigquery.table, 200)}
${tablesText({ events: bigquery.columns })}
${notesText(bigquery.meanings)}` : ''
  const archive = analyticsSchema && Object.keys(analyticsSchema).length ? `

Archive table (SQLite, older history, up to the last sync):
${tablesText(analyticsSchema)}
${notesText(analyticsMeanings)}` : ''
  const analytics = live + archive
  const earlier = (Array.isArray(history) ? history : []).slice(-20).map((h, i) => `${i + 1}. ${clip(h?.question, 500)} -> ${clip(JSON.stringify(h?.plan ?? {}), 1500)}`).join('\n')
  return `${INSTRUCTIONS}\n\nTables:\n${tables}\n\nColumn meanings:\n${notes}${analytics}\n\nEarlier questions:\n${earlier || '(none)'}\n\nQuestion: ${clip(question, 1000)}\n`.slice(0, MAX_PROMPT)
}

/** The plan object the CLI answered with, or { error } when it is unreachable or answered badly. */
export async function planQuestion(args, ask = askClaude) {
  if (args?.mode === 'answer') return answerQuestion(args, ask)
  const raw = await ask(buildPrompt(args || {}))
  if (raw == null) return { error: 'The Claude CLI did not answer (not installed, not logged in, or over 20 seconds).' }
  const json = /\{[\s\S]*\}/.exec(String(raw))
  if (!json) return { error: 'The planner did not answer with a plan.' }
  try {
    const plan = JSON.parse(json[0])
    return plan && typeof plan === 'object' && !Array.isArray(plan) ? { plan } : { error: 'The planner did not answer with a plan.' }
  } catch { return { error: 'The planner did not answer with a plan.' } }
}

const ANSWER_INSTRUCTIONS = `You write the answer to one question about the Playwork licensing data, in plain English, from the result below.
Reply with the answer only: one to three short sentences, Markdown allowed (a short list when naming several items). Start with the count or the fact asked (for example "3 balls start with 2: ..."). Say when the result is only the first rows of more. Never invent values that are not in the result. Values shown as <masked> are hidden on purpose: do not guess them.`

export function buildAnswerPrompt({ question, columns, rows, row_count }) {
  const shown = (Array.isArray(rows) ? rows : []).slice(0, 50)
  const head = (Array.isArray(columns) ? columns : []).slice(0, 40).map((c) => clip(c, 60))
  const lines = shown.map((r) => (Array.isArray(r) ? r : []).slice(0, 40).map((v) => clip(v, 200)).join(' | '))
  const total = Number(row_count) || shown.length
  return [ANSWER_INSTRUCTIONS, '', `Question: ${clip(question, 1000)}`, `Rows in the full result: ${total}; rows shown below: ${shown.length}`, '', head.join(' | '), ...lines, ''].join(String.fromCharCode(10)).slice(0, MAX_PROMPT)
}

/** { text } with the short natural answer, or { error } (the page then keeps the worker's own sentence). */
export async function answerQuestion(args, ask = askClaude) {
  const raw = await ask(buildAnswerPrompt(args || {}))
  const text = raw == null ? '' : String(raw).trim()
  return text ? { text: text.slice(0, 1500) } : { error: 'The Claude CLI did not answer.' }
}
