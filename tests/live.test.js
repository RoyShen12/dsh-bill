/**
 * The live estimate follows DSH 0.3's process-local `agent/assistant-stream`
 * frames, since the durable log no longer carries per-chunk `assistant/chunk`
 * events. It is served over the existing API poll, never enters a persisted
 * total, and clears before the settled call is recorded.
 *
 * Run: node tests/live.test.js
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bill-live-'))
const HOME = path.join(ROOT, 'home')
process.env.DSH_HOME = HOME
process.env[process.platform === 'win32' ? 'TEMP' : 'TMPDIR'] = path.join(ROOT, 'cache')

const { default: plugin } = await import('../lib/index.js')

let failed = 0
function assert(cond, msg) {
  if (cond) console.log('  ok -', msg)
  else { failed++; console.error('  FAIL -', msg) }
}

const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
const savedFetch = globalThis.fetch
const savedInterval = globalThis.setInterval
globalThis.fetch = async (input) => {
  const url = new URL(String(input))
  if (url.hostname.includes('models.dev')) return json({})
  if (url.hostname.includes('openrouter')) return json({ data: [] })
  return json({ rates: { USD: 1, CNY: 1 } })
}
globalThis.setInterval = () => ({ unref() {} })

const MODEL = 'live-test-model'
const listeners = new Map()
const routes = []
const effects = []
const sessionQuery = {
  async listSessions() { return [] },
  async observeSession() {
    return {
      source: 'prepared',
      header: { id: 'live-session' },
      inheritedEventCount: 0,
      events: [],
      cursor: -1,
      [Symbol.dispose]() {},
    }
  },
}
const services = {
  webServer: { register: (route) => { routes.push(route); return () => {} } },
  sessionQuery,
}
const ctx = {
  ...services,
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') effects.push(dispose)
    return dispose
  },
  get(name) { return services[name] },
  on(name, fn) {
    const list = listeners.get(name) ?? []
    list.push(fn)
    listeners.set(name, list)
    return () => {}
  },
  inject(names, apply) { if (names.every((name) => services[name])) apply(ctx) },
}
plugin.apply(ctx, {
  magpieUrl: false,
  priceOverrides: { [MODEL]: { inputPerM: 1, outputPerM: 2 } },
})
globalThis.setInterval = savedInterval

async function ask(body) {
  const req = { on: (event, fn) => { if (event === 'data') fn(JSON.stringify(body)); if (event === 'end') fn() } }
  let out = null
  await routes[0].handler(req, { writeHead() {}, end(text) { out = JSON.parse(text) } })
  return out
}
const emit = (name, payload) => { for (const fn of listeners.get(name) ?? []) fn(payload) }
const frame = (type, attemptId, extra) => ({ type, attemptId, revision: 1, ...extra })
const turnIndex = 0

try {
  assert(routes[0] && routes[0].path === '/dsh-bill/api', 'the API route is mounted')
  assert(routes[0].auth === 'required', 'the route keeps authenticated access')
  assert(listeners.has('agent/assistant-stream'), 'the host listens for live assistant streams')
  assert(listeners.has('llm/stream'), 'the host wraps llm/stream capture')

  // Start a conversation call. Only the wrapper start is needed to bind the
  // route; its gate keeps the call in flight while the live frames arrive.
  let release
  const gate = new Promise((resolve) => { release = resolve })
  async function* source() {
    yield { type: 'text-delta', index: 0, text: 'hello' }
    await gate
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const options = { provider: 'p', model: MODEL, sessionId: 'live-session', messages: [] }
  const stream = listeners.get('llm/stream')[0](options, () => source())
  const consuming = (async () => { for await (const _chunk of stream) { /* drain */ } })()

  const attemptId = 'live-session:1'
  emit('agent/assistant-stream', { agent: { session: { id: 'live-session' } }, frame: frame('start', attemptId, { turn: turnIndex, step: 1 }) })
  emit('agent/assistant-stream', {
    agent: { session: { id: 'live-session' } },
    frame: frame('chunk', attemptId, {
      index: 0, time: 1_770_000_000_000,
      chunk: { type: 'text-delta', index: 0, text: 'x'.repeat(100) },
    }),
  })

  const during = await ask({ action: 'session-cost', sessionId: 'live-session' })
  assert(during.live && during.live.turn === turnIndex && during.live.step === 1, 'session-cost carries the open attempt watermark')
  assert(during.live.provider === options.provider && during.live.model === MODEL, 'live estimates carry the billing route before settlement')
  assert(during.live.outputTokens === 16, `the estimate uses the 64-char quantum (got ${during.live?.outputTokens})`)
  assert(Math.abs(during.live.usd - 0.000032) < 1e-9, `the estimate prices like the settled output row (got ${during.live?.usd})`)
  assert(during.totalUsd === 0, 'the estimate never enters the total')

  const turnsDuring = await ask({ action: 'session-turns', sessionId: 'live-session' })
  assert(turnsDuring.live && turnsDuring.live.outputTokens === 16, 'session-turns carries the same estimate')
  assert(Array.isArray(turnsDuring.turns) && turnsDuring.turns.length === 0, 'the settled per-turn rows stay empty while streaming')

  // A step that has not crossed the publication quantum reports nothing.
  emit('agent/assistant-stream', { agent: { session: { id: 'live-session' } }, frame: frame('end', attemptId, { index: 1, outcome: { kind: 'abandoned' } }) })
  const ended = await ask({ action: 'session-cost', sessionId: 'live-session' })
  assert(ended.live === null, 'the end frame clears the estimate immediately')

  release()
  await consuming
  const settled = await ask({ action: 'session-cost', sessionId: 'live-session' })
  assert(settled.live === null, 'the settled call clears the estimate before recording')
  assert(Math.abs(settled.totalUsd - 0.00005) < 1e-9, `only the settled usage is billed (got ${settled.totalUsd})`)
  assert(Math.abs(settled.totalUsd - 0.000082) > 1e-9, 'the live estimate is not added to the bill')

  // A second attempt verifies the quantum threshold and the unpublished state.
  let releaseSecond
  const secondGate = new Promise((resolve) => { releaseSecond = resolve })
  async function* secondSource() {
    yield { type: 'text-delta', index: 0, text: 'y' }
    await secondGate
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const second = listeners.get('llm/stream')[0](options, () => secondSource())
  const secondConsuming = (async () => { for await (const _chunk of second) { /* drain */ } })()
  const secondId = 'live-session:2'
  emit('agent/assistant-stream', { agent: { session: { id: 'live-session' } }, frame: frame('start', secondId, { turn: 1, step: 0 }) })
  emit('agent/assistant-stream', {
    agent: { session: { id: 'live-session' } },
    frame: frame('chunk', secondId, {
      index: 0, time: 1_770_000_000_000,
      chunk: { type: 'text-delta', index: 0, text: 'z'.repeat(63) },
    }),
  })
  const below = await ask({ action: 'session-cost', sessionId: 'live-session' })
  assert(below.live === null, 'an attempt below the publication quantum reports no estimate')
  emit('agent/assistant-stream', {
    agent: { session: { id: 'live-session' } },
    frame: frame('chunk', secondId, {
      index: 1, time: 1_770_000_000_001,
      chunk: { type: 'text-delta', index: 0, text: 'z' },
    }),
  })
  const at = await ask({ action: 'session-cost', sessionId: 'live-session' })
  assert(at.live && at.live.outputTokens === 16, 'crossing the quantum publishes the estimate')
  releaseSecond()
  await secondConsuming
  const afterSecond = await ask({ action: 'session-cost', sessionId: 'live-session' })
  assert(afterSecond.live === null, 'a call that reports no usage still clears the estimate')

  // Same name and rates, different billing providers: only the report may
  // discard the individual routes in favour of one representative model.
  const domestic = listeners.get('llm/stream')[0]({ ...options, provider: 'deepseek' }, () => source())
  for await (const _chunk of domestic) { /* drain */ }
  const split = await ask({ action: 'session-cost', sessionId: 'live-session' })
  const report = await ask({ action: 'dashboard', sessionId: 'live-session', rangeDays: 0 })
  assert(split.byModel.length === 2 && split.byModel.some((r) => r.provider === 'deepseek'), 'the dock retains both providers for identical models')
  assert(report.byModel.length === 1 && report.totalUsd === split.totalUsd, 'report still merges identical rates without changing the bill')

  // A routed group has no known output price until the gateway ledger settles.
  let releaseGroup
  const groupGate = new Promise((resolve) => { releaseGroup = resolve })
  async function* groupSource() {
    await groupGate
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const groupOptions = { provider: 'magpie', model: 'group/live', sessionId: 'group-session', messages: [] }
  const groupStream = listeners.get('llm/stream')[0](groupOptions, () => groupSource())
  const groupConsuming = (async () => { for await (const _chunk of groupStream) { /* drain */ } })()
  const groupId = 'group-session:1'
  emit('agent/assistant-stream', { agent: { session: { id: 'group-session' } }, frame: frame('start', groupId, { turn: 0, step: 0 }) })
  emit('agent/assistant-stream', {
    agent: { session: { id: 'group-session' } },
    frame: frame('chunk', groupId, {
      index: 0, time: 1_770_000_000_000,
      chunk: { type: 'text-delta', index: 0, text: 'g'.repeat(100) },
    }),
  })
  const groupLive = await ask({ action: 'session-cost', sessionId: 'group-session' })
  assert(groupLive.live && groupLive.live.usd === null, 'a routed group call has no invented live price')
  releaseGroup()
  await groupConsuming

  // Unloading clears session tracking.
  assert(listeners.has('agent/disposed'), 'agent disposal also clears live tracking')
  emit('agent/disposed', { agent: { session: { id: 'live-session' } } })
  assert(effects.length > 0, 'plugin effects are registered')
} finally {
  globalThis.fetch = savedFetch
  fs.rmSync(ROOT, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nALL PASSED' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
