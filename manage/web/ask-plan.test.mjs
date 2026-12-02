import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPrompt, planQuestion, PLAN_MODEL, PLAN_EFFORT } from './ask-plan.mjs'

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
