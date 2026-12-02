// Ask planner (WI-4): turns a question into a JSON plan with the Claude CLI. It sees the schema and earlier plans only,
// never rows. Runs on the machine that has the CLI: the host-runner when spec-web is in Docker, else spec-web itself.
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
{"source":"unsupported","why":"...","explanation":""}  anything else.
Rules:
- One statement, no semicolon, no comments, read-only, and put a LIMIT of at most 200 on it.
- Use only the tables and columns listed. Do not invent columns.
- "explanation" is Markdown, at most 400 characters: what you will run and why, about the question and the schema only.
- Questions about analytics, Firebase events or app usage are not available: answer {"source":"unsupported","why":"Analytics and Firebase data are not available here.","explanation":""}.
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

export function buildPrompt({ schema, meanings, history, question }) {
  const tables = Object.entries(schema && typeof schema === 'object' ? schema : {})
    .map(([t, cols]) => `${clip(t, 60)}(${(Array.isArray(cols) ? cols : []).slice(0, 60).map(([c, k]) => `${clip(c, 60)} ${clip(k, 40)}`).join(', ')})`).join('\n')
  const notes = Object.entries(meanings && typeof meanings === 'object' ? meanings : {}).slice(0, 40).map(([k, v]) => `${clip(k, 80)}: ${clip(v, 200)}`).join('\n')
  const earlier = (Array.isArray(history) ? history : []).slice(-20).map((h, i) => `${i + 1}. ${clip(h?.question, 500)} -> ${clip(JSON.stringify(h?.plan ?? {}), 1500)}`).join('\n')
  return `${INSTRUCTIONS}\n\nTables:\n${tables}\n\nColumn meanings:\n${notes}\n\nEarlier questions:\n${earlier || '(none)'}\n\nQuestion: ${clip(question, 1000)}\n`.slice(0, MAX_PROMPT)
}

/** The plan object the CLI answered with, or { error } when it is unreachable or answered badly. */
export async function planQuestion(args, ask = askClaude) {
  const raw = await ask(buildPrompt(args || {}))
  if (raw == null) return { error: 'The Claude CLI did not answer (not installed, not logged in, or over 20 seconds).' }
  const json = /\{[\s\S]*\}/.exec(String(raw))
  if (!json) return { error: 'The planner did not answer with a plan.' }
  try {
    const plan = JSON.parse(json[0])
    return plan && typeof plan === 'object' && !Array.isArray(plan) ? { plan } : { error: 'The planner did not answer with a plan.' }
  } catch { return { error: 'The planner did not answer with a plan.' } }
}
