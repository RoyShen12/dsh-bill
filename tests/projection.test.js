/**
 * The per-turn projection must not double-count, must not lose turns, and must
 * refuse config that would silently produce an empty report.
 *
 * The fold is where a wrong number is invisible: a step reports usage twice by
 * design, so an implementation that simply adds every sample looks right on a
 * hand-written log and doubles the real bill on a real one.
 *
 * Run: node tests/projection.test.js
 */
import plugin, { Config } from '../lib/index.js'
import { billTurnsProjection as unit, createProjections, usageOfEvent } from '../lib/projection.js'
import { mergeOverrides } from '../lib/pricing.js'

let failed = 0
function assert(cond, msg) {
  if (cond) console.log('  ok -', msg)
  else { failed++; console.error('  FAIL -', msg) }
}

let seq = 0
const event = (type, data, time = 1_770_000_000_000) => ({ type, seq: seq++, time, data })
const usage = (input, output, read = 0, write = 0) => ({
  inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write,
})
const fold = (events) => events.reduce((state, ev) => unit.apply(state, ev), unit.init())

const HEADER = event('request/header', {
  header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } },
  reason: 'initial',
})

console.log('a step that reports usage twice is counted once')
// The live stream emits a usage chunk, then the finalized message repeats it.
const doubled = fold([
  HEADER,
  event('turn/start', { turn: 0 }),
  event('assistant/chunk', { turn: 0, step: 0, chunk: { type: 'usage', usage: usage(1000, 200) } }),
  event('assistant/message', { turn: 0, step: 0, message: {}, usage: usage(1000, 200) }),
])
assert(doubled.totals.calls === 1, 'one call, not two (got ' + doubled.totals.calls + ')')
assert(doubled.totals.inputTokens === 1000, 'input counted once (got ' + doubled.totals.inputTokens + ')')
assert(doubled.turns.length === 1 && doubled.turns[0].inputTokens === 1000, 'the turn row is not doubled')

console.log('a corrected repeat replaces the earlier sample')
// The chunk reports what had streamed so far; the message reports the truth.
const corrected = fold([
  HEADER,
  event('assistant/chunk', { turn: 0, step: 0, chunk: { type: 'usage', usage: usage(1000, 120) } }),
  event('assistant/message', { turn: 0, step: 0, message: {}, usage: usage(1000, 340) }),
])
assert(corrected.totals.outputTokens === 340, 'the later report wins (got ' + corrected.totals.outputTokens + ')')

console.log('steps accumulate within a turn, turns stay apart')
const multi = fold([
  HEADER,
  event('assistant/message', { turn: 0, step: 0, message: {}, usage: usage(1000, 100) }),
  event('assistant/message', { turn: 0, step: 1, message: {}, usage: usage(2000, 200) }),
  event('assistant/message', { turn: 1, step: 0, message: {}, usage: usage(500, 50) }),
])
assert(multi.turns.length === 2, 'two turn rows (got ' + multi.turns.length + ')')
assert(multi.turns[0].inputTokens === 3000, 'turn 0 sums its two steps (got ' + multi.turns[0].inputTokens + ')')
assert(multi.turns[0].calls === 2, 'turn 0 counts two calls (got ' + multi.turns[0].calls + ')')
assert(multi.turns[1].inputTokens === 500, 'turn 1 is untouched by turn 0')
assert(multi.totals.calls === 3, 'three calls in total (got ' + multi.totals.calls + ')')

console.log('an uninteresting event returns the same state reference')
// The framework treats an unchanged reference as "nothing to do" — this is
// what keeps the unit free on the chunks that make up most of a log.
const before = multi
const after = unit.apply(before, event('assistant/chunk', {
  turn: 1, step: 0, chunk: { type: 'text-delta', text: 'hello' },
}))
assert(after === before, 'a text chunk changes nothing')
assert(unit.apply(before, event('tool/call', { turn: 1, step: 0, callId: 'c1', name: 'bash', arguments: '{}' })) === before,
  'a tool call changes nothing')

console.log('the route comes from the header, and the message overrides it')
assert(multi.turns[0].model === 'deepseek-chat', 'header model reached the row')
const rerouted = unit.apply(multi, event('assistant/message', {
  turn: 2, step: 0, message: { source: { provider: 'openai', model: 'gpt-5' } }, usage: usage(10, 10),
}))
assert(rerouted.turns[2].model === 'gpt-5', 'the message names its own route (got ' + rerouted.turns[2].model + ')')

console.log('the view is a whole value the wire accepts')
const value = unit.schema.parse(unit.view(multi))
assert(value.calls === 3, 'view carries the call count')
assert(value.turns.length === 2, 'view carries the turn rows')
assert(typeof value.totalUsd === 'number', 'view carries a total')
// A row either carries a price or reports null — never a confident 0 for a
// model no catalogue lists. deepseek-chat is a built-in override, so it prices
// without any catalogue fetch.
assert(value.turns.every((row) => row.usd === null || typeof row.usd === 'number'), 'each row prices or reports null')
assert(value.priced === true && value.totalUsd > 0, 'a known model prices (got ' + value.totalUsd + ')')

console.log('the unit carries the DSH 0.1.7 registry shape too')
// 0.1.7 pushes a value to the browser only for a unit with `wire`, and parses
// a checkpointed row through `stateSchema` before resuming from it. Missing
// either, the per-turn line silently never renders.
assert(unit.wire?.viewSchema.parse(unit.wire.view(multi)).calls === 3, 'wire.view is the same whole value')
assert(unit.wire?.summary === false, 'the per-turn ledger is excluded from Session list summaries')
const roundTripped = JSON.parse(JSON.stringify(multi))
assert(unit.stateSchema.parse(roundTripped) === roundTripped, 'a checkpointed state parses back')
let rejected = false
try { unit.stateSchema.parse({ turns: 'nope' }) } catch { rejected = true }
assert(rejected, 'a malformed checkpoint is refused, so the host refolds from init')

console.log('one-hour cache writes are carried through the fold and priced')
mergeOverrides({ 'ttl-test-model': { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 5 } })
const TTL_HEADER = event('request/header', { header: { config: { provider: 'anthropic', model: 'ttl-test-model' } }, reason: 'initial' })
const withSplit = (long) => ({ ...usage(0, 0, 0, 1_000_000), ...(long === undefined ? {} : { cacheWrite1hTokens: long }) })
const shortFold = unit.view(fold([TTL_HEADER, event('assistant/message', { turn: 0, step: 0, message: {}, usage: withSplit(undefined) })]))
const longFold = fold([
  TTL_HEADER,
  // The streamed chunk under-reports the split; the finalized message corrects it.
  event('assistant/chunk', { turn: 0, step: 0, chunk: { type: 'usage', usage: withSplit(100_000) } }),
  event('assistant/message', { turn: 0, step: 0, message: {}, usage: withSplit(1_000_000) }),
])
const longView = unit.view(longFold)
assert(longFold.totals.cacheWrite1hTokens === 1_000_000, 'a corrected repeat replaces the split too (got ' + longFold.totals.cacheWrite1hTokens + ')')
assert(longView.turns[0].cacheWrite1hTokens === 1_000_000 && longView.cacheWrite1hTokens === 1_000_000, 'the split reaches the row and the totals')
assert(longView.totalUsd > shortFold.totalUsd, 'one-hour writes cost more than the same writes at five minutes (' + longView.totalUsd + ' > ' + shortFold.totalUsd + ')')
assert(shortFold.cacheWrite1hTokens === 0, 'a route without the split reports none')
mergeOverrides(undefined)

console.log('an unknown model reports unpriced rather than free')
const unknown = fold([
  event('request/header', { header: { config: { provider: 'x', model: 'no-such-model-xyz' } }, reason: 'initial' }),
  event('assistant/message', { turn: 0, step: 0, message: {}, usage: usage(1000, 100) }),
])
const unknownView = unit.view(unknown)
assert(unknownView.turns[0].usd === null, 'the row is null, not 0')
assert(unknownView.priced === false, 'the whole value is flagged unpriced')

console.log('group calls reconcile by response ID without double counting')
let ledgerEpoch = 0
const ledger = new Map()
const matched = []
const custom = createProjections(
  (record) => ({ usd: record.model === 'group/auto' ? 99 : record.inputTokens / 1000, peak: false, displayName: record.model }),
  (query) => { matched.push(query); return ledger.get(query.clientResponseId) ?? null },
  () => ledgerEpoch,
).billTurnsProjection
const groupHeader = event('request/header', { header: { config: { provider: 'magpie', model: 'group/auto' } } })
const groupChunk = event('assistant/chunk', { turn: 0, step: 0, chunk: { type: 'usage', usage: usage(100, 1) } })
const groupMessage = event('assistant/message', { turn: 0, step: 0, message: { source: {
  provider: 'magpie', model: 'group/auto', replayState: { response: { kind: 'pi-ai', version: 2, responseId: 'resp-1' } },
} }, usage: usage(100, 1) })
const secondMessage = event('assistant/message', { turn: 0, step: 1, message: { source: {
  provider: 'other', model: 'known',
} }, usage: usage(200, 1) })
const groupState = [groupHeader, groupChunk, groupMessage, secondMessage].reduce(custom.apply, custom.init({ id: 'sess-1' }))
let groupView = custom.view(groupState)
assert(groupView.calls === 2 && groupView.turns[0].calls === 2, 'chunk and message are one attempt')
assert(groupView.turns[0].usd === null && groupView.pending && groupView.totalUsd === 0.2,
  'unmatched group has no fabricated price; known calls remain in partial total')
assert(matched[0].clientResponseId === 'resp-1' && matched[0].sessionId === 'sess-1' && matched[0].requestedModel === 'group/auto',
  'resolver receives exact response, session and requested route')
ledger.set('resp-1', { usd: 0.3, model: 'vendor/actual' })
ledgerEpoch++
groupView = custom.view(groupState)
assert(groupView.turns[0].usd === 0.5 && groupView.totalUsd === 0.5 && groupView.priced, 'ledger replaces only the matched call and refreshes the cached row')
assert(groupView.turns[0].attempts[0].requestedModel === 'group/auto' && groupView.turns[0].attempts[0].actualModel === 'vendor/actual',
  'wire exposes requested and actual identities')
const idless = [groupHeader, event('assistant/message', { turn: 1, step: 0, message: {}, usage: usage(50, 1) })]
  .reduce(custom.apply, custom.init({ id: 'idless' }))
assert(custom.view(idless).turns[0].usd === null, 'a historical group call without response ID stays pending')
const noLedger = createProjections(() => ({ usd: 7, displayName: 'other group' })).billTurnsProjection
const noLedgerState = [groupHeader, groupMessage].reduce(noLedger.apply, noLedger.init())
assert(noLedger.view(noLedgerState).totalUsd === 7, 'a group route falls back to the catalog when reconciliation is disabled')
const metadataOnly = custom.apply(custom.apply(custom.apply(custom.init({ id: 'sess-2' }), groupHeader), groupChunk),
  { ...groupMessage, data: { ...groupMessage.data, usage: undefined } })
assert(metadataOnly.turns[0].calls === 1 && metadataOnly.turns[0].attempts[0].clientResponseId === 'resp-1',
  'a final message without usage still supplies the identity')
const inheritedState = [groupHeader, groupChunk, groupMessage, secondMessage].reduce(custom.apply,
  custom.init({ id: 'fork' }, groupMessage.seq + 1))
assert(inheritedState.totals.calls === 1 && inheritedState.turns[0].attempts[0].model === 'known',
  'a fork excludes inherited billing but retains inherited route headers')

console.log('DSH 0.3 embeds attempt streams in settlement events')
// DSH 0.3 no longer logs top-level assistant/chunk events: the compact stream
// (including its raw usage chunk) rides on assistant/message or
// assistant/attempt. `usageOfEvent` reads both shapes, preferring data.usage.
const streamedUsage = [
  { type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['hello'] },
  { type: 'chunk', time: 2, chunk: { type: 'usage', usage: usage(100, 20) } },
  { type: 'chunk', time: 3, chunk: { type: 'finish', reason: { kind: 'stop' } } },
]
const streamedMessage = event('assistant/message', {
  turn: 0, step: 0,
  message: { source: { provider: 'deepseek-official', model: 'deepseek-chat' } },
  stream: streamedUsage,
})
assert(usageOfEvent(streamedMessage)?.outputTokens === 20, 'usage is read from the embedded stream')
const fromStream = fold([HEADER, streamedMessage])
assert(fromStream.totals.calls === 1 && fromStream.totals.outputTokens === 20,
  'a message without data.usage still bills its embedded usage')
const attemptUsage = [
  { type: 'chunk', time: 1, chunk: { type: 'usage', usage: usage(40, 5) } },
]
const fromAttempt = fold([
  HEADER,
  event('assistant/attempt', { turn: 0, step: 0, stream: attemptUsage }),
])
assert(fromAttempt.totals.calls === 1 && fromAttempt.totals.inputTokens === 40,
  'a failed attempt settles its embedded usage')

console.log('a retried attempt is a new billable attempt for the same step')
const retried = fold([
  HEADER,
  event('assistant/attempt', { turn: 0, step: 0, stream: attemptUsage }),
  event('llm/retry-started', { turn: 0, step: 0 }),
  event('assistant/message', { turn: 0, step: 0, message: {}, usage: usage(120, 30) }),
])
assert(retried.totals.calls === 2 && retried.totals.inputTokens === 160 && retried.totals.outputTokens === 35,
  'the retry adds to the turn instead of replacing the failed attempt')
assert(retried.turns.length === 1 && retried.turns[0].calls === 2 && retried.turns[0].attempts.length === 2,
  'both attempts stay in the turn row')
assert(unit.view(retried).settled?.step === 0, 'the settled watermark names the newest attempt')

console.log('without a retry boundary the settlement still replaces its attempt')
const replaced = fold([
  HEADER,
  event('assistant/attempt', { turn: 0, step: 0, stream: attemptUsage }),
  event('assistant/message', { turn: 0, step: 0, message: {}, usage: usage(120, 30) }),
])
assert(replaced.totals.calls === 1 && replaced.totals.inputTokens === 120,
  'a repeated step sample replaces rather than doubles without llm/retry-started')


console.log('repricing is cached on row identity')
// view() runs on every read AND every change, and apply() replaces exactly one
// row per event. Without a cache a 400-turn session reprices 400 rows twice per
// step; the cache is what makes the reused rows free, so its absence is a
// silent performance cliff no other assertion would catch.
const first = unit.view(multi)
const second = unit.view(multi)
assert(first.turns[0] === second.turns[0], 'an unchanged row is the same object across reads')
const grown = unit.apply(multi, event('assistant/message', { turn: 5, step: 0, message: {}, usage: usage(10, 10) }))
const after2 = unit.view(grown)
assert(after2.turns[0] === first.turns[0], 'a change to one turn does not reprice the others')
assert(after2.turns[after2.turns.length - 1] !== first.turns[first.turns.length - 1], 'the changed turn is rebuilt')

console.log('the empty log is a valid value')
const empty = unit.schema.parse(unit.view(unit.init()))
assert(empty.calls === 0 && empty.turns.length === 0, 'empty log yields empty totals')

console.log('config is validated before the fiber starts')
const validate = (input) => Config['~standard'].validate(input)
assert(validate(undefined).value.maxRecords > 0, 'a config-less row gets the default cap')
assert(validate({}).value.maxRecords > 0, 'an empty config gets the default cap')
assert(validate({ maxRecords: 50 }).value.maxRecords === 50, 'an explicit cap passes through')
assert(validate({ maxRecords: 0 }).issues?.[0]?.path?.[0] === 'maxRecords', 'a zero cap is refused, naming the field')
assert(validate({ maxRecords: 'lots' }).issues !== undefined, 'a non-numeric cap is refused')
assert(validate(undefined).value.agentTool === true, 'a config-less row registers the agent tool')
assert(validate({}).value.agentTool === true, 'an empty config registers the agent tool')
assert(validate({ agentTool: false }).value.agentTool === false, 'agentTool: false passes through')
assert(validate({ agentTool: 'no' }).issues?.[0]?.path?.[0] === 'agentTool', 'a non-boolean agentTool is refused, naming the field')
assert(validate({ priceOverrides: { 'my-model': { inputPerM: 1, outputPerM: 2 } } }).issues === undefined,
  'a complete price override passes')
const halfPrice = validate({ priceOverrides: { 'my-model': { inputPerM: 1 } } })
assert(halfPrice.issues?.some((i) => i.path?.join('.') === 'priceOverrides.my-model.outputPerM'),
  'a half-specified override is refused at its exact path')

assert(validate({ rateCurrency: 'USD' }).value.rateCurrency === 'USD', 'a currency code passes through')
assert(validate({ rateCurrency: ' usd ' }).value.rateCurrency === 'USD', 'a lower-case code is normalised')
assert(validate({}).value.rateCurrency === undefined, 'rateCurrency stays unset by default')
for (const bad of ['XYZ', 'US', 'dollars', 840]) {
  assert(validate({ rateCurrency: bad }).issues?.[0]?.path?.[0] === 'rateCurrency',
    'rateCurrency ' + JSON.stringify(bad) + ' is refused, naming the field')
}

console.log('the plugin declares no hard dependency')
assert(Array.isArray(plugin.inject) && plugin.inject.length === 0,
  'inject is empty, so a carrier-less assembly still records (got ' + JSON.stringify(plugin.inject) + ')')
assert(plugin.Config === Config, 'the plugin exposes its schema to the loader')

console.log(failed === 0 ? '\nALL PASSED' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
