import assert from 'node:assert/strict'
import { stashPending, materializePending, refreshPending } from '../lib/pending-rollup.js'

const empty = () => ({ calls: 0, usd: 0, priced: true, byModel: {}, byDay: {}, fileSkip: 0 })
const rec = (responseId) => ({
  responseId, sessionId: 's1', provider: 'magpie', model: 'group/smart-gpt',
  time: 1720000000000, inputTokens: 10, outputTokens: 2,
  pricingSource: 'pending', priced: false, usd: null,
})
function fold(r, call) {
  r.calls++
  r.usd += call.usd ?? 0
  if (call.usd === null) r.priced = false
  const key = call.actualModel || call.model
  const model = r.byModel[key] ??= { calls: 0, usd: 0, priced: true }
  model.calls++
  model.usd += call.usd ?? 0
  if (call.usd === null) model.priced = false
  const day = new Date(call.time).toISOString().slice(0, 10)
  const bucket = r.byDay[day] ??= { calls: 0, usd: 0 }
  bucket.calls++
  bucket.usd += call.usd ?? 0
}
const resolved = (original, usd, actualModel = 'gpt-sol') => ({
  ...original, usd, priced: true, actualProvider: 'copilot', actualModel, pricingSource: 'magpie-ledger',
})
const roundTrip = (v) => JSON.parse(JSON.stringify(v))

let state = empty()
const first = rec('response-1')
assert.equal(stashPending(state, first), state, 'eviction appends without copying the aggregate')
first.responseId = 'mutated-by-caller'
assert.equal(state.pendingRecords[0].responseId, 'response-1', 'stored detail is isolated from caller')
stashPending(state, rec('response-2'))
stashPending(state, rec('response-ambiguous'))
stashPending(state, rec(undefined))
state.pendingRecords[3].legacyUsd = 1.25
state.fileSkip = 4
assert.equal(state.calls, 0, 'retained detail is not in the stored aggregate')
let view = materializePending(state, fold)
assert.equal(view.calls, 4)
assert.equal(view.priced, false)
assert.equal(view.byModel['group/smart-gpt'].calls, 4)
assert.equal(Object.values(view.byDay)[0].calls, 4)
assert.equal(state.calls, 0, 'materializing does not modify the stored rollup')

// A resolver can leave the row unchanged when the feed is not authoritative.
assert.equal(refreshPending(state, (r) => r), false)
assert.equal(state.pendingRecords[3].legacyUsd, 1.25)
state = roundTrip(state)
assert.equal(refreshPending(state, (r) => r.responseId === 'response-1' ? resolved(r, 2) : r), true)
assert.equal(state.calls, 0, 'a priced row still stays out of stored aggregates')
assert.equal(state.pendingRecords.length, 4)
assert.equal(state.pendingRecords[0].responseId, 'response-1')
assert.equal(state.pendingRecords[0].usd, 2)
assert.equal(refreshPending(state, (r) => r), false, 'replaying the same data is idempotent')
view = materializePending(state, fold)
assert.equal(view.calls, 4)
assert.equal(view.usd, 2)
assert.equal(view.priced, false)
assert.equal(Object.values(view.byDay)[0].calls, 4)
assert.equal(Object.values(view.byDay)[0].usd, 2)

// On restart exact, corrected and zero prices remain reversible. Missing,
// ambiguous or deleted feed evidence returns a previously priced row to pending.
state = roundTrip(state)
assert.equal(refreshPending(state, (r) => r.responseId === 'response-1' ? resolved(r, 7, 'gpt-next') : r), true)
assert.equal(materializePending(state, fold).usd, 7)
assert.equal(refreshPending(state, (r) => r.responseId === 'response-2' ? resolved(r, 0) : r), true)
view = materializePending(state, fold)
assert.equal(view.calls, 4)
assert.equal(view.usd, 7)
assert.equal(view.byModel['gpt-sol'].priced, true, 'zero is a valid known price')
assert.equal(refreshPending(state, (r) => r.responseId === 'response-1' ? null : r), true)
assert.equal(state.pendingRecords[0].responseId, 'response-1')
assert.equal(state.pendingRecords[0].priced, false)
assert.equal(state.pendingRecords[0].actualModel, null)
assert.equal(materializePending(state, fold).usd, 0)
assert.equal(state.pendingRecords[3].legacyUsd, 1.25)
assert.equal(state.fileSkip, 4)

// A failed refresh never commits earlier updates and never mutates its input.
state = roundTrip(state)
const before = roundTrip(state)
assert.throws(() => refreshPending(state, (r) => {
  if (r.responseId === 'response-2') throw new Error('lookup failed')
  return resolved(r, 3)
}), /lookup failed/)
assert.deepEqual(state, before)
assert.throws(() => refreshPending(state, (r) => ({ ...r, responseId: 'different' })), /response identity/)
assert.deepEqual(state, before)
for (const value of [NaN, Infinity, -1, null, '2']) {
  const candidate = roundTrip(state)
  refreshPending(candidate, (r) => resolved(r, value))
  assert.ok(candidate.pendingRecords.every((r) => !r.priced && r.usd === null))
}
const identical = empty()
stashPending(identical, rec('duplicate'))
stashPending(identical, rec('duplicate'))
assert.equal(materializePending(identical, fold).calls, 2, 'distinct physical evictions stay distinct')
console.log('pending rollup tests passed')
