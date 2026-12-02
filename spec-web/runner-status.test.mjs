import { describe, it, expect } from 'vitest'
import { createRunnerStatus } from './runner-status.mjs'

function make(results) {
  let t = 1000
  const q = [...results]
  const fetchFn = async () => {
    const r = q.shift()
    if (r === 'throw') throw new Error('down')
    return { ok: r !== 'bad' }
  }
  return createRunnerStatus({ url: 'http://x', fetchFn, now: () => (t += 1000) })
}

describe('runner status poller', () => {
  it('starts as checking, then online after one success', async () => {
    const s = make(['ok'])
    expect(s.snapshot().online).toBeNull()
    const r = await s.check()
    expect(r.online).toBe(true)
    expect(r.lastOkAt).toBe(r.lastCheckAt)
  })

  it('stays online after one failure', async () => {
    const s = make(['ok', 'throw'])
    await s.check()
    const r = await s.check()
    expect(r.online).toBe(true)
    expect(s.isOffline()).toBe(false)
  })

  it('goes offline after two failures in a row and records since when', async () => {
    const s = make(['ok', 'throw', 'bad'])
    await s.check(); await s.check()
    const r = await s.check()
    expect(r.online).toBe(false)
    expect(r.offlineSince).toBe(r.lastCheckAt)
    expect(s.isOffline()).toBe(true)
  })

  it('recovers on a single success', async () => {
    const s = make(['throw', 'throw', 'ok'])
    await s.check()
    expect((await s.check()).online).toBe(false)
    const r = await s.check()
    expect(r.online).toBe(true)
    expect(r.offlineSince).toBeNull()
  })
})
