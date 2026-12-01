import assert from 'node:assert/strict'
import { createMagpieLedger, magpieLedgerUrl } from '../lib/magpie-ledger.js'

const base = 'http://localhost:3425/v1/models'
assert.equal(magpieLedgerUrl(base), 'http://localhost:3425/v1/magpie/usage/requests')
assert.equal(magpieLedgerUrl('http://localhost:3425/v1/'), magpieLedgerUrl(base))
assert.equal(magpieLedgerUrl('http://localhost:3425'), magpieLedgerUrl(base))
const row = (id, seq, response, overrides = {}) => ({
  id, seq, origin: 'gateway', original_ids: { client_response_id: response, session_id: 's1' },
  req: 'group/test', provider: 'provider', model: 'actual', priced: true, cost: 0.125, ...overrides,
})
const page = (rows, deleted, next_cursor, has_more = false) => ({ rows, deleted, next_cursor, has_more })
const ok = (body) => ({ ok: true, status: 200, json: async () => body })
const err = (code) => ({ ok: false, status: 410, json: async () => ({ error: { code, message: 'restart' } }) })
const requests = []
const answers = []
const fetch = async (url, init) => {
  requests.push({ url: new URL(url), init })
  const answer = answers.shift()
  if (answer instanceof Error) throw answer
  assert.ok(answer, 'unexpected request')
  return answer
}
const ledger = createMagpieLedger({ url: base, key: 'secret', fetch, limit: 1 })
const query = { clientResponseId: 'resp1', sessionId: 's1', requestedModel: 'group/test' }
assert.equal(ledger.ready(), false)
answers.push(ok(page([row('a', 1, 'resp1')], [], 'c1', true)))
assert.deepEqual(await ledger.syncPage(), { hasMore: true, rebuilding: true, reset: false, changed: false })
assert.equal(ledger.match(query), null)
assert.equal(requests[0].url.searchParams.get('cursor'), 'start')
assert.equal(requests[0].url.searchParams.get('limit'), '1')
assert.equal(requests[0].init.headers.authorization, 'Bearer secret')
assert.ok(requests[0].init.signal instanceof AbortSignal)
// Resume the staged rebuild from a JSON checkpoint.
const resumed = createMagpieLedger({ url: base, fetch, state: JSON.parse(JSON.stringify(ledger.snapshot())) })
answers.push(ok(page([row('b', 2, 'resp2')], [], 'c2')))
assert.equal((await resumed.syncPage()).changed, true)
assert.equal(resumed.ready(), true)
assert.equal(requests[1].url.searchParams.get('cursor'), 'c1')
assert.deepEqual(resumed.match(query), { id: 'a', seq: 1, requestedModel: 'group/test', actualProvider: 'provider', actualModel: 'actual', usd: 0.125, priced: true, cacheWrite1hTokens: 0 })
assert.equal(resumed.lookup(query).status, 'matched')
assert.equal(resumed.lookup(query).match.id, 'a')
assert.deepEqual(resumed.candidates('resp1'), [{ id: 'a', seq: 1 }])
assert.deepEqual(resumed.version('a'), { seq: 1, row: {
  id: 'a', seq: 1, clientResponseId: 'resp1', sessionId: 's1', requestedModel: 'group/test',
  actualProvider: 'provider', actualModel: 'actual', usd: 0.125, priced: true, cacheWrite1hTokens: 0,
} })
assert.equal(resumed.lookup({ ...query, sessionId: 'other' }).status, 'conflict')
assert.equal(resumed.lookup({ ...query, requestedModel: 'group/other' }).status, 'conflict')
assert.equal(resumed.lookup({ ...query, clientResponseId: 'resp' }).status, 'missing')
assert.equal(resumed.match({ ...query, sessionId: 'other' }), null)
assert.equal(resumed.match({ ...query, requestedModel: 'group/other' }), null)
assert.equal(resumed.match({ ...query, clientResponseId: 'resp' }), null)
assert.equal(resumed.match({ ...query, sessionId: undefined }).id, 'a')

// Replacement, unpriced (including cost=0), duplicate replay, tombstone.
answers.push(ok(page([row('a', 3, 'resp1', { priced: false, cost: 0, model: 'other' })], [], 'c3')))
await resumed.syncPage()
assert.deepEqual(resumed.match(query), { id: 'a', seq: 3, requestedModel: 'group/test', actualProvider: 'provider', actualModel: 'other', usd: null, priced: false, cacheWrite1hTokens: 0 })
answers.push(ok(page([row('a', 1, 'resp1')], [], 'c4')))
assert.equal((await resumed.syncPage()).changed, false)
assert.equal(resumed.match(query).priced, false)
answers.push(ok(page([row('a', 9, 'resp1', { priced: false, cost: 0, model: 'other' })], [], 'seq-only')))
assert.equal((await resumed.syncPage()).changed, false)
assert.equal(resumed.match(query).seq, 9)
answers.push(ok(page([], [{ id: 'a', seq: 10 }], 'c5')))
assert.equal((await resumed.syncPage()).changed, true)
assert.equal(resumed.match(query), null)
assert.deepEqual(resumed.version('a'), { seq: 10, row: null })
assert.deepEqual(resumed.candidates('resp1'), [])
assert.equal(resumed.version('never-seen'), null)
answers.push(ok(page([row('a', 3, 'resp1')], [], 'c6')))
await resumed.syncPage()
assert.equal(resumed.match(query), null)

// Same response ID is ambiguous, even if an unlabelled session could fit.
answers.push(ok(page([row('c', 5, 'dup'), row('d', 6, 'dup', { original_ids: { client_response_id: 'dup' } })], [], 'c7')))
await resumed.syncPage()
assert.equal(resumed.lookup({ clientResponseId: 'dup', sessionId: 's1' }).status, 'ambiguous')
assert.equal(resumed.match({ clientResponseId: 'dup', sessionId: 's1' }), null)
assert.equal(resumed.match({ clientResponseId: 'dup', sessionId: 'other' }), null)
// Only gateway response IDs qualify; zero is a valid real price.
answers.push(ok(page([row('e', 7, 'zero', { cost: 0, req: '' }), row('f', 8, 'session', { origin: 'session' })], [], 'c8')))
await resumed.syncPage()
assert.equal(resumed.match({ clientResponseId: 'zero', requestedModel: 'any' }).usd, 0)
assert.equal(resumed.match({ clientResponseId: 'session' }), null)

// HTTP/network/malformed pages leave cursor and rows untouched.
const before = resumed.snapshot()
answers.push(new Error('offline'))
await assert.rejects(resumed.syncPage(), /offline/)
answers.push(ok({ rows: [], deleted: [], next_cursor: 'bad' }))
await assert.rejects(resumed.syncPage(), /invalid Magpie feed page/)
assert.deepEqual(resumed.snapshot(), before)

// Expiry stages a fresh copy. A failed rebuild never exposes stale or partial rows.
answers.push(err('cursor_expired'))
assert.deepEqual(await resumed.syncPage(), { hasMore: true, rebuilding: true, reset: true, changed: false })
assert.equal(resumed.ready(), false)
assert.equal(resumed.match({ clientResponseId: 'zero' }), null)
answers.push(ok(page([row('fresh', 1, 'new')], [], 'r1', true)))
await resumed.syncPage()
assert.equal(resumed.match({ clientResponseId: 'new' }), null)
answers.push(ok(page([], [], 'r2')))
assert.equal((await resumed.syncPage()).changed, true)
assert.equal(resumed.ready(), true)
assert.equal(resumed.match({ clientResponseId: 'new' }).id, 'fresh')
assert.equal(resumed.match({ clientResponseId: 'zero' }), null)
assert.equal(requests.at(-2).url.searchParams.get('cursor'), 'start')

// Client-side filtering sees removals even when an updated row changes route.
const filtered = createMagpieLedger({ url: base, fetch, include: (r) => (!r.agent || r.agent === 'dsh') && r.req?.startsWith('group/') })
answers.push(ok(page([
  row('g', 1, 'filtered', { cache_write_1h: 50, agent: 'dsh', providerAccount: 'private' }),
  row('h', 2, 'skip', { req: 'plain/model' }),
], [], 'f1')))
await filtered.syncPage()
assert.equal(filtered.match({ clientResponseId: 'filtered' }).cacheWrite1hTokens, 50)
assert.equal(filtered.match({ clientResponseId: 'skip' }), null)
assert.equal(filtered.snapshot().rows[0].providerAccount, undefined)
answers.push(ok(page([row('g', 3, 'filtered', { req: 'plain/model' })], [], 'f2')))
await filtered.syncPage()
assert.equal(filtered.match({ clientResponseId: 'filtered' }), null)
assert.deepEqual(filtered.version('g'), { seq: 3, row: null })
assert.deepEqual(filtered.version('h'), { seq: 2, row: null })

// A separate live reader starts at now without consuming the history.
const live = createMagpieLedger({ url: base, fetch, initialCursor: 'now' })
assert.equal(live.ready(), false)
answers.push(ok(page([], [], 'live1')))
assert.equal((await live.syncPage()).changed, false)
assert.equal(live.ready(), true)
assert.equal(requests.at(-1).url.searchParams.get('cursor'), 'now')
answers.push(ok(page([row('live', 20, 'live')], [], 'live2')))
assert.equal((await live.syncPage()).changed, true)
assert.equal(live.match({ clientResponseId: 'live' }).id, 'live')

// A predicate failure cannot partially apply a page or move its checkpoint.
const broken = createMagpieLedger({ url: base, fetch, include: (r) => {
  if (r.id === 'bad') throw new Error('predicate failed')
  return true
} })
const original = broken.snapshot()
answers.push(ok(page([row('good', 1, 'good'), row('bad', 2, 'bad')], [], 'x')))
await assert.rejects(broken.syncPage(), /predicate failed/)
assert.deepEqual(broken.snapshot(), original)

// Disposing the host cancels an outstanding request without changing state.
const lifecycle = new AbortController()
let observedSignal
const waiting = createMagpieLedger({ url: base, signal: lifecycle.signal, fetch: (_url, init) => {
  observedSignal = init.signal
  return new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
  })
} })
const checkpoint = waiting.snapshot()
const inflight = waiting.syncPage()
assert.equal(observedSignal.aborted, false)
const cancellation = new Error('plugin disposed')
lifecycle.abort(cancellation)
await assert.rejects(inflight, (error) => error === cancellation)
assert.equal(observedSignal.aborted, true)
assert.deepEqual(waiting.snapshot(), checkpoint)
await assert.rejects(waiting.syncPage(), (error) => error === cancellation)

// Even a transport that ignores cancellation cannot commit its late result.
const lateController = new AbortController()
let release
const late = createMagpieLedger({ url: base, signal: lateController.signal, fetch: () => new Promise((resolve) => { release = resolve }) })
const lateCheckpoint = late.snapshot()
const lateRequest = late.syncPage()
lateController.abort(cancellation)
release(ok(page([row('late', 1, 'late')], [], 'late1')))
await assert.rejects(lateRequest, (error) => error === cancellation)
assert.deepEqual(late.snapshot(), lateCheckpoint)

console.log('magpie ledger tests passed')
