// Host-runner health poller. Pure of server state so it can be unit-tested with a fake fetch.
export const RUNNER_OFFLINE_MESSAGE = "The host-runner is offline. Start it on your PC: Start-ScheduledTask 'Playwork host-runner' or npm run spec:host-runner"

export function createRunnerStatus({ url, fetchFn = fetch, intervalMs = 30000, timeoutMs = 3000, now = () => Date.now() }) {
  // online starts null ("checking") so the UI does not claim offline before the first answer.
  const state = { online: null, lastOkAt: null, lastCheckAt: null, offlineSince: null }
  let failures = 0
  let timer = null

  async function check() {
    let ok = false
    try {
      const res = await fetchFn(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) })
      ok = !!res.ok
    } catch { ok = false }
    const t = now()
    state.lastCheckAt = t
    if (ok) {
      failures = 0
      state.online = true
      state.lastOkAt = t
      state.offlineSince = null
    } else {
      failures += 1
      // One failure is a blip; two in a row mean the runner is really gone.
      if (failures >= 2 && state.online !== false) {
        state.online = false
        state.offlineSince = t
      }
    }
    return snapshot()
  }

  function snapshot() { return { ...state } }
  function start() {
    if (timer) return
    check()
    timer = setInterval(check, intervalMs)
    timer.unref?.()
  }
  function stop() { if (timer) clearInterval(timer); timer = null }
  return { check, snapshot, start, stop, isOffline: () => state.online === false }
}
