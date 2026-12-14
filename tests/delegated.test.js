/**
 * Delegated agents are billed under their own session ids, so a conversation's
 * cost has to be assembled from its own records plus every session it
 * delegated, at any depth. These tests boot the plugin with a session-query
 * that carries the parent links and check all four surfaces read from it:
 * `session-cost` (own + a delegated breakdown), `session-subagents` (the dock's
 * headline), `dashboard` with a session id (the conversation's tab) and the
 * `bill_stats` scope string.
 *
 * Run: node tests/delegated.test.js
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = path.join(os.tmpdir(), 'dsh-bill-delegated-test')
fs.rmSync(HOME, { recursive: true, force: true })
process.env.DSH_HOME = HOME
const RECORDS_FILE = path.join(HOME, 'dsh-bill', 'records.jsonl')

const { default: plugin } = await import('../lib/index.js')

let failed = 0
function assert(cond, msg) {
  if (cond) console.log('  ok -', msg)
  else { failed++; console.error('  FAIL -', msg) }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(fn, ms = 10000) {
  const start = Date.now()
  for (;;) {
    const value = fn()
    if (value) return value
    if (Date.now() - start > ms) throw new Error('timed out waiting for a condition')
    await sleep(25)
  }
}

const readRecords = () => {
  if (!fs.existsSync(RECORDS_FILE)) return []
  return fs.readFileSync(RECORDS_FILE, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

/** One usage sample per session, at a distinct time so records stay apart. */
function usage(time, model) {
  return [
    { type: 'request/header', seq: 0, time, data: { header: { config: { model, provider: 'p' } } } },
    {
      type: 'assistant/message', seq: 1, time,
      data: {
        turn: 0, step: 0,
        usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
        message: { source: { provider: 'p', model } },
      },
    },
  ]
}

/**
 * session-query stub: the corpus plus the parent links. `listings` counts
 * listing calls so the lineage cache can be exercised through the route.
 */
function fakeSessionQuery(sessions) {
  const listings = { count: 0 }
  return {
    listings,
    async listSessions() {
      listings.count++
      return sessions.map((s) => ({ header: s.header }))
    },
    async observeSession(id, { signal } = {}) {
      signal?.throwIfAborted()
      const session = sessions.find((s) => s.id === id)
      return { events: session?.events ?? [], [Symbol.dispose]() {} }
    },
  }
}

function boot(sessionQuery, config = {}) {
  const routes = []
  const services = {
    sessionQuery,
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  }
  const ctx = {
    ...services,
    effect: (fn) => fn(),
    get: (name) => services[name],
    on: () => {},
    inject: (names, apply) => { if (names.every((n) => services[n])) apply(ctx) },
  }
  plugin.apply(ctx, config)
  return routes
}

async function ask(handler, body) {
  const req = { on: (e, fn) => { if (e === 'data') fn(JSON.stringify(body)); if (e === 'end') fn() } }
  let out = null
  await handler(req, { writeHead() {}, end(text) { out = JSON.parse(text) } })
  return out
}

// ── the tree: a conversation, a subagent, and a subagent of that subagent ───
const sessions = [
  { id: 'session-p', header: { id: 'session-p' }, events: usage(1000, 'm-main') },
  { id: 'c1', header: { id: 'c1', parentSession: 'session-p', origin: 'subagent', delegationDepth: 1 }, events: usage(2000, 'm-sub') },
  { id: 'g1', header: { id: 'g1', parentSession: 'c1', origin: 'subagent', delegationDepth: 2 }, events: usage(3000, 'm-nested') },
  // A side conversation, a rewind child, and a historical ordinary fork all
  // carry parentSession but are not delegated subagents.
  { id: 'side', header: { id: 'side', parentSession: 'session-p', origin: 'side' }, events: usage(4500, 'm-side') },
  { id: 'rewind', header: { id: 'rewind', parentSession: 'session-p', origin: 'rewind' }, events: usage(5000, 'm-rewind') },
  { id: 'fork', header: { id: 'fork', parentSession: 'session-p' }, events: usage(5500, 'm-fork') },
  { id: 'other', header: { id: 'other' }, events: usage(4000, 'm-other') },
]

console.log('delegated sessions')
{
  const sq = fakeSessionQuery(sessions)
  const routes = boot(sq)
  const api = routes.find((r) => r.path === '/dsh-bill/api')
  assert(api !== undefined, 'the API route is mounted')

  // Backfill seeds the ring with one record per session; the tree is read from
  // these headers, so nothing else is needed to exercise the join.
  await waitFor(() => (readRecords().length >= sessions.length ? true : null))

  const own = await ask(api.handler, { action: 'session-cost', sessionId: 'session-p' })
  assert(own.calls === 1, `session-cost reports this session's own calls only (got ${own.calls})`)
  assert(own.subagents.sessions === 2, `both delegated sessions are found (got ${own.subagents.sessions})`)
  assert(own.subagents.calls === 2, `the delegated calls are counted at any depth (got ${own.subagents.calls})`)
  assert(own.subagents.byModel.some((row) => row.model === 'm-nested'), 'the nested subagent\'s model is in the breakdown')
  assert(!own.subagents.byModel.some((row) => row.model === 'm-side' || row.model === 'm-rewind' || row.model === 'm-fork'),
    'side, rewind and fork children with parentSession are not counted as delegated')

  const middle = await ask(api.handler, { action: 'session-cost', sessionId: 'c1' })
  assert(middle.subagents.sessions === 1, 'a subagent\'s own delegates are found too')

  const leaf = await ask(api.handler, { action: 'session-cost', sessionId: 'g1' })
  assert(leaf.subagents.sessions === 0 && leaf.subagents.calls === 0, 'a leaf session has no delegates')

  const unrelated = await ask(api.handler, { action: 'session-cost', sessionId: 'other' })
  assert(unrelated.subagents.sessions === 0, 'another conversation picks up nothing from this tree')

  const headline = await ask(api.handler, { action: 'session-subagents', sessionId: 'session-p' })
  assert(headline.sessions === 2 && headline.calls === 2, 'the dock action answers the delegated count')
  assert(typeof headline.usd === 'number', 'the dock action answers a number, priced or not')

  // All-time: the fixture's timestamps are deliberately tiny (epoch-adjacent),
  // so a rolling window would hold none of them.
  const tab = await ask(api.handler, { action: 'dashboard', sessionId: 'session-p', rangeDays: 0 })
  assert(tab.calls === 3, `the conversation's tab folds the delegates in (got ${tab.calls})`)
  assert(tab.subagents && tab.subagents.sessions === 2, 'the tab reports how many sessions it includes')

  const listingsAfter = sq.listings.count
  await ask(api.handler, { action: 'session-subagents', sessionId: 'session-p' })
  assert(sq.listings.count === listingsAfter, 'the header tree is cached between polls')
}

console.log('a host without session-query')
{
  // Older hosts have no lineage to read, so the delegated surfaces must answer
  // empty rather than fail — the plugin's own cost reporting keeps working.
  const routes = boot(undefined)
  const api = routes.find((r) => r.path === '/dsh-bill/api')
  const own = await ask(api.handler, { action: 'session-cost', sessionId: 'session-p' })
  assert(own.subagents && own.subagents.sessions === 0, 'no session-query means no delegated sessions')
  const headline = await ask(api.handler, { action: 'session-subagents', sessionId: 'session-p' })
  assert(headline.sessions === 0 && headline.usd === 0, 'the dock action answers zero')
}

console.log('shared recovery and resumed sessions')
{
  const home = path.join(HOME, 'recovery')
  fs.mkdirSync(path.join(home, 'dsh-bill'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-bill', 'rollup.json'), JSON.stringify({ calls: 1 }))
  const ids = Array.from({ length: 20 }, (_, i) => `child-${i}`)
  const live = new Set()
  const reads = new Map()
  let listings = 0
  let failListing = false
  let active = 0
  let maxActive = 0
  const query = {
    async listSessions() {
      listings++
      await sleep(15)
      if (failListing) throw new Error('listing failure')
      return [{ header: { id: 'root' }, live: false }, ...ids.map((id) => ({ header: { id, parentSession: 'root', origin: 'subagent' }, live: live.has(id) }))]
    },
    async observeSession(id, { signal }) {
      reads.set(id, (reads.get(id) ?? 0) + 1)
      active++
      maxActive = Math.max(maxActive, active)
      try {
        await sleep(15)
        signal.throwIfAborted()
        const events = usage(1000, 'test-model')
        if (live.has(id)) events.push(...usage(2000, 'test-model').map((event) => ({ ...event, data: { ...event.data, turn: 1 } })))
        return { source: live.has(id) ? 'live' : 'prepared', events, [Symbol.dispose]() {} }
      } finally { active-- }
    },
  }
  const api = boot(query, { dshHome: home, magpieUrl: false }).find((r) => r.path === '/dsh-bill/api')
  const [first, second] = await Promise.all([
    ask(api.handler, { action: 'session-subagents', sessionId: 'root' }),
    ask(api.handler, { action: 'session-subagents', sessionId: 'root' }),
  ])
  assert(first.calls === 20 && second.calls === 20, 'concurrent reports recover the same calls')
  assert(listings === 1, `lineage refresh is single-flight (got ${listings})`)
  assert([...reads.values()].every((count) => count === 1), 'concurrent reports share reads by session')
  assert(maxActive <= 8, `all reports share the eight-read limit (got ${maxActive})`)

  const now = Date.now
  try {
    Date.now = () => now() + 31_000
    const cached = await ask(api.handler, { action: 'session-subagents', sessionId: 'root' })
    assert(cached.calls === 20 && reads.get('child-0') === 1, 'prepared samples survive the old 30-second TTL')
    live.add('child-0')
    Date.now = () => now() + 34_000
    const resumed = await ask(api.handler, { action: 'session-subagents', sessionId: 'root' })
    assert(resumed.calls === 21 && reads.get('child-0') === 2, 'a resumed session invalidates prepared samples')
    failListing = true
    Date.now = () => now() + 37_000
    const stale = await ask(api.handler, { action: 'session-subagents', sessionId: 'root' })
    assert(stale.calls === 21 && stale.incomplete && !stale.priced, 'a failed lineage listing keeps the stale tree but marks it incomplete')
    const staleCost = await ask(api.handler, { action: 'session-cost', sessionId: 'root' })
    assert(staleCost.subagents.incomplete && !staleCost.subagents.priced, 'session-cost propagates an incomplete tree')
    const staleDashboard = await ask(api.handler, { action: 'dashboard', sessionId: 'root', rangeDays: 0 })
    assert(staleDashboard.incomplete && !staleDashboard.priced, 'session dashboard propagates an incomplete tree')
  } finally { Date.now = now }
}

console.log('archived history without observation')
{
  const home = path.join(HOME, 'missing-observer')
  fs.mkdirSync(path.join(home, 'dsh-bill'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-bill', 'rollup.json'), JSON.stringify({ calls: 1 }))
  const query = { async listSessions() { return [{ header: { id: 'root' } }] } }
  const api = boot(query, { dshHome: home, magpieUrl: false }).find((r) => r.path === '/dsh-bill/api')
  const answer = await ask(api.handler, { action: 'session-cost', sessionId: 'root' })
  assert(answer.incomplete === true && answer.priced === false, 'archived history without observeSession is incomplete')
}

console.log('unavailable lineage listing')
{
  const query = { listSessions: () => new Promise(() => {}) }
  const api = boot(query, { dshHome: path.join(HOME, 'lineage-timeout'), magpieUrl: false }).find((r) => r.path === '/dsh-bill/api')
  const start = Date.now()
  const keepAlive = setTimeout(() => {}, 8000)
  const answer = await ask(api.handler, { action: 'session-subagents', sessionId: 'root' })
  clearTimeout(keepAlive)
  const elapsed = Date.now() - start
  assert(answer.incomplete && !answer.priced, 'a timed-out initial tree is incomplete')
  assert(elapsed >= 4500 && elapsed < 7500, `lineage timeout bounds the wait (got ${elapsed} ms)`)
}

console.log('cross-report limit and abandoned reads')
{
  const home = path.join(HOME, 'cancellation')
  fs.mkdirSync(path.join(home, 'dsh-bill'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-bill', 'rollup.json'), JSON.stringify({ calls: 1 }))
  const ids = Array.from({ length: 32 }, (_, i) => `leaf-${i}`)
  const reads = new Map()
  const readOrder = []
  let active = 0
  let maxActive = 0
  let failOnce = true
  const query = {
    async listSessions() {
      return ids.map((id, i) => ({ header: { id, parentSession: i < 16 ? 'left' : 'right', origin: 'subagent' } }))
    },
    async observeSession(id, { signal }) {
      reads.set(id, (reads.get(id) ?? 0) + 1)
      readOrder.push(id)
      active++
      maxActive = Math.max(maxActive, active)
      try {
        await sleep(80)
        signal.throwIfAborted()
        if (id === 'leaf-0' && failOnce) { failOnce = false; throw new Error('temporary') }
        return { source: 'prepared', events: usage(1000, 'test-model'), [Symbol.dispose]() {} }
      } finally { active-- }
    },
  }
  const api = boot(query, { dshHome: home, magpieUrl: false }).find((r) => r.path === '/dsh-bill/api')
  const leftRequest = ask(api.handler, { action: 'session-subagents', sessionId: 'left' })
  const rightRequest = ask(api.handler, { action: 'session-subagents', sessionId: 'right' })
  await waitFor(() => active === 8)
  const turnsRequest = ask(api.handler, { action: 'session-turns', sessionId: 'foreground' })
  const [left, right] = await Promise.all([leftRequest, rightRequest])
  await turnsRequest
  assert(readOrder.indexOf('foreground') < 16, 'session turns jump ahead of queued background recovery')
  assert(left.calls === 15 && right.calls === 16, 'a failed read does not stop sibling sessions')
  assert(left.incomplete === true && left.priced === false, 'a failed read marks the delegated total incomplete')
  assert(maxActive <= 8, `independent trees share the eight-read limit (got ${maxActive})`)
  const retry = await ask(api.handler, { action: 'session-subagents', sessionId: 'left' })
  assert(retry.calls === 16 && reads.get('leaf-0') === 2, 'a failed read is retried rather than cached')

  let close
  const req = { on: (e, fn) => { if (e === 'data') fn(JSON.stringify({ action: 'session-cost', sessionId: 'new-leaf' })); if (e === 'end') fn() } }
  const abandoned = api.handler(req, { writableEnded: false, on(e, fn) { if (e === 'close') close = fn }, writeHead() {}, end() {} })
  const survivor = ask(api.handler, { action: 'session-cost', sessionId: 'new-leaf' })
  await waitFor(() => reads.has('new-leaf'))
  close()
  const survivingResult = await survivor
  await abandoned
  assert(survivingResult.calls === 1 && reads.get('new-leaf') === 1, 'one disconnected waiter leaves the shared read alive')

  let closeSolo
  const soloReq = { on: (e, fn) => { if (e === 'data') fn(JSON.stringify({ action: 'session-cost', sessionId: 'solo-leaf' })); if (e === 'end') fn() } }
  const solo = api.handler(soloReq, { writableEnded: false, on(e, fn) { if (e === 'close') closeSolo = fn }, writeHead() {}, end() {} })
  await waitFor(() => reads.has('solo-leaf'))
  closeSolo()
  await solo
  const retriedSolo = await ask(api.handler, { action: 'session-cost', sessionId: 'solo-leaf' })
  assert(retriedSolo.calls === 1 && reads.get('solo-leaf') === 2, `an abandoned read is canceled and the next request retries (calls=${retriedSolo.calls}, reads=${reads.get('solo-leaf')})`)
}

if (failed) {
  console.error(`\n${failed} assertion(s) failed`)
  process.exit(1)
}
console.log('\nall delegated tests passed')
