/**
 * The `billTurns` session projection: what each turn of one conversation cost.
 *
 * This is the second, independent source of truth in dsh-bill, and it exists
 * because the first one cannot answer per-turn questions. The `llm/stream`
 * capture path sees request CONTENT — which is why attribution lives there and
 * can live nowhere else — but it sees no turn boundaries at all:
 * `GenerateOptions` carries `sessionId` and nothing about the turn or step the
 * loop is running. The durable session log carries the opposite pair: every
 * `turn/start` / `step/end` boundary and the provider's own usage report, and
 * no request body whatsoever.
 *
 * So the split is not duplication, it is the only decomposition available:
 *
 *   - `llm/stream` → global spend, and the content attribution (what the money
 *     was spent ON), for calls made while the plugin was installed.
 *   - this projection → per-session and per-turn spend (WHERE the money went),
 *     for the entire durable log, including everything that predates the
 *     install.
 *
 * Registering it as a projection unit rather than folding the log ourselves
 * buys three things the plugin would otherwise have to build: the framework
 * drives `apply` over every committed event, caches the state per session with
 * a persisted checkpoint keyed on `stateVersion`, and PUSHES the new value to
 * every mounted client. The browser half reads it through `useProjection` and
 * holds no folding code and no polling timer.
 *
 * Contract notes that shape the code below:
 *   - `apply` must be synchronous, pure, and return the SAME state reference
 *     when the event is not ours — an unchanged reference is the framework's
 *     signal to do zero downstream work, and it is what keeps this unit free
 *     on the ~95% of events (tool calls, messages) that carry no usage.
 *   - `state` must be plain JSON, because it is what gets checkpointed.
 *   - `stateVersion` must be bumped whenever the state shape or the fold
 *     semantics change, or stale rows are forward-applied into garbage.
 *
 * @module dsh-bill/projection
 */

import { cacheWrite1hOf, priceRecord, pricingEpoch, roundCost } from './pricing.js'

/** Projection key. Also the string the browser half passes to `useProjection`. */
export const BILL_TURNS_KEY = 'billTurns'

/**
 * Bump on any change to the state shape or the fold. The framework discards
 * persisted rows stamped with a different version instead of resuming from
 * them, so a forgotten bump is a silently corrupt cost history.
 */
// 4: turns carry per-step records and the fork's own-session boundary.
// 5: DSH 0.3 embeds an attempt's stream in `assistant/message` /
//    `assistant/attempt` instead of logging top-level `assistant/chunk`
//    events, and `llm/retry-started` opens a new billable attempt for the same
//    step. Usage is read from both shapes and retried attempts accumulate.
const STATE_VERSION = 5

/**
 * How many turns keep their own row.
 *
 * Token totals stay exact; detailed rows are capped because state is
 * checkpointed per session. Old non-group turns use the existing aggregate
 * fallback price. When group detail is lost the cost total is partial and
 * marked unpriced, since a ledger match requires each original response ID.
 */
const MAX_TURN_ROWS = 400
/** Limit checkpoint growth even for a turn with an exceptionally long loop. */
const MAX_CALL_ROWS = 1024

/** Empty per-turn accumulator. */
const emptyTurn = (turn, time) => ({
  turn,
  time,
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  model: null,
  provider: null,
  attempts: [],
  droppedCalls: false,
})

/** Initial state: a fork excludes the already-billed inherited prefix. */
function init(header, inheritedEventCount = 0) {
  return {
    sessionId: typeof header?.id === 'string' ? header.id : null,
    inheritedEventCount,
    droppedGroup: false,
    /** Route from the newest `request/header`; the fallback for a usage sample. */
    model: null,
    provider: null,
    /** Per-turn rows in turn order, capped at {@link MAX_TURN_ROWS}. */
    turns: [],
    /** Every turn's tokens, including the rows that have aged out. */
    totals: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 },
    /**
     * The newest usage sample: `{ turn, step, tokens }`.
     *
     * Older logs report usage twice — once as a streaming `assistant/chunk`,
     * once on the finalized `assistant/message` — so a repeated sample for the
     * same `turn:step` REPLACES its predecessor: the earlier tokens are
     * subtracted before the new ones go in. DSH 0.3 embeds the stream in the
     * settlement event and opens a new billable attempt for a retried step via
     * `llm/retry-started`, which clears this slot so the next attempt adds
     * instead of replacing.
     *
     * One slot is enough because the session log guarantees that a step's
     * usage reports are adjacent — once a later step opens, a legal log never
     * reports usage for an earlier one again. (This is the same invariant
     * dsh-token-meter's own usage projection relies on.)
     */
    last: null,
  }
}

/**
 * Add (or, with `sign` -1, subtract) the token buckets into `target`.
 *
 * Mutates, and every caller passes a local it has just copied — the state
 * reachable from `state` is never touched, so `apply` stays pure. Written this
 * way because the value form forced `{ ...row, ...addTokens(row, …) }` at each
 * of five call sites: six object allocations per usage event, and an idiom
 * that reads as "merge a computed patch" for what is four additions.
 */
function addTokens(target, tokens, sign) {
  target.inputTokens += sign * tokens.inputTokens
  target.outputTokens += sign * tokens.outputTokens
  target.cacheReadTokens += sign * tokens.cacheReadTokens
  target.cacheWriteTokens += sign * tokens.cacheWriteTokens
  target.cacheWrite1hTokens += sign * tokens.cacheWrite1hTokens
  return target
}

/**
 * The last provider usage chunk embedded in a durable Assistant stream.
 *
 * DSH 0.3 replaced top-level `assistant/chunk` events with compact stream
 * records carried by `assistant/message` and `assistant/attempt`. Usage and
 * finish chunks are never packed, so they remain raw `chunk` records.
 */
function streamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index--) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage' && record.chunk.usage) {
      return record.chunk.usage
    }
  }
  return undefined
}

/**
 * Usage carried by an event, or undefined when it carries none.
 *
 * Older logs report usage on top-level `assistant/chunk` events and then again
 * on the finalized `assistant/message`; DSH 0.3 embeds the stream in the
 * settlement events, where a failed attempt settles as `assistant/attempt`.
 * `assistant/message.data.usage` stays the preferred sample when present.
 */
export function usageOfEvent(event) {
  if (!event || typeof event !== 'object') return undefined
  if (event.type === 'assistant/message') {
    return event.data?.usage ?? streamUsage(event.data?.stream)
  }
  if (event.type === 'assistant/attempt') return streamUsage(event.data?.stream)
  if (event.type === 'assistant/chunk' && event.data?.chunk?.type === 'usage') {
    return event.data.chunk.usage
  }
  return undefined
}

/**
 * Pure transition. Returns `state` itself for every event that is not a route
 * change or a usage report — which is nearly all of them.
 */
function apply(state, event) {
  if (!event || typeof event !== 'object') return state

  // A retried step keeps its turn/step but starts a new billable attempt.
  // Closing the repeat slot here lets the next usage sample add to the turn
  // instead of replacing the attempt that just failed (the same bookkeeping
  // dsh-token-meter uses for `tokenUsage`).
  if (event.type === 'llm/retry-started') {
    if (state.last !== null && state.last.turn === event.data?.turn && state.last.step === event.data?.step) {
      return { ...state, last: null }
    }
    return state
  }

  if (event.type === 'request/header') {
    const config = event.data?.header?.config
    const model = typeof config?.model === 'string' && config.model ? config.model : null
    const provider = typeof config?.provider === 'string' && config.provider ? config.provider : null
    if (model === null && provider === null) return state
    if (model === state.model && provider === state.provider) return state
    return { ...state, model: model ?? state.model, provider: provider ?? state.provider }
  }

  if (Number.isFinite(event.seq) && event.seq < state.inheritedEventCount) return state
  const turn = Number.isFinite(event.data?.turn) ? event.data.turn : -1
  const step = Number.isFinite(event.data?.step) ? event.data.step : -1
  const repeat = state.last !== null && state.last.turn === turn && state.last.step === step
  const usage = usageOfEvent(event)
  // The final message can carry the response ID even when only the preceding
  // chunk carried usage. Retain the chunk's counts and attach that identity.
  if (!usage && !(event.type === 'assistant/message' && repeat)) return state
  const tokens = usage ? {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    cacheWrite1hTokens: cacheWrite1hOf(usage),
  } : state.last.tokens
  // A repeat of the newest sample corrects it rather than adding to it.
  const previous = repeat ? state.last.tokens : null

  // A finalized message names the exact route that produced it; a bare usage
  // chunk does not, and falls back to the header in force.
  const source = event.data?.message?.source
  const model = typeof source?.model === 'string' && source.model ? source.model : state.model
  const provider = typeof source?.provider === 'string' && source.provider ? source.provider : state.provider

  const turns = state.turns.slice()
  let index = turns.length - 1
  while (index >= 0 && turns[index].turn !== turn) index--
  const time = typeof event.time === 'number' ? event.time : 0
  // Fresh copies on both branches, so the adds below mutate nothing the old
  // state can still see.
  const row = index >= 0 ? { ...turns[index] } : emptyTurn(turn, time)
  const totals = { ...state.totals }
  if (previous) {
    addTokens(row, previous, -1)
    addTokens(totals, previous, -1)
  } else {
    row.calls += 1
    totals.calls += 1
  }
  addTokens(row, tokens, 1)
  addTokens(totals, tokens, 1)
  if (model) row.model = model
  if (provider) row.provider = provider

  const attempts = row.attempts.slice()
  const previousAttempt = repeat ? attempts[attempts.length - 1] : null
  const replay = source?.replayState?.response
  const responseId = replay?.kind === 'pi-ai' && typeof replay.responseId === 'string' && replay.responseId
    ? replay.responseId : previousAttempt?.clientResponseId ?? null
  const attempt = {
    step,
    time: previousAttempt?.time ?? time,
    model: model ?? previousAttempt?.model ?? null,
    provider: provider ?? previousAttempt?.provider ?? null,
    clientResponseId: responseId,
    ...tokens,
  }
  if (repeat && previousAttempt?.step === step) attempts[attempts.length - 1] = attempt
  else attempts.push(attempt)
  if (attempts.length > MAX_CALL_ROWS) {
    attempts.splice(0, attempts.length - MAX_CALL_ROWS)
    row.droppedCalls = true
  }
  row.attempts = attempts
  if (index >= 0) turns[index] = row
  else turns.push(row)

  // Drop the oldest rows once the cap is passed; their tokens stay in `totals`.
  const overflow = turns.length - MAX_TURN_ROWS
  let droppedGroup = state.droppedGroup
  if (overflow > 0) {
    const removed = turns.splice(0, overflow)
    droppedGroup ||= removed.some((old) => old.droppedCalls || old.attempts.some((call) => call.model?.startsWith('group/')))
  }

  return { ...state, turns, totals, droppedGroup, last: { turn, step, tokens, responseId } }
}

/**
 * Price a token bucket at the timestamp it was billed at.
 *
 * Pricing lives here, in `view`, rather than in `apply`, for two reasons: the
 * catalogue is loaded asynchronously and would make `apply` impure, and a
 * price correction (a fresh catalogue fetch, an added `priceOverrides` entry)
 * must be able to reach turns that were folded before it arrived. `view` runs
 * on every read, so it always prices against the catalogue as it stands now.
 *
 * The cost is `null`, never 0, for a model no catalogue lists — the browser
 * renders that as "unpriced", which is the honest answer.
 */
function priced(pricer, bucket) {
  const result = pricer.priceRecord({
    model: bucket.model ?? 'unknown',
    time: bucket.time,
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    cacheWriteTokens: bucket.cacheWriteTokens,
    cacheWrite1hTokens: bucket.cacheWrite1hTokens,
  })
  return { usd: result.usd, peak: result.peak, displayName: result.displayName }
}

/**
 * Wire rows already built, keyed by the state row they were built from.
 *
 * `view` runs on every read AND every state change, while `apply` replaces
 * exactly ONE row per usage event and carries the rest across by reference —
 * so without a cache, a 400-turn session reprices 400 rows (three catalogue
 * lookups each) to reflect a change to one of them, twice per step. Keying on
 * row identity turns that into one repricing per event.
 *
 * A WeakMap holds no reference of its own, so rows die with the state that
 * held them. `pricingEpoch` from the catalogue invalidates everything when the
 * rates themselves move — the reason pricing lives in `view` at all.
 */
/** The wire row for one state row, priced at most once per catalogue epoch. */
function wireRow(pricer, row, sessionId) {
  const epoch = pricingEpoch()
  const reconciliationEpoch = pricer.reconciliationEpoch?.()
  if (epoch !== pricer.priceCacheEpoch || reconciliationEpoch !== pricer.reconciliationCacheEpoch) {
    pricer.priceCache = new WeakMap()
    pricer.priceCacheEpoch = epoch
    pricer.reconciliationCacheEpoch = reconciliationEpoch
  }
  // A resolver without a revision may change between reads; never memoize it.
  const cacheable = !pricer.resolveCall || !!pricer.reconciliationEpoch
  const hit = cacheable ? pricer.priceCache.get(row) : undefined
  if (hit !== undefined) return hit
  let knownUsd = 0
  let pending = row.droppedCalls
  let lastCost = null
  const attempts = row.attempts.map((attempt) => {
    const group = !!pricer.resolveCall && attempt.model?.startsWith('group/')
    const matched = group && attempt.clientResponseId
      ? pricer.resolveCall({ clientResponseId: attempt.clientResponseId, sessionId, requestedModel: attempt.model })
      : null
    const cost = group
      ? { usd: Number.isFinite(matched?.usd) ? matched.usd : null, peak: null, displayName: null }
      : priced(pricer, attempt)
    lastCost = cost
    if (cost.usd === null) pending = true
    else knownUsd += cost.usd
    return {
      step: attempt.step,
      requestedModel: attempt.model,
      actualModel: group && matched?.model ? matched.model : null,
      clientResponseId: attempt.clientResponseId,
      usd: cost.usd,
    }
  })
  const built = {
    turn: row.turn,
    time: row.time,
    calls: row.calls,
    model: row.model,
    provider: row.provider,
    displayName: lastCost?.displayName ?? null,
    peak: lastCost?.peak ?? null,
    usd: pending ? null : roundCost(knownUsd),
    knownUsd: roundCost(knownUsd),
    pending,
    droppedCalls: row.droppedCalls,
    attempts,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    cacheWrite1hTokens: row.cacheWrite1hTokens,
  }
  if (cacheable) pricer.priceCache.set(row, built)
  return built
}

/** State → the whole value the browser reads. */
function view(pricer, state) {
  // The session total is the sum of its turns rather than one call priced on
  // the aggregate: the rate card is time-dependent (DeepSeek's peak windows),
  // so a session spanning a window boundary must be priced turn by turn.
  // `held` accumulates in the same pass — it is the same four buckets over the
  // same rows, and splitting it out only invited the two loops to drift.
  const turns = []
  const held = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 }
  let totalUsd = 0
  let allPriced = state.turns.length > 0
  for (const source of state.turns) {
    const row = wireRow(pricer, source, state.sessionId)
    turns.push(row)
    if (row.usd === null) allPriced = false
    totalUsd += row.knownUsd
    held.calls += row.calls
    addTokens(held, row, 1)
  }
  // Turns that aged out of the row list are still in `totals`. They are priced
  // as one bucket at the oldest surviving row's timestamp — the detail needed
  // to do better went with the rows, and leaving them out would make a long
  // session's total silently shrink as it grows. The cap is only ever passed
  // once rows exist, so there is always a row to date the remainder by.
  if (state.totals.calls > held.calls && turns.length > 0) {
    const model = turns[0].model ?? state.model
    const rest = pricer.resolveCall && (state.droppedGroup || model?.startsWith('group/')) ? null : priced(pricer, {
      model,
      time: turns[0].time,
      ...addTokens({ ...state.totals }, held, -1),
    })
    if (rest?.usd == null) allPriced = false
    else totalUsd += rest.usd
  }
  return {
    turns,
    calls: state.totals.calls,
    inputTokens: state.totals.inputTokens,
    outputTokens: state.totals.outputTokens,
    cacheReadTokens: state.totals.cacheReadTokens,
    cacheWriteTokens: state.totals.cacheWriteTokens,
    cacheWrite1hTokens: state.totals.cacheWrite1hTokens,
    totalUsd: roundCost(totalUsd),
    priced: allPriced,
    pending: !allPriced && state.totals.calls > 0,
    droppedTurns: state.totals.calls > held.calls,
    /**
     * The newest attempt whose usage has actually landed, as `{ turn, step }`.
     *
     * Derived from `last`, which the fold already maintains — so this adds a
     * field to the VALUE without touching the state, and costs no checkpoint
     * invalidation. The browser needs it because the live estimate arrives over
     * the HTTP feed independently of projection frames: at the instant a step
     * settles the two can arrive in either order, and this is what lets the
     * estimate be refused for a step these totals already include.
     */
    settled: state.last === null ? null : { turn: state.last.turn, step: state.last.step, responseId: state.last.responseId ?? null },
  }
}

/**
 * Standard-Schema-shaped validator for the wire payload.
 *
 * The registry's only use of `schema` is `schema.parse(view(state))`, and its
 * documented job is to stop a malformed (or accidentally async) value from
 * leaving the host. A hand-written check does that job without making zod a
 * dependency of a plugin that has no other use for one — see `hostkit.js` for
 * why a bare import of a host-profile package is not available here.
 */
const schema = {
  parse(value) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.turns)) {
      throw new TypeError('dsh-bill: billTurns view is not a projection value')
    }
    return value
  },
}

/**
 * Validator for a checkpointed state row, which DSH 0.1.7 parses before
 * resuming a fold from it. A row that fails is refolded from `init` instead.
 */
const stateSchema = {
  parse(value) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.turns)
      || !value.totals || typeof value.totals !== 'object') {
      throw new TypeError('dsh-bill: billTurns checkpoint is not a projection state')
    }
    return value
  },
}

/**
 * The unit, ready to hand to `ctx.sessionProjections.register`.
 *
 * DSH 0.3 reads `stateSchema` and pushes a value to the browser only for a unit
 * that declares `wire` — without it the projection still folds host-side but
 * `useProjection('billTurns')` never receives anything. The top-level `schema`
 * and `view` remain as a fallback for older hosts, which ignored `stateSchema`
 * and `wire`. `wire.summary: false` keeps the potentially large per-turn ledger
 * out of Session list summaries (only an opened Session carries it).
 */
function turnsUnit(pricer) {
  const priceView = (state) => view(pricer, state)
  return {
    key: BILL_TURNS_KEY,
    stateVersion: STATE_VERSION,
    schema,
    stateSchema,
    init,
    apply,
    view: priceView,
    wire: { viewSchema: schema, view: priceView, summary: false },
  }
}

/**
 * The per-turn unit, priced through one plugin instance's `priceRecord`.
 *
 * The folds are pure; only `view` prices, so only it — and the memos that
 * keep it cheap — belong to the instance. Two instances in one process with
 * different `priceOverrides` or `rateCurrency` each price their own sessions
 * by their own rate card, and neither's memo serves the other.
 *
 * @param {(rec: object) => object} priceRecord - see pricing.js `createPricing`.
 * @param {(query: {clientResponseId: string, sessionId: string|null, requestedModel: string}) => ({usd: number, model?: string}|null)} [resolveCall]
 *   Synchronous exact-ID lookup into the independently refreshed ledger.
 * @param {() => unknown} [reconciliationEpoch] - changes whenever lookups can differ.
 */
export function createProjections(priceRecord, resolveCall, reconciliationEpoch) {
  const pricer = { priceRecord, resolveCall, reconciliationEpoch, priceCache: new WeakMap(), priceCacheEpoch: -1 }
  return { billTurnsProjection: turnsUnit(pricer) }
}

/** The unit over the module-level pricing, for callers without an instance (the tests). */
export const { billTurnsProjection } = createProjections(priceRecord)
