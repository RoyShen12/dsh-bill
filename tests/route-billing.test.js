/** End-to-end host capture and Magpie routed-cost reconciliation. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const realTimeout = globalThis.setTimeout
globalThis.setTimeout = (fn, ms, ...args) => realTimeout(fn, ms === 30_000 || ms === 60_000 ? 10 : ms, ...args)
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bill-route-billing-'))
const HOME = path.join(ROOT, 'home')
process.env.DSH_HOME = HOME
process.env[process.platform === 'win32' ? 'TEMP' : 'TMPDIR'] = path.join(ROOT, 'cache')

const { default: plugin } = await import('../lib/index.js')
const MODEL = 'group/smart-gpt'
const FEED = '/v1/magpie/usage/requests'
const cursors = []
let finishHistory
const historyGate = new Promise((resolve) => { finishHistory = resolve })
const row = (id, seq, responseId, sessionId, cost) => ({
  id, seq, origin: 'gateway', agent: 'dsh',
  original_ids: { client_response_id: responseId, session_id: sessionId },
  req: MODEL, provider: 'copilot', model: 'gpt-6.2-sol',
  cost, priced: true, status: 200,
})
const fixture = [
  row('u_match', 1, 'resp-match', 'matched', 2),
  row('u_duplicate1', 2, 'resp-duplicate', 'ambiguous', 3),
  row('u_duplicate2', 3, 'resp-duplicate', 'ambiguous', 4),
]
const savedFetch = globalThis.fetch
const savedInterval = globalThis.setInterval
const disposers = []
const instance = {}
const services = { webServer: { register: (r) => { instance.api = r.handler; return () => {} } } }
const ctx = {
  ...services,
  get: (name) => services[name],
  effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
  on(name, fn) { if (name === 'llm/stream') instance.stream = fn },
  inject(names, apply) { if (names.every((name) => services[name])) apply(ctx) },
}
const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
globalThis.fetch = async (input) => {
  const url = new URL(String(input))
  if (url.pathname === FEED) {
    const cursor = url.searchParams.get('cursor')
    cursors.push(cursor)
    // The initial match is not authoritative until every historical page has
    // arrived: the second page could contain another row with the same ID.
    if (cursor === 'start') {
      return json({ rows: [fixture[0], fixture[1]], deleted: [], next_cursor: 'history-page-2', has_more: true })
    }
    if (cursor === 'history-page-2') {
      await historyGate
      return json({ rows: [fixture[2]], deleted: [], next_cursor: 'history-end', has_more: false })
    }
    return json({ rows: [], deleted: [], next_cursor: cursor, has_more: false })
  }
  if (url.pathname === '/v1/models') return json({ data: [] })
  if (url.hostname.includes('models.dev')) return json({})
  if (url.hostname.includes('openrouter')) return json({ data: [] })
  return json({ rates: { USD: 1 } })
}
// Do not leave real price/feed timers alive in this isolated host.
globalThis.setInterval = () => ({ unref() {} })
try {
  plugin.apply(ctx, { magpieUrl: 'http://mock/v1/models' })
} finally {
  globalThis.setInterval = savedInterval
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check, description, ms = 10000) {
  const until = Date.now() + ms
  let result
  do {
    result = await check()
    if (result) return result
    await delay(25)
  } while (Date.now() < until)
  throw new Error(`timed out waiting for ${description}`)
}
async function ask(sessionId, action = 'session-cost') {
  const body = JSON.stringify({ action, sessionId })
  const req = { on(event, fn) { if (event === 'data') fn(body); if (event === 'end') fn() } }
  let out
  await instance.api(req, { writeHead() {}, end(text) { out = JSON.parse(text) } })
  return out
}
async function streamCall(sessionId, responseId) {
  const chunks = [
    { type: 'text-delta', index: 0, text: 'answer' },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { kind: 'pi-ai', version: 2, responseId } } },
  ]
  const options = { provider: 'magpie', model: MODEL, sessionId, tools: [], messages: [] }
  async function* source() { yield* chunks }
  const delivered = []
  for await (const chunk of instance.stream(options, () => source())) delivered.push(chunk)
  assert.deepEqual(delivered, chunks, 'the wrapper leaves every output chunk unchanged')
}

try {
  assert.equal(typeof instance.stream, 'function', 'the host registers the stream wrapper')
  assert.equal(typeof instance.api, 'function', 'the host registers the billing API')
  assert.equal(cursors.length, 0, 'boot does not request the feed before a group call')
  const idle = await ask(undefined, 'ledger-status')
  assert.equal(idle.state, 'idle')
  assert.equal(idle.pages, 0)
  assert.equal(idle.lastSuccess, null)
  assert.equal(idle.lastDurationMs, null)
  assert.equal(idle.lastError, null)
  assert.equal(cursors.length, 0, 'observing status does not start synchronization')
  await Promise.all([
    streamCall('matched', 'resp-match'),
    streamCall('missing', 'resp-missing'),
    streamCall('ambiguous', 'resp-duplicate'),
  ])
  await waitFor(() => cursors.includes('history-page-2'), 'the staged historical page')
  const rebuilding = await ask(undefined, 'ledger-status')
  assert.equal(rebuilding.state, 'rebuilding')
  assert.equal(rebuilding.pages, 1, 'only completed pages are counted')
  assert.ok(Number.isFinite(rebuilding.lastSuccess) && rebuilding.lastSuccess > 0)
  assert.ok(Number.isFinite(rebuilding.lastDurationMs) && rebuilding.lastDurationMs >= 0)
  assert.equal(rebuilding.lastError, null)
  const partial = await ask('matched')
  assert.equal(partial.calls, 1)
  assert.equal(partial.priced, false, 'a match on a partial historical scan stays pending')
  assert.equal(partial.totalUsd, 0)
  finishHistory()
  const matched = await waitFor(async () => {
    const bill = await ask('matched')
    return bill.byModel?.find((item) => item.model === MODEL && item.actualModel === 'gpt-6.2-sol' && item.usd === 2) && bill
  }, 'the exact response to acquire the routed cost')
  const ready = await ask(undefined, 'ledger-status')
  assert.ok(['ready', 'syncing'].includes(ready.state), 'completed history reports ready or an active incremental sync')
  assert.ok(ready.pages >= 2)
  assert.ok(Number.isFinite(ready.lastSuccess) && ready.lastSuccess >= rebuilding.lastSuccess)
  assert.ok(Number.isFinite(ready.lastDurationMs) && ready.lastDurationMs >= 0)
  assert.equal(ready.lastError, null)
  assert.equal(matched.calls, 1)
  assert.equal(matched.totalUsd, 2)
  assert.equal(matched.priced, true)
  const matchedRow = matched.byModel.find((item) => item.model === MODEL && item.actualModel === 'gpt-6.2-sol')
  assert.equal(matchedRow.usd, 2, 'the requested group has the served model’s exact cost')
  assert.equal(matchedRow.priced, true)
  const matchedGroup = matched.groupRoutes?.find((item) => item.model === MODEL)
  assert.equal(matchedGroup?.targets?.length, 1)
  assert.equal(matchedGroup.targets[0].actualProvider, 'copilot')
  assert.equal(matchedGroup.targets[0].actualModel, 'gpt-6.2-sol')
  assert.equal(matchedGroup.targets[0].usd, 2)
  assert.ok(cursors.includes('start'), 'the historical scan starts from the beginning')
  await waitFor(() => cursors.includes('history-end'), 'incremental resume after the full scan')
  assert.equal(cursors.includes('now'), false, 'there is only one authoritative feed')
  await streamCall('matched', 'resp-match')
  const duplicatedClaim = await ask('matched')
  assert.equal(duplicatedClaim.calls, 2)
  assert.equal(duplicatedClaim.priced, false, 'duplicate DSH claims do not reuse one gateway cost')
  assert.equal(duplicatedClaim.totalUsd, 0)

  for (const session of ['missing', 'ambiguous']) {
    const bill = await waitFor(async () => {
      const answer = await ask(session)
      return answer.calls === 1 && answer
    }, `${session} capture`)
    assert.equal(bill.priced, false, `${session} remains unpriced`)
    assert.equal(bill.totalUsd, 0, `${session} contributes no invented cost`)
    assert.equal(bill.byModel.length, 1)
    assert.equal(bill.byModel[0].model, MODEL)
    assert.equal(bill.byModel[0].priced, false)
    assert.equal(bill.byModel[0].usd, 0)
    assert.ok(!bill.byModel[0].actualModel, `${session} has no claimed served model`)
  }
  // A pending routed call must survive ring eviction and a plugin restart while
  // the feed is still scanning. Session logs reconstruct the evicted prefix;
  // the account rollup and the retained suffix must each count it exactly once.
  {
    const home = path.join(ROOT, 'eviction-home')
    const rollupPath = path.join(home, 'dsh-bill', 'rollup.json')
    const recordsPath = path.join(home, 'dsh-bill', 'records.jsonl')
    const evicted = row('u_evict', 10, 'evicted-response', 'eviction-session', 2)
    const retained = row('u_retain', 11, 'retained-response', 'eviction-session', 3)
    const logEvents = []
    const feedChanges = []
    const sessionQuery = {
      async listSessions() { return [] },
      async observeSession() {
        return { events: [...logEvents], inheritedEventCount: 0, [Symbol.dispose]() {} }
      },
    }
    function bootEviction(hostHome = home, failFeed = false) {
      const api = {}
      const cleanup = []
      let release
      const gate = new Promise((resolve) => { release = resolve })
      let requested = false
      let requests = 0
      let inFlightSignal
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname === FEED) {
          requested = true
          requests++
          if (failFeed) throw new Error('private credential must not appear in status')
          if (url.searchParams.get('cursor') === 'start') {
            inFlightSignal = init?.signal
            await gate
            return json({ rows: [evicted, retained], deleted: [], next_cursor: 'eviction-end', has_more: false })
          }
          const change = feedChanges.shift()
          if (change) return json(change)
          return json({ rows: [], deleted: [], next_cursor: url.searchParams.get('cursor'), has_more: false })
        }
        if (url.pathname === '/v1/models') return json({ data: [] })
        if (url.hostname.includes('models.dev')) return json({})
        if (url.hostname.includes('openrouter')) return json({ data: [] })
        return json({ rates: { USD: 1 } })
      }
      const svc = { sessionQuery, webServer: { register(r) { api.handler = r.handler; return () => {} } } }
      const context = {
        ...svc,
        get(name) { return svc[name] },
        effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose) },
        on(name, fn) { if (name === 'llm/stream') api.stream = fn },
        inject(names, fn) { if (names.every((name) => svc[name])) fn(context) },
      }
      const interval = globalThis.setInterval
      globalThis.setInterval = () => ({ unref() {} })
      try { plugin.apply(context, { magpieUrl: 'http://mock/v1/models', dshHome: hostHome, maxRecords: 1 }) }
      finally { globalThis.setInterval = interval }
      return { ...api, release, requested: () => requested, requestCount: () => requests, signal: () => inFlightSignal,
        dispose() { for (const f of cleanup.reverse()) f() } }
    }
    async function query(host, body) {
      const text = JSON.stringify(body)
      const req = { on(event, fn) { if (event === 'data') fn(text); if (event === 'end') fn() } }
      let result
      await host.handler(req, { writeHead() {}, end(text) { result = JSON.parse(text) } })
      return result
    }
    async function makeCall(host, responseId, addLog) {
      const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 }
      const replayState = { response: { kind: 'pi-ai', version: 2, responseId } }
      async function* source() { yield { type: 'usage', usage }; yield { type: 'finish', reason: { kind: 'stop' }, replayState } }
      const options = { provider: 'magpie', model: MODEL, sessionId: 'eviction-session', tools: [], messages: [] }
      for await (const chunk of host.stream(options, () => source())) assert.ok(chunk)
      if (addLog) logEvents.push({ type: 'assistant/message', seq: 1, time: Date.now(), data: {
        turn: 0, step: 0, usage, message: { source: { provider: 'magpie', model: MODEL, replayState } },
      } })
    }
    let host = bootEviction()
    try {
      // Await storeReady before capture, then ensure event time of the evicted
      // call precedes the retained call's start time for log-prefix recovery.
      await query(host, { action: 'dashboard', rangeDays: 0 })
      assert.equal(host.requested(), false, 'no feed read before any group call')
      await makeCall(host, 'evicted-response', true)
      await waitFor(host.requested, 'first group call starts the eviction feed')
      await delay(20)
      await makeCall(host, 'retained-response', false)
      await waitFor(() => {
        if (!fs.existsSync(rollupPath) || !fs.existsSync(recordsPath)) return false
        const r = JSON.parse(fs.readFileSync(rollupPath, 'utf8'))
        return r.pendingRecords?.some((p) => p.responseId === 'evicted-response') && fs.readFileSync(recordsPath, 'utf8').includes('retained-response')
      }, 'evicted pending detail and retained record persisted')
      let global = await query(host, { action: 'dashboard', rangeDays: 0 })
      let scoped = await query(host, { action: 'session-cost', sessionId: 'eviction-session' })
      assert.equal(global.calls, 2, 'pending eviction contributes once globally')
      assert.equal(global.priced, false)
      assert.equal(scoped.calls, 2, 'log prefix and retained suffix count once in session')
      assert.equal(scoped.priced, false)
      const blockedStatus = await query(host, { action: 'ledger-status' })
      assert.equal(blockedStatus.state, 'rebuilding')
      assert.equal(blockedStatus.pages, 0)
      assert.equal(blockedStatus.lastSuccess, null)
      assert.ok(host.signal() && !host.signal().aborted, 'in-flight feed has a live cancellation signal')
      const previousRequests = host.requestCount()
      host.dispose()
      assert.equal(host.signal().aborted, true, 'disposing aborts the blocked history request')
      // This mock intentionally ignores abort while awaiting gate; releasing it
      // checks that a late response is discarded and cannot schedule work.
      host.release()
      await delay(50)
      assert.equal(host.requestCount(), previousRequests, 'late completion does not request another page')
      assert.equal(fs.existsSync(path.join(home, 'dsh-bill', 'magpie-ledger.json')), false,
        'late completion does not persist a checkpoint')
      host = bootEviction()
      await waitFor(host.requested, 'restarted feed read')
      global = await query(host, { action: 'dashboard', rangeDays: 0 })
      scoped = await query(host, { action: 'session-cost', sessionId: 'eviction-session' })
      assert.equal(global.calls, 2, 'restart preserves both calls without a duplicate')
      assert.equal(global.priced, false)
      assert.equal(scoped.calls, 2, 'restart preserves the session count')
      host.release()
      global = await waitFor(async () => {
        const result = await query(host, { action: 'dashboard', rangeDays: 0 })
        return result.calls === 2 && result.priced && result.totalUsd === 5 && result
      }, 'evicted and retained calls promoted after full history')
      assert.equal(global.totalUsd, 5)
      scoped = await query(host, { action: 'session-cost', sessionId: 'eviction-session' })
      assert.equal(scoped.calls, 2, 'promotion does not double-count session calls')
      assert.equal(scoped.totalUsd, 5, 'scoped total agrees with the account total')
      await waitFor(() => {
        const saved = JSON.parse(fs.readFileSync(rollupPath, 'utf8'))
        return saved.calls === 0 && saved.usd === 0 && saved.pendingRecords?.some((r) =>
          r.responseId === 'evicted-response' && r.priced === true && r.usd === 2)
      }, 'priced archived route detail persisted for future correction')
      feedChanges.push({ rows: [{ ...evicted, seq: 12, cost: 4 }], deleted: [], next_cursor: 'corrected', has_more: false })
      await waitFor(async () => {
        const result = await query(host, { action: 'dashboard', rangeDays: 0 })
        return result.calls === 2 && result.totalUsd === 7
      }, 'archived correction changes the account total')
      scoped = await query(host, { action: 'session-cost', sessionId: 'eviction-session' })
      assert.equal(scoped.totalUsd, 7, 'archived correction also reaches the session')
      feedChanges.push({ rows: [], deleted: [{ id: 'u_evict', seq: 13 }], next_cursor: 'deleted', has_more: false })
      await waitFor(async () => {
        const result = await query(host, { action: 'dashboard', rangeDays: 0 })
        return result.calls === 2 && result.totalUsd === 3 && !result.priced
      }, 'an archived deletion removes its cost and leaves the call unpriced')
      feedChanges.push({ rows: [{ ...evicted, seq: 14 }], deleted: [], next_cursor: 'restored', has_more: false })
      await waitFor(async () => {
        const result = await query(host, { action: 'dashboard', rangeDays: 0 })
        return result.calls === 2 && result.priced && result.totalUsd === 5
      }, 'an archived row is restored without a duplicate')
      await waitFor(() => JSON.parse(fs.readFileSync(rollupPath, 'utf8')).pendingRecords?.some((r) =>
        r.responseId === 'evicted-response' && r.usd === 2), 'restored archive detail persisted')
      host.dispose()
      host = bootEviction()
      await waitFor(host.requested, 'second restart feed read')
      global = await query(host, { action: 'dashboard', rangeDays: 0 })
      assert.equal(global.calls, 2, 'promoted rollup remains idempotent on another restart')
      assert.equal(global.totalUsd, 5)
    } finally {
      host.dispose()
      host.release()
    }

    const failedHost = bootEviction(path.join(ROOT, 'failed-feed-home'), true)
    try {
      await makeCall(failedHost, 'evicted-response', false)
      const failed = await waitFor(async () => {
        const status = await query(failedHost, { action: 'ledger-status' })
        return status.state === 'retrying' && status
      }, 'failed feed status')
      assert.equal(failed.pages, 0)
      assert.equal(failed.lastSuccess, null)
      assert.ok(Number.isFinite(failed.lastDurationMs) && failed.lastDurationMs >= 0)
      assert.equal(failed.lastError, 'request failed', 'status omits raw private errors')
      const count = failedHost.requestCount()
      failedHost.dispose()
      await delay(50)
      assert.equal(failedHost.requestCount(), count, 'disposal cancels scheduled retry')
    } finally { failedHost.dispose(); failedHost.release() }

    // Existing records from before response IDs were captured keep their old
    // estimate, visibly unconfirmed, after eviction and after a restart.
    const legacyHome = path.join(ROOT, 'legacy-home')
    const legacyDir = path.join(legacyHome, 'dsh-bill')
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacy = {
      seq: 0, time: Date.now() - 1000, sessionId: 'legacy-session', provider: 'magpie', model: MODEL,
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0,
      usd: 1.25, priced: true,
    }
    fs.writeFileSync(path.join(legacyDir, 'records.jsonl'), JSON.stringify(legacy) + '\n')
    let legacyHost = bootEviction(legacyHome)
    try {
      await waitFor(legacyHost.requested, 'legacy history feed read')
      let global = await query(legacyHost, { action: 'dashboard', rangeDays: 0 })
      assert.equal(global.calls, 1)
      assert.equal(global.totalUsd, 1.25, 'old stored estimate remains in the total')
      assert.equal(global.priced, false, 'old estimate is marked unconfirmed')
      await makeCall(legacyHost, 'retained-response', false)
      const legacyRollup = path.join(legacyDir, 'rollup.json')
      await waitFor(() => {
        if (!fs.existsSync(legacyRollup)) return false
        const saved = JSON.parse(fs.readFileSync(legacyRollup, 'utf8'))
        return saved.pendingRecords?.some((r) => r.sessionId === 'legacy-session' && r.legacyUsd === 1.25)
      }, 'evicted legacy estimate archived')
      global = await query(legacyHost, { action: 'dashboard', rangeDays: 0 })
      assert.equal(global.calls, 2)
      assert.equal(global.totalUsd, 1.25, 'eviction retains the legacy estimate')
      assert.equal(global.priced, false)
      legacyHost.dispose()
      legacyHost.release()
      legacyHost = bootEviction(legacyHome)
      await waitFor(legacyHost.requested, 'restarted legacy feed read')
      global = await query(legacyHost, { action: 'dashboard', rangeDays: 0 })
      assert.equal(global.calls, 2, 'restart counts legacy and retained calls once')
      assert.equal(global.totalUsd, 1.25, 'restart retains the legacy estimate')
      assert.equal(global.priced, false)
    } finally {
      legacyHost.dispose()
      legacyHost.release()
    }
  }
  console.log('route billing host integration passed')
} finally {
  for (const dispose of disposers.reverse()) dispose()
  finishHistory()
  globalThis.fetch = savedFetch
  fs.rmSync(ROOT, { recursive: true, force: true })
}
