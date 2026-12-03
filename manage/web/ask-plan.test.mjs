import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPrompt, buildAnswerPrompt, planQuestion, PLAN_MODEL, PLAN_EFFORT } from './ask-plan.mjs'

test('the planner model and effort match the images rewrite call', () => {
  assert.equal(PLAN_MODEL, 'claude-sonnet-5-5')
  assert.equal(PLAN_EFFORT, 'medium')
})

test('the prompt carries the schema, meanings, earlier plans and the question, and no rows', () => {
  const p = buildPrompt({ schema: { sensors: [['id', 'text']] }, meanings: { 'sensors.id': 'a MAC' }, history: [{ question: 'first?', plan: { source: 'db', sql: 'SELECT 1' } }], question: 'and prod?' })
  assert.match(p, /sensors\(id text\)/)
  assert.match(p, /sensors\.id: a MAC/)
  assert.match(p, /1\. first\? -> /)
  assert.match(p, /Question: and prod\?/)
  assert.match(p, /not available/)
})

test('a JSON plan is extracted from the CLI text; bad or missing answers become an error', async () => {
  assert.deepEqual(await planQuestion({ question: 'q' }, async () => 'ok\n{"source":"metrics","hours":3}\n'), { plan: { source: 'metrics', hours: 3 } })
  assert.ok((await planQuestion({ question: 'q' }, async () => 'no plan')).error)
  assert.ok((await planQuestion({ question: 'q' }, async () => '{broken')).error)
  assert.ok((await planQuestion({ question: 'q' }, async () => null)).error)
})

test('the planning prompt asks for only the needed columns', () => {
  assert.match(buildPrompt({ question: 'q' }), /never SELECT \*/)
})

test('the answer prompt carries at most 50 rows and answer mode returns text or an error', async () => {
  const rows = Array.from({ length: 80 }, (_, i) => [`M${i}`])
  const p = buildAnswerPrompt({ question: 'q', columns: ['id'], rows, row_count: 80 })
  assert.match(p, /M49/); assert.doesNotMatch(p, /M50/)
  assert.match(p, /Rows in the full result: 80; rows shown below: 50/)
  assert.deepEqual(await planQuestion({ mode: 'answer', question: 'q', columns: ['id'], rows: [] }, async () => '  3 balls.  '), { text: '3 balls.' })
  assert.ok((await planQuestion({ mode: 'answer', question: 'q' }, async () => null)).error)
})

test('BigQuery and the archive are offered to the planner only when they exist, BigQuery as the default', () => {
  const bigquery = { table: '`p.d.events_*`', columns: [['event_name', 'STRING']], meanings: { table: 'filter _TABLE_SUFFIX' }, window_days: 60 }
  const both = buildPrompt({ bigquery, analyticsSchema: { events: [['event_name', 'TEXT']] }, analyticsMeanings: { 'events.params': 'JSON' }, question: 'q' })
  assert.match(both, /BigQuery table \(live, last 60 days\): `p\.d\.events_\*`\nevents\(event_name STRING\)/)
  assert.match(both, /Archive table \(SQLite, older history, up to the last sync\):\nevents\(event_name TEXT\)/)
  assert.match(both, /"store":"bigquery"[^\n]*default when the question names no period/)
  assert.match(both, /"store":"archive"[^\n]*further than 60 days/)
  const live = buildPrompt({ bigquery, question: 'q' })
  assert.match(live, /BigQuery table \(live/)
  assert.doesNotMatch(live, /Archive table/)
  assert.doesNotMatch(buildPrompt({ question: 'q' }), /BigQuery table \(live|Archive table/)
  assert.match(buildPrompt({ question: 'q' }), /Analytics export not set up yet/)
})
