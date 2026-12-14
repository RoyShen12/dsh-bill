/**
 * Host half of dsh-bill.
 *
 * Captures every model call through the `llm/stream` waterfall, prices it
 * immediately at its own timestamp (via `llm-pricing`: models.dev + OpenRouter
 * catalogues, DeepSeek peak/off-peak schedules, user overrides), keeps a
 * bounded in-memory ring, and persists to `<home>/dsh-bill/records.jsonl`,
 * where the home is the `dshHome` config, else `$DSH_HOME`, else `~/.dsh`
 * (cwd-independent).
 *
 * Two outward surfaces, each optional, each degrading to nothing:
 *
 *   - `POST /dsh-bill/api` on `webServer` — the request path the browser half
 *     asks for whole-history figures over.
 *   - the `billTurns` session projection — per-turn cost, PUSHED to the client
 *     rather than polled (see `./projection.js`).
 *
 * There is no `ctx.connection.rpc` channel: see "carriers" below for why.
 *
 * The action vocabulary:
 *
 *   { action: 'session-cost', sessionId }  → one session's totals + per-model,
 *                                           with its delegated sessions' totals
 *                                           broken out under `subagents`
 *   { action: 'session-subagents', sessionId } → the delegated total alone (the dock)
 *   { action: 'dashboard', rangeDays?, day? } → global KPI / per-model / timeline
 *   { action: 'fx' }                       → effective USD→CNY rate
 *
 * A report window is one of two kinds, and they are deliberately separate:
 * `rangeDays` counts back from now (a ROLLING window — 1 is the last 24 hours),
 * while `day` names a whole CALENDAR day on this host's clock ('today',
 * 'yesterday', or 'YYYY-MM-DD'). They coincide only at midnight, and only a
 * calendar day has an end: yesterday must not include this morning.
 *
 * All monetary values are returned in USD (the pricing basis); the browser
 * converts to the user's chosen display currency with the served fx rate, so
 * switching currencies is instant and identical across every component.
 *
 * Fail-soft contract: this plugin declares NO hard dependency. Recording spend
 * is useful on its own — through the `bill_stats` tool, or simply so the
 * history is there when a UI is next mounted — so a headless assembly with no
 * HTTP carrier keeps the capture path instead of waiting forever for a service
 * it does not need. Persistence goes to the harness home rather than through
 * the DSH `fs` service, which resolves against the workspace: spend is one
 * store per harness home, not one per project.
 *
 * @module dsh-bill
 */

import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { attributeCost, normalizeTo, segmentsOf } from './attribution.js'
import {
  appendFilePrivate, hostkitReady, optionalHostImport, readFileOrNull, resolveDshHome,
  withFileLock, writeFileAtomic,
} from './hostkit.js'
import { createProjections, usageOfEvent } from './projection.js'
import { DEFAULT_MAGPIE_URL, magpieModelsUrl } from './magpie.js'
import { createMagpieLedger } from './magpie-ledger.js'
import { stashPending, materializePending, refreshPending } from './pending-rollup.js'
import { createRouteClaims } from './route-claims.js'
import {
  cacheWrite1hOf, cacheWriteRateOf, createPricing, currencyCode, ensureFxLoaded, getFx, pricingEpoch, roundCost, vendorPeakStateOf, VENDOR_PEAK_FACTOR,
} from './pricing.js'

/** Default in-memory ring cap; `maxRecords` in the plugin config overrides it. */
const DEFAULT_MAX_RECORDS = 20000

/**
 * Default total budget for the one boot-time history import pass. The pass is
 * abortable as a unit, so this bounds how long a fresh install may spend
 * pricing its pre-install history; a warm home spends nothing (every session
 * already has records).
 */
const DEFAULT_BACKFILL_TIMEOUT_MS = 60000

/**
 * How often the lifecycle tick asks the catalogue whether it has gone stale.
 *
 * Nothing here refreshes on a clock of its own: `PricingCatalog` compares
 * `loadedAt` against the source's TTL, and only when somebody asks. Without
 * this tick the hourly magpie window closes only when the dashboard or the
 * tool happens to be used, so a call captured during an idle stretch is
 * priced from the previous hour's list — silently, at the old rate. Five
 * minutes bounds that extra staleness; the fetch rate stays the TTL's own,
 * because a fresh catalogue costs nothing to ask about.
 */
const PRICE_TICK_MS = 5 * 60 * 1000

/**
 * Preferences this plugin stores for its own browser half.
 *
 * NOT in the harness's user-settings document, though that is where they
 * belong and where the first attempt put them. `ctx.settings` is host-side
 * only: the browser reaches it through the API proxy, which serves a
 * hard-coded allowlist of namespaces and says so in as many words — "a future
 * registration does not become remotely readable or writable by default". A
 * third-party namespace is therefore permanently `unavailable` to the client,
 * and every write it makes is accepted and dropped. That is why the budget had
 * never once survived a reload.
 *
 * So they live in this plugin's own store, reached over the channel it already
 * owns. Same file discipline as the spend records: one small JSON document,
 * atomically replaced under a lock, so two windows cannot lose each other's
 * change.
 */
const DEFAULT_PREFS = {
  budgetAmount: 0,
  budgetPeriod: 'month',
  budgetCurrency: 'CNY',
  // Display currency for reports and non-dock surfaces. Deliberately separate
  // from `budgetCurrency`: a limit is a promise made in one currency
  // ("¥100 a month") and must not restate itself when the display changes.
  currency: 'CNY',
  // Every surface is opt-OUT: a cost plugin that shows nothing until it is
  // configured is a cost plugin that gets uninstalled.
  showDock: true,
  showTurnCost: true,
  showView: true,
  showSidebar: true,
  showSessionHover: true,
  showPanellist: true,
}

/** Coerce a stored document to the declared shape, field by field. */
function normalizePrefs(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const amount = Number(input.budgetAmount)
  return {
    budgetAmount: Number.isFinite(amount) && amount > 0 ? amount : 0,
    budgetPeriod: input.budgetPeriod === 'day' || input.budgetPeriod === 'all'
      ? input.budgetPeriod
      : 'month',
    budgetCurrency: typeof input.budgetCurrency === 'string' && input.budgetCurrency
      ? input.budgetCurrency
      : 'CNY',
    currency: typeof input.currency === 'string' && input.currency
      ? input.currency
      : 'CNY',
    showDock: input.showDock !== false,
    showTurnCost: input.showTurnCost !== false,
    showView: input.showView !== false,
    showSidebar: input.showSidebar !== false,
    showSessionHover: input.showSessionHover !== false,
    showPanellist: input.showPanellist !== false,
  }
}

/** One config issue in the shape cordis's ValidationError renders. */
const issue = (message, ...path) => ({ message, path: path.length ? path : undefined })

/**
 * Plugin config, as a Standard Schema.
 *
 * Cordis validates `plugin.Config` through `Config['~standard'].validate()`
 * before the fiber starts, and hands `apply` whatever comes back — so a schema
 * is both the place bad config is REFUSED (with the offending path named,
 * instead of a `NaN` surfacing three layers down as a silently empty report)
 * and the place defaults are materialized. Written by hand against the
 * Standard Schema spec rather than with schemastery: this package would
 * otherwise take a dependency on a host-profile package for one object (see
 * `hostkit.js` for why that import is not reliably available).
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-bill',
    validate(input) {
      // The Loader passes `undefined` for a config-less row.
      if (input === undefined || input === null) return { value: { maxRecords: DEFAULT_MAX_RECORDS, agentTool: true, backfillTimeoutMs: DEFAULT_BACKFILL_TIMEOUT_MS, magpieUrl: DEFAULT_MAGPIE_URL } }
      if (typeof input !== 'object' || Array.isArray(input)) {
        return { issues: [issue('expected an object')] }
      }
      const issues = []
      const value = {}

      const { maxRecords } = input
      if (maxRecords === undefined) value.maxRecords = DEFAULT_MAX_RECORDS
      else if (typeof maxRecords !== 'number' || !Number.isInteger(maxRecords) || maxRecords <= 0) {
        issues.push(issue('expected a positive integer', 'maxRecords'))
      } else value.maxRecords = maxRecords

      // Whether `bill_stats` is registered at all. Static on purpose: the tool
      // list is the front of the prompt-cache prefix, so the only cache-safe
      // way to keep its schema off requests is to never register it. A
      // per-request toggle would invalidate the whole context every time it
      // flipped (see dsh-tools' "KV Cache effect").
      const { agentTool } = input
      if (agentTool === undefined) value.agentTool = true
      else if (typeof agentTool !== 'boolean') issues.push(issue('expected a boolean', 'agentTool'))
      else value.agentTool = agentTool

      const { backfillTimeoutMs } = input
      if (backfillTimeoutMs === undefined) value.backfillTimeoutMs = DEFAULT_BACKFILL_TIMEOUT_MS
      else if (typeof backfillTimeoutMs !== 'number' || !Number.isInteger(backfillTimeoutMs) || backfillTimeoutMs <= 0) {
        issues.push(issue('expected a positive integer', 'backfillTimeoutMs'))
      } else value.backfillTimeoutMs = backfillTimeoutMs

      // The harness home this instance keeps its store under, ahead of
      // `$DSH_HOME`: the `dshHome` option the harness's own stores take, for a
      // process that hosts several harness instances (see `resolveDshHome`).
      // Blank is refused rather than resolved to the working directory.
      const { dshHome } = input
      if (dshHome !== undefined) {
        if (typeof dshHome !== 'string' || !dshHome.trim()) issues.push(issue('expected a non-empty path', 'dshHome'))
        else value.dshHome = dshHome
      }

      // One currency for every model's base rate, instead of each vendor's own
      // list currency (DeepSeek's is CNY). Display only: amounts stay USD.
      const { rateCurrency } = input
      if (rateCurrency !== undefined) {
        const code = currencyCode(rateCurrency)
        if (!code) issues.push(issue('expected an ISO 4217 currency code such as "USD"', 'rateCurrency'))
        else value.rateCurrency = code
      }

      // A magpie gateway's own price list, made the catalogue's first source.
      // It is the gateway the calls go through, so its quote is the one its
      // Usage page counts — the user's own price settings included. `false`
      // prices from models.dev alone, which is what a deployment without
      // magpie wants; a magpie on this computer needs no key.
      const { magpieUrl } = input
      if (magpieUrl === undefined) value.magpieUrl = DEFAULT_MAGPIE_URL
      else if (magpieUrl === false) value.magpieUrl = false
      else if (typeof magpieUrl !== 'string' || !/^https?:\/\//i.test(magpieUrl.trim())) {
        issues.push(issue('expected an http(s) URL, or false to price from models.dev alone', 'magpieUrl'))
      } else value.magpieUrl = magpieModelsUrl(magpieUrl)

      // Only needed for a magpie on another computer that shares its prices;
      // magpie refuses the price block to a caller it does not know.
      const { magpieKey } = input
      if (magpieKey !== undefined) {
        if (typeof magpieKey !== 'string' || !magpieKey.trim()) issues.push(issue('expected a non-empty gateway key', 'magpieKey'))
        else value.magpieKey = magpieKey.trim()
      }

      const { priceOverrides } = input
      if (priceOverrides !== undefined) {
        if (typeof priceOverrides !== 'object' || priceOverrides === null || Array.isArray(priceOverrides)) {
          issues.push(issue('expected an object keyed by model id', 'priceOverrides'))
        } else {
          for (const [model, override] of Object.entries(priceOverrides)) {
            if (typeof override !== 'object' || override === null) {
              issues.push(issue('expected an object', 'priceOverrides', model))
              continue
            }
            // Per-million USD. An entry missing either side cannot price a
            // call, and silently dropping it is how a model ends up reported
            // as unpriced with no indication that the config meant to fix it.
            for (const field of ['inputPerM', 'outputPerM']) {
              if (!(Number(override[field]) >= 0)) {
                issues.push(issue('required, in USD per million tokens', 'priceOverrides', model, field))
              }
            }
          }
          value.priceOverrides = priceOverrides
        }
      }

      return issues.length ? { issues } : { value }
    },
  },
}

/**
 * Cordis plugin entry.
 *
 * `inject` is deliberately EMPTY. A hard dependency makes cordis hold the
 * whole fiber until the service resolves, which is right for something that
 * cannot work without it and wrong here: recording spend needs no carrier, and
 * an assembly with no `webServer` (headless, a remote host, a non-HTTP client)
 * would otherwise install this plugin and have it do nothing at all — not even
 * keep the history it exists to keep.
 *
 * Nor is a bare `ctx.get('webServer')` probe the alternative: the carrier is a
 * Service that may not have initialized when `apply` runs, and probing it here
 * silently skips the route (the observed failure was POSTs to /dsh-bill/api
 * falling through to the SPA fallback and returning 405). Every optional
 * carrier is therefore mounted through `ctx.inject([...], ...)`, which waits
 * for the service in a CHILD fiber — the route registers exactly when the
 * carrier is ready, and its absence costs nothing but the route.
 */
export default {
  name: 'dsh-bill',
  Config,
  inject: [],
  apply(ctx, config = null) {
    // Shape and defaults are `Config`'s job — cordis runs it before this
    // fiber starts. Re-deriving them here would put the default in two places
    // and, worse, in two different forms (this used to coerce with `Number()`,
    // which the schema explicitly rejects). The `?? {}` covers only the direct
    // caller that bypasses the loader: a test.
    const cfg = config ?? {}
    // `priceOverrides`, `rateCurrency` and the magpie source are this
    // instance's, not the process's: a host running several instances (see
    // `dshHome`) prices each one's calls by its own config.
    const pricing = createPricing({
      overrides: cfg.priceOverrides,
      magpieUrl: cfg.magpieUrl,
      magpieKey: cfg.magpieKey,
      rateCurrency: cfg.rateCurrency,
    })
    const {
      currencyFor, ensurePricingLoaded, offPeakRatesFor, peakStateFor, priceRecord: priceWithCatalog, ratesFor, syncPrices,
    } = pricing
    let requestLedger = () => {}
    const ledgerAbort = new AbortController()
    const ledgerStatus = { state: 'idle', pages: 0, lastSuccess: null, lastDurationMs: null, lastError: null }
    const ledgerOptions = {
      url: cfg.magpieUrl ?? DEFAULT_MAGPIE_URL,
      key: cfg.magpieKey,
      signal: ledgerAbort.signal,
      include: (row) => (!row.agent || row.agent === 'dsh') && typeof row.req === 'string' && row.req.startsWith('group/'),
    }
    // One feed establishes uniqueness across its complete history and handles
    // later updates and tombstones in order, without merging stale cursors.
    let ledger = cfg.magpieUrl === false ? null : createMagpieLedger(ledgerOptions)
    let ledgerVersion = 0
    const isMagpieGroup = (rec) => !!ledger && typeof rec.model === 'string' && rec.model.startsWith('group/')
    const resolveGroup = (call) => ledger?.match(call) ?? null
    const resolveProjectedGroup = (call) => {
      const match = routeClaims().count(call.clientResponseId) > 1 ? null : resolveGroup(call)
      return match?.priced ? { usd: match.usd, model: `${match.actualProvider}/${match.actualModel}` } : null
    }
    const { billTurnsProjection } = createProjections(pricing.priceRecord, ledger ? resolveProjectedGroup : undefined, () => ledgerVersion)

  /**
   * In-memory ring cap. Configurable mostly so the eviction path — otherwise
   * unreachable until a few months of use — can be exercised by a test rather
   * than trusted.
   */
  const maxRecords = cfg.maxRecords ?? DEFAULT_MAX_RECORDS
  /** Total budget for the boot-time history import; `backfillTimeoutMs` config. */
  const backfillTimeoutMs = cfg.backfillTimeoutMs ?? DEFAULT_BACKFILL_TIMEOUT_MS

  /** In-memory ring of call records. */
  let records = []
  /** Map sessionId → its call indices into `records` (for session-cost). */
  const bySession = new Map()
  let recordSeq = 0
  /**
   * Bumped whenever the ring's contents change (append, eviction, load).
   * Everything derived from `records` is memoised against it — unlike
   * `records.length`, it also moves when a push and an eviction cancel out.
   */
  let ringVersion = 0

  /** Wakers of `periods` requests held open until the ring moves (see `waitForSpend`). */
  const ringWaiters = new Set()

  /** The one way the ring moves: bump its version and wake every held `periods` request. */
  function ringChanged() {
    ringVersion++
    for (const wake of [...ringWaiters]) wake()
  }

  /** Memoised aggregations, valid for one `ringVersion`. */
  const dashboardCache = new Map()
  let allTimeCache = null

  /** Serialized persistence queue (fs writes are ordered and best-effort). */
  let persistQueue = Promise.resolve()
  /** Records already appended to the file, so ordinary calls never rewrite it. */
  let persistedCount = 0
  /** Set when the file can no longer be reconciled by appending. */
  let persistRewrite = true
  /** Suppresses writes until the startup read has finished (see loadPersisted). */
  let loading = true

  // ── accumulation ──────────────────────────────────────────────────────────
  //
  // One shape, three producers: a range fold, the live-plus-forgotten fold, and
  // the rollup itself. They used to be three hand-written copies of the same
  // additions, which meant a new token bucket had to be added in three places
  // or it silently under-reported in whichever one was missed.

  /** Fields summed across whole accumulators. */
  const TOTAL_FIELDS = [
    'calls', 'usd', 'uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens',
    'outputTokens', 'peakUsd', 'offPeakUsd', 'peakCalls', 'offPeakCalls',
  ]
  /** Fields summed across per-model rows. */
  const MODEL_FIELDS = [
    'usd', 'calls', 'inputTokens', 'outputTokens',
    'cacheReadTokens', 'cacheWriteTokens', 'peakUsd', 'offPeakUsd',
  ]

  const emptyFold = () => ({
    calls: 0,
    usd: 0,
    priced: true,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    // Peak/off-peak split, over the records whose model actually has a peak
    // schedule (DeepSeek first-party). Records on flat-priced models are
    // counted in neither, so the share is a share of what peak pricing could
    // apply to, not of the whole bill.
    peakUsd: 0,
    offPeakUsd: 0,
    peakCalls: 0,
    offPeakCalls: 0,
    byModel: {},
    // Overhead the loop spends on its own behalf — compaction and session
    // titles — kept apart from the turns the user actually asked for.
    byPurpose: {},
  })

  /** Keep a routed group separate for every actual provider and model. */
  function modelKeyOf(rec) {
    const key = `${rec.provider ?? 'unknown'}/${rec.model ?? 'unknown'}`
    return rec.actualProvider && rec.actualModel ? `${key}|${rec.actualProvider}/${rec.actualModel}` : key
  }

  /**
   * The bare model name a row's money belongs to, for merging the report's
   * rows. A magpie-served record carries the provider and often the vendor in
   * its model path (`deepseek/deepseek-v4-pro` through `magpie`,
   * `msft-magpie/copilot365/claude-opus-5.5` through `magpie-anthropic`) while
   * the same vendor model billed directly is bare — the model's own name is
   * the last path segment on either side. Two vendors could publish the same
   * name, which the rate card in the merge key almost always tells apart.
   * For a ledger-resolved group call the actual model is the truth, and it is
   * bare by the gateway's own report.
   */
  function canonicalModelOf(row) {
    const src = row?.actualModel || row?.model
    if (typeof src !== 'string' || !src) return null
    const seg = src.split('/')
    // An OpenRouter `:nitro`-style suffix is the service tier the route was
    // billed on, not a different model. One checkpoint also arrives spelled
    // with hyphens or dots depending on the backend (`deepseek-v4-1-flash`
    // beside `deepseek-v4.1-flash`), and the punctuation normalizes. Dated
    // checkpoints (`…-1017`) are different snapshots with their own rates, so
    // they keep their own rows.
    return seg[seg.length - 1].split(':')[0].toLowerCase().replace(/-/g, '.')
  }

  /**
   * The merge key a report row folds into: the bare model name plus the shape
   * of its rate card. Two rows at different rates are different things to
   * spend on (a priority tier beside the standard one), so the rate card is
   * part of the key; rows that spell the same model through different routes
   * land in one row only when they were billed at the same rates. Unresolved
   * group rows have no actual model and no card, so they keep the group as
   * their key — they describe the route, not a model.
   */
  function mergeKeyOf(row) {
    if (!row?.actualModel && typeof row?.model === 'string' && row.model.startsWith('group/')) return `group:${row.model}`
    const canonical = canonicalModelOf(row)
    if (!canonical) return `row:${row?.provider}/${row?.model}`
    const b = row.base
    // Rates reach the row through several chains of arithmetic, so the same
    // card can arrive as 0.1 and 0.09999999999999999; folding near-enough
    // rates apart is exactly the duplicate-row noise this merge exists to fix.
    const rate = (v) => (typeof v === 'number' ? v.toFixed(6) : '')
    return `${canonical}@${b ? [rate(b.inputPerM), rate(b.outputPerM), rate(b.cacheReadPerM), b.currency].join('/') : ''}`
  }

  /**
   * Merge a fold's per-model rows by {@link mergeKeyOf} for presentation.
   *
   * The fold keys rows by transport (`provider/model`, plus the actual member
   * a group call resolved to), so the same vendor model reached through two
   * gateways — or a direct route beside a group member — printed as several
   * indistinguishable rows. Cost reports answer "what did this model cost",
   * so rows with the same model at the same rates merge; numerics sum, the
   * identity (name, rate card) comes from the largest contributor, and a row
   * stays unpriced if any contributor was.
   */
  function mergeModelRows(rows) {
    const byKey = new Map()
    for (const row of rows) {
      const key = mergeKeyOf(row)
      const live = byKey.get(key)
      if (!live) {
        byKey.set(key, { rows: [row] })
      } else {
        live.rows.push(row)
      }
    }
    const out = []
    for (const { rows: group } of byKey.values()) {
      if (group.length === 1) { out.push(group[0]); continue }
      const identity = group.reduce((best, row) => ((row.usd ?? 0) > (best.usd ?? 0) ? row : best), group[0])
      const merged = { ...identity }
      for (const field of MODEL_FIELDS) merged[field] = group.reduce((sum, row) => sum + (row[field] ?? 0), 0)
      merged.priced = group.every((row) => row.priced !== false)
      // A merged row answers with the member it mostly is; the ledger already
      // resolved those calls, so group/actual transport details are noise here.
      if (!group.every((row) => row.actualModel === group[0].actualModel)) {
        merged.actualProvider = null
        merged.actualModel = null
      }
      out.push(merged)
    }
    return out
  }

  /**
   * Group routing-group (`group/*`) rows by group name, preserving every
   * resolved `(actualProvider, actualModel)` target (and any unresolved
   * remainder) before `mergeModelRows` collapses transports.
   */
  function foldGroupRoutes(rows) {
    const groups = new Map()
    for (const row of rows) {
      if (typeof row?.model !== 'string' || !row.model.startsWith('group/')) continue
      let group = groups.get(row.model)
      if (!group) {
        group = {
          model: row.model,
          usd: 0,
          priced: true,
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          peakUsd: 0,
          offPeakUsd: 0,
          targets: new Map(),
        }
        groups.set(row.model, group)
      }
      group.usd += row.usd ?? 0
      if (row.priced === false) group.priced = false
      group.calls += row.calls ?? 0
      group.inputTokens += row.inputTokens ?? 0
      group.outputTokens += row.outputTokens ?? 0
      group.cacheReadTokens += row.cacheReadTokens ?? 0
      group.cacheWriteTokens += row.cacheWriteTokens ?? 0
      group.peakUsd += row.peakUsd ?? 0
      group.offPeakUsd += row.offPeakUsd ?? 0

      const actualProvider = row.actualProvider ?? null
      const actualModel = row.actualModel ?? null
      const targetKey = `${actualProvider ?? ''}\0${actualModel ?? ''}`
      let target = group.targets.get(targetKey)
      if (!target) {
        target = {
          actualProvider,
          actualModel,
          usd: 0,
          priced: true,
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          peakUsd: 0,
          offPeakUsd: 0,
        }
        group.targets.set(targetKey, target)
      }
      target.usd += row.usd ?? 0
      if (row.priced === false) target.priced = false
      target.calls += row.calls ?? 0
      target.inputTokens += row.inputTokens ?? 0
      target.outputTokens += row.outputTokens ?? 0
      target.cacheReadTokens += row.cacheReadTokens ?? 0
      target.cacheWriteTokens += row.cacheWriteTokens ?? 0
      target.peakUsd += row.peakUsd ?? 0
      target.offPeakUsd += row.offPeakUsd ?? 0
    }
    return [...groups.values()]
      .map((group) => ({
        model: group.model,
        usd: roundCost(group.usd),
        priced: group.priced,
        calls: group.calls,
        inputTokens: group.inputTokens,
        outputTokens: group.outputTokens,
        cacheReadTokens: group.cacheReadTokens,
        cacheWriteTokens: group.cacheWriteTokens,
        peakUsd: roundCost(group.peakUsd),
        offPeakUsd: roundCost(group.offPeakUsd),
        targets: [...group.targets.values()]
          .map((target) => ({
            ...target,
            usd: roundCost(target.usd),
            peakUsd: roundCost(target.peakUsd),
            offPeakUsd: roundCost(target.offPeakUsd),
          }))
          .sort((a, b) => (b.usd - a.usd) || (b.calls - a.calls)),
      }))
      .sort((a, b) => (b.usd - a.usd) || (b.calls - a.calls))
  }

  /** Add one priced record to an accumulator. */
  function foldOne(acc, rec) {
    const usd = rec.usd ?? 0
    acc.calls++
    if (rec.usd == null || rec.priced === false) acc.priced = false
    if (rec.usd != null) acc.usd += usd
    acc.uncachedInputTokens += rec.inputTokens ?? 0
    acc.cacheReadTokens += rec.cacheReadTokens ?? 0
    acc.cacheWriteTokens += rec.cacheWriteTokens ?? 0
    acc.outputTokens += rec.outputTokens ?? 0
    if (rec.peak === 'peak') { acc.peakUsd += usd; acc.peakCalls++ }
    else if (rec.peak === 'offpeak') { acc.offPeakUsd += usd; acc.offPeakCalls++ }

    const key = modelKeyOf(rec)
    const row = acc.byModel[key] ?? (acc.byModel[key] = {
      // `?? null` on every record-sourced field: the row is returned by the
      // bill_stats tool, and the host's lossless-JSON validator rejects the
      // whole tree over one own `undefined` property — which a record whose
      // displayName was never set (a legacy line, a skipped re-price) would
      // otherwise carry. `rec.base` can already be null; keep that shape.
      provider: rec.provider ?? 'unknown', model: rec.model ?? 'unknown', displayName: rec.displayName ?? null, base: rec.base ?? null,
      actualProvider: rec.actualProvider ?? null, actualModel: rec.actualModel ?? null,
      usd: 0, priced: true, calls: 0, inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, peakUsd: 0, offPeakUsd: 0,
    })
    row.usd += usd
    if (rec.usd == null || rec.priced === false) row.priced = false
    row.calls++
    row.inputTokens += rec.inputTokens ?? 0
    row.outputTokens += rec.outputTokens ?? 0
    row.cacheReadTokens += rec.cacheReadTokens ?? 0
    row.cacheWriteTokens += rec.cacheWriteTokens ?? 0
    if (rec.peak === 'peak') row.peakUsd += usd
    else if (rec.peak === 'offpeak') row.offPeakUsd += usd

    const purpose = rec.purpose ?? 'agent'
    const pRow = acc.byPurpose[purpose] ?? (acc.byPurpose[purpose] = { purpose, usd: 0, calls: 0 })
    pRow.usd += usd
    pRow.calls++
  }

  /** Add every total in `source` into `target` (used to fold the rollup in). */
  function mergeFold(target, source) {
    if (!source || source.calls === 0) return target
    for (const field of TOTAL_FIELDS) target[field] += source[field] ?? 0
    if (!source.priced) target.priced = false
    for (const [key, row] of Object.entries(source.byModel)) {
      const live = target.byModel[key]
      if (!live) { target.byModel[key] = { ...row }; continue }
      for (const field of MODEL_FIELDS) live[field] += row[field] ?? 0
      if (!row.priced) live.priced = false
    }
    for (const [purpose, row] of Object.entries(source.byPurpose)) {
      const live = target.byPurpose[purpose] ?? (target.byPurpose[purpose] = { purpose, usd: 0, calls: 0 })
      live.usd += row.usd
      live.calls += row.calls
    }
    return target
  }

  // Day and hour buckets share one definition so a chart and the rollup that
  // feeds it can never disagree about what "tokens" in a bucket means.
  //
  // A day here is the HOST's calendar day, not a UTC one: the report can be
  // asked for "today", and a UTC-bucketed chart would draw a JST today as two
  // bars. The rollup persists these keys, so a file written before this was
  // local keeps its UTC-dated buckets — their bars land up to a day off for
  // that old history, while every total they feed is unchanged.
  const pad2 = (n) => String(n).padStart(2, '0')
  const dayKeyOf = (time) => {
    const at = new Date(time)
    return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`
  }
  const hourKeyOf = (time) => {
    const at = new Date(time)
    return `${dayKeyOf(time)}T${pad2(at.getHours())}`
  }

  /** Host-local midnight of the calendar day `key` names (`YYYY-MM-DD`). */
  function dayStart(key) {
    const [y, m, d] = key.split('-').map(Number)
    return new Date(y, m - 1, d).getTime()
  }

  /** The same calendar day, `delta` days away. Month and year ends normalize. */
  function shiftDay(key, delta) {
    const [y, m, d] = key.split('-').map(Number)
    return dayKeyOf(new Date(y, m - 1, d + delta).getTime())
  }

  /**
   * `'today' | 'yesterday' | 'YYYY-MM-DD'` → a day key, or null when unreadable.
   *
   * A date is validated by round trip: `new Date(2026, 1, 31)` rolls into
   * March, which would otherwise answer about a day nobody asked for.
   */
  function resolveDay(name) {
    if (name === 'today') return dayKeyOf(Date.now())
    if (name === 'yesterday') return shiftDay(dayKeyOf(Date.now()), -1)
    if (/^\d{4}-\d{2}-\d{2}$/.test(name)) return dayKeyOf(dayStart(name)) === name ? name : null
    return null
  }

  /** Does the calendar day `key` overlap the window? (A rollup bucket is a day.) */
  function dayInWindow(key, win) {
    const start = dayStart(key)
    return start < win.until && dayStart(shiftDay(key, 1)) > win.since
  }

  /** Add one record to a `{key: {usd, calls, tokens}}` bucket map. */
  function addBucket(buckets, key, label, rec) {
    const row = buckets[key] ?? (buckets[key] = { ...label, usd: 0, calls: 0, tokens: 0 })
    row.usd += rec.usd ?? 0
    row.calls++
    if (rec.priced === false || rec.usd == null) row.pending = (row.pending ?? 0) + 1
    row.tokens += (rec.inputTokens ?? 0) + (rec.outputTokens ?? 0)
  }

  /** Add a whole bucket (from the rollup) into a bucket map. */
  function mergeBucket(buckets, key, row) {
    const live = buckets[key]
    if (!live) { buckets[key] = { ...row }; return }
    live.usd += row.usd
    live.calls += row.calls
    live.tokens += row.tokens
    if (row.pending) live.pending = (live.pending ?? 0) + row.pending
  }

  /**
   * Everything the ring has already forgotten.
   *
   * The in-memory ring is bounded, so at a few hundred calls a day it starts
   * evicting after a couple of months. Dropping those records silently would
   * make "total spend" go DOWN over time, which is the one thing a number by
   * that name must never do. So a record is folded into this accumulator on
   * its way out: the per-call detail (and its attribution) is gone, but every
   * total it contributed to survives.
   *
   * `fileSkip` makes this file the transaction log for eviction: it counts the
   * leading lines of records.jsonl that have already been folded in here. Both
   * halves land in one atomic write, so a crash can never fold a record and
   * forget to skip it (double-counting it at load) or the reverse.
   */
  const emptyRollup = () => ({ ...emptyFold(), byDay: {}, attr: {}, fileSkip: 0 })
  let rollup = emptyRollup()
  let claimIndex = null
  function routeClaims() {
    if (!claimIndex || claimIndex.version !== ringVersion) {
      claimIndex = { version: ringVersion, index: createRouteClaims(records, rollup.pendingRecords ?? []) }
    }
    return claimIndex.index
  }

  /** Add one record to a rollup accumulator. */
  function foldArchived(target, rec) {
    foldOne(target, rec)
    const day = dayKeyOf(rec.time)
    addBucket(target.byDay, day, { day }, rec)
    for (const [key, usd] of Object.entries(rec.attr ?? {})) {
      target.attr[key] = (target.attr[key] ?? 0) + usd
    }
  }

  /** Preserve unresolved route details until the gateway can price them. */
  function foldIntoRollup(rec) {
    priceRecord(rec)
    if (isMagpieGroup(rec)) stashPending(rollup, rec)
    else foldArchived(rollup, rec)
  }

  let rollupViewCache = null
  function reportingRollup() {
    if (!rollup.pendingRecords?.length) return rollup
    if (rollupViewCache?.version === ringVersion) return rollupViewCache.value
    const value = materializePending(rollup, foldArchived)
    rollupViewCache = { version: ringVersion, value }
    return value
  }

  /**
   * Drop the oldest `count` records, folding them into the rollup first.
   *
   * The single door out of the ring — eviction that skipped this would be
   * exactly the silent-shrink bug the rollup exists to prevent. It also owns
   * the session index, which indexes into `records` and is invalid the instant
   * the splice lands.
   */
  function evictOldest(count) {
    if (count <= 0) return
    const evicted = Math.min(count, records.length)
    for (let i = 0; i < evicted; i++) foldIntoRollup(records[i])
    records.splice(0, evicted)
    ringChanged()
    rebuildSessionIndex()
    // The evicted lines stay in the file as dead weight rather than forcing an
    // O(n) rewrite per call once the ring is full — which is exactly when the
    // rewrite is most expensive. The file is compacted when the dead prefix
    // has grown to the size of the ring itself.
    // Only lines that actually reached the file become a dead prefix. A record
    // evicted before its append ran was never written at all — it lives on in
    // the rollup, and counting it here would skip a live record at load.
    const onDisk = Math.min(evicted, persistedCount)
    rollup.fileSkip += onDisk
    persistedCount -= onDisk
    if (rollup.fileSkip > maxRecords) persistRewrite = true
    persistRollup()
  }

  /** Set while a rollup write is queued but has not yet serialized the state. */
  let rollupQueued = false

  /**
   * Publish the rollup.
   *
   * Under the lock because this is the one true read-modify-write in the
   * plugin: two dsh processes sharing a `$DSH_HOME` each read a rollup, each
   * fold their own evictions into it, and — unlocked — the second rename
   * discards the first one's folded records outright. The lock covers the
   * whole cycle, so the loser waits and folds into the winner's result.
   *
   * Coalesced, because once the ring is full EVERY recorded call evicts one
   * record and asks for a write. Queuing each of them would mean a lock cycle
   * (create, write, rename, unlink) per model call, and — since the record
   * appends share this queue — a peer holding the lock would stall those
   * appends behind up to `LOCK_TIMEOUT_MS` of waiting, once per eviction. A
   * write already queued has not serialized yet, so it will carry whatever the
   * rollup has become by the time it runs; a second one would write the same
   * bytes again. Coalescing loses nothing: the rollup is written from live
   * state, not from a snapshot taken when the request was made.
   */
  function persistRollup() {
    if (loading || rollupQueued) return
    rollupQueued = true
    persistQueue = persistQueue
      .then(() => {
        rollupQueued = false
        const file = rollupFile()
        // Serialized INSIDE the queued task, so a coalesced burst publishes
        // the final state rather than the state at the first request.
        const text = JSON.stringify(rollup)
        return withFileLock(file, () => writeFileAtomic(file, text))
      })
      .catch(() => { rollupQueued = false })
  }

  async function loadRollup() {
    try {
      const text = await readFileOrNull(rollupFile())
      if (text === null) return
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object') {
        rollup = { ...emptyRollup(), ...parsed }
        // Pre-reconciliation archives have only grouped totals and no response
        // IDs. Keep their existing money, but do not claim it was verified.
        for (const row of Object.values(rollup.byModel ?? {})) {
          if (isMagpieGroup(row)) { row.priced = false; rollup.priced = false }
        }
      }
    } catch { /* unreadable or malformed: start from an empty rollup */ }
  }

  /**
   * Global data file under the harness home (the `dshHome` config, else
   * `$DSH_HOME`, else `~/.dsh`) — NOT relative to the session cwd. The DSH
   * `fs` service resolves paths against the workspace, which would scatter
   * records per project and change with the working directory; a fixed
   * home-relative file is the stable, single-store location (mirrors how dsh
   * itself keeps settings/storages). The home itself is resolved by `hostkit`,
   * with the same precedence as DSH's own resolver.
   */
  const homePath = (...segments) => join(resolveDshHome(cfg.dshHome), ...segments)

  const recordsFile = () => homePath('dsh-bill', 'records.jsonl')

  const rollupFile = () => homePath('dsh-bill', 'rollup.json')

  const prefsFile = () => homePath('dsh-bill', 'prefs.json')

  /** In-memory copy, so a read is a field access rather than a file read. */
  let prefs = { ...DEFAULT_PREFS }

  /** Load preferences at startup. A missing or corrupt file means defaults. */
  async function loadPrefs() {
    try {
      const text = await readFileOrNull(prefsFile())
      if (text !== null) prefs = normalizePrefs(JSON.parse(text))
    } catch {
      // Unreadable or malformed: the defaults are a complete, valid document,
      // and refusing to start over a preferences file would be absurd.
    }
  }

  /**
   * Merge a patch and persist.
   *
   * Read-modify-write under the lock, not a blind overwrite of the in-memory
   * copy: a second window may have changed a different field since this one
   * loaded, and the loser of that race should lose one field, not all of them.
   */
  async function writePrefs(patch) {
    const file = prefsFile()
    await withFileLock(file, async () => {
      let current = prefs
      try {
        const text = await readFileOrNull(file)
        if (text !== null) current = normalizePrefs(JSON.parse(text))
      } catch { /* keep the in-memory copy as the base */ }
      prefs = normalizePrefs({ ...current, ...patch })
      await writeFileAtomic(file, JSON.stringify(prefs, null, 2) + '\n')
    })
    return prefs
  }

  /**
   * Where records lived before the plugin was renamed from `dsh-cost-money`.
   *
   * Read once at startup when the current file does not exist yet, so a rename
   * does not look like "all my history is gone". The old file is left in place
   * rather than moved or deleted: the first write lands in the new location,
   * and an untouched backup costs nothing.
   */
  const legacyRecordsFile = () => homePath('dsh-cost-money', 'records.jsonl')

  /** Load persisted records at startup (best effort — never fatal). */
  async function loadPersisted() {
    try {
      const text = await readFileOrNull(recordsFile()) ?? await readFileOrNull(legacyRecordsFile())
      if (text === null) return
      const history = []
      let line = 0
      for (const raw of text.split('\n')) {
        if (!raw.trim()) continue
        // The leading lines the rollup has already absorbed. Skipping by count
        // rather than by timestamp keeps the merge exact even when a backfill
        // has inserted records older than anything else in the file.
        if (line++ < rollup.fileSkip) continue
        try { history.push(JSON.parse(raw)) } catch { /* skip malformed line */ }
      }
      if (history.length === 0) return
      // Calls captured while this read was in flight are held in `records`;
      // `persist()` is suppressed until we are done, so the file cannot also
      // contain them and the concatenation is exact.
      records = history.concat(records)
      for (const rec of records) if (rec.model?.startsWith('group/')) priceRecord(rec)
      // Anything beyond the ring is folded rather than dropped, so a file
      // that outgrew the cap still contributes its totals.
      if (records.length > maxRecords) evictOldest(records.length - maxRecords)
      backfillPeak()
      rebuildSessionIndex()
      ringChanged()
      // Memory is now the union of the file and the startup window, so the
      // next write reconciles both with a rewrite.
      persistRewrite = true
    } catch { /* no persisted file yet */ }
  }

  /**
   * Fill in `peak` on records written before the field existed.
   *
   * Only the peak/off-peak tag is derived — `usd` is deliberately left alone.
   * Re-pricing history is exactly what the schedule machinery exists to
   * prevent, and a record's stored cost is what was actually billed. The tag
   * is a pure function of (model, time), so deriving it later gives the same
   * answer it would have had at capture.
   */
  function backfillPeak() {
    for (const rec of records) {
      if (!rec || rec.peak !== undefined) continue
      rec.peak = isMagpieGroup(rec)
        ? vendorPeakStateOf(rec.actualProvider, rec.actualModel, rec.time)
        : peakStateFor(rec.model, rec.time)
    }
  }

  /**
   * Price what the ring could not price, once the catalogue has more to say.
   *
   * Only `usd === null` rows are touched: a record that was priced keeps the
   * cost it was billed at (see `backfillPeak`), and priceRecord skips anything
   * already priced. Covers backfilled `source: 'log'` rows that arrived before
   * the catalogue loaded and live calls recorded before their model's price was
   * known. Idempotent, so it runs at boot and again after a price-list sync.
   */
  function repriceUnpriced() {
    let changed = false
    for (const rec of records) {
      if (rec && rec.usd === null) {
        priceRecord(rec)
        if (rec.usd !== null) changed = true
      }
    }
    if (changed) {
      ringChanged()
      persistRewrite = true
      persist()
    }
    repriceArchived()
  }

  /**
   * Re-price the archived rows a growing catalogue can finally price.
   *
   * Rollup rows are aggregates: the per-request detail (the context tier a
   * long prompt was billed at, the hour of the day a peak schedule applied)
   * is folded away with the eviction, so a re-priced row is the catalogue's
   * BASE rates times the row's token buckets — an estimate at the same rate
   * card the model's other rows show, replacing a dash that would otherwise
   * be permanent. The amount it replaces is kept in `legacyUsd`, as the
   * ledger path keeps its own.
   *
   * Routing groups are never re-priced here: their amount is the gateway's
   * own settlement, which the ledger keeps pending until it can verify or
   * drop the record — a guessed group rate is exactly what the ledger exists
   * to prevent.
   */
  function repriceArchived() {
    let changed = false
    for (const row of Object.values(rollup.byModel ?? {})) {
      if (!row || row.priced !== false || isMagpieGroup(row)) continue
      const at = Date.now()
      const est = pricing.catalog.estimate({
        model: row.model,
        at,
        inputTokens: row.inputTokens ?? 0,
        inputIncludesCache: false,
        cachedInputTokens: 0,
        cacheCreationInputTokens: row.cacheWriteTokens ?? 0,
        cacheReadInputTokens: row.cacheReadTokens ?? 0,
        outputTokens: row.outputTokens ?? 0,
      })
      if (!est.pricing) continue
      const delta = roundCost(est.cost) - (row.usd ?? 0)
      if ((row.usd ?? 0) !== 0) row.legacyUsd ??= row.usd
      row.usd = roundCost(est.cost)
      row.priced = true
      const price = pricing.catalog.getPrice(row.model, at)
      if (price) {
        if (!row.displayName && price.displayName) row.displayName = price.displayName
        row.base = {
          inputPerM: price.inputCostPerToken * 1e6,
          outputPerM: price.outputCostPerToken * 1e6,
          cacheReadPerM: price.cacheReadInputCostPerToken * 1e6,
          currency: currencyFor(row.model),
        }
      }
      // The shared totals and day buckets hold the row's old amount inside
      // them. The delta is exact for the total, and distributed over the day
      // buckets by each day's share of the archived calls: the buckets have
      // no per-model axis, so the split is itself approximate — it keeps the
      // timeline adding up to the headline, which is what it is for.
      rollup.usd = roundCost((rollup.usd ?? 0) + delta)
      const archivedCalls = Object.values(rollup.byDay ?? {}).reduce((sum, bucket) => sum + (bucket.calls ?? 0), 0)
      if (archivedCalls > 0) {
        // Distributed by each day's share of the archived calls — the buckets
        // have no per-model axis, so the split is itself approximate; it
        // exists to keep the timeline adding up to the headline. Both ends
        // are roundCost-rounded aggregates whose sum already drifts cents
        // from folding, so no residue juggling.
        for (const bucket of Object.values(rollup.byDay)) {
          bucket.usd = roundCost((bucket.usd ?? 0) + delta * ((bucket.calls ?? 0) / archivedCalls))
        }
      }
      changed = true
    }
    if (!changed) return
    rollup.priced = Object.values(rollup.byModel ?? {}).every((row) => !row || row.priced !== false)
    ringChanged()
    persistRollup()
  }

  /**
   * A call nothing could price means magpie's list has moved — a model it
   * started pricing, or one it gained since the hourly window opened — so ask
   * for the list again and price the rows recorded without a cost once it
   * lands. Fire-and-forget: a record is never held open for the network, and
   * the throttle and single-flight live in `syncPrices` (lib/pricing.js).
   */
  let syncingPrices = null
  function syncPricesAfterMiss() {
    if (syncingPrices) return
    syncingPrices = syncPrices()
      .then((moved) => { if (moved) repriceUnpriced() })
      .catch(() => {})
      .finally(() => { syncingPrices = null })
  }

  /** Rebuild `bySession` from the current ring (used after load/eviction). */
  function rebuildSessionIndex() {
    bySession.clear()
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (!rec || !rec.sessionId) continue
      const list = bySession.get(rec.sessionId)
      if (list) list.push(i)
      else bySession.set(rec.sessionId, [i])
    }
  }

  // ── delegated sessions ────────────────────────────────────────────────────
  //
  // A subagent's calls are recorded against ITS session id, so one session's
  // own records are only part of what the conversation cost: the dock would
  // report the main agent's share and drop every delegate. The parent link is
  // in the session headers the host persists, not in the records (they carry
  // the child's id and nothing else), so the tree is read from session-query
  // and cached — a header listing walks every session, and the dock asks on a
  // short cadence.
  const LINEAGE_TTL_MS = 2000
  let lineage = { at: 0, children: new Map(), live: new Set(), incomplete: true }
  let lineageRead = null

  /** Wait for shared work without allowing an abandoned request to hang. */
  function waitUntil(promise, signal) {
    if (!signal) return promise
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const abort = () => { cleanup(); reject(signal.reason) }
      const cleanup = () => signal.removeEventListener('abort', abort)
      signal.addEventListener('abort', abort, { once: true })
      promise.then((value) => { cleanup(); resolve(value) }, (error) => { cleanup(); reject(error) })
      if (signal.aborted) abort()
    })
  }

  /** Parent session id → child session ids, as last read from the headers. */
  async function lineageChildren(signal) {
    signal?.throwIfAborted()
    if (Date.now() - lineage.at < LINEAGE_TTL_MS) return lineage
    const sessionQuery = ctx.get('sessionQuery')
    if (!sessionQuery || typeof sessionQuery.listSessions !== 'function') return { ...lineage, incomplete: true }
    if (!lineageRead) {
      const read = { controller: new AbortController(), waiters: 0, done: false }
      lineageRead = read
      read.promise = (async () => {
        const timeout = AbortSignal.timeout(5000)
        const listingSignal = AbortSignal.any([read.controller.signal, timeout])
        try {
          const listed = await waitUntil(Promise.resolve().then(() => sessionQuery.listSessions(listingSignal)), listingSignal)
          if (!Array.isArray(listed)) throw new Error('invalid session listing')
          const children = new Map()
          const live = new Set()
          for (const entry of listed) {
            const header = entry?.header
            const id = typeof header?.id === 'string' ? header.id : undefined
            if (id && entry.live) live.add(id)
            // DSH 0.3 classifies a Session by `origin`; `parentSession` alone
            // also names a side conversation or a historical fork's source.
            // Only subagents delegate work, at any depth.
            const parent = typeof header?.parentSession === 'string' ? header.parentSession : undefined
            if (!id || !parent || header?.origin !== 'subagent') continue
            const known = children.get(parent)
            if (known) known.push(id)
            else children.set(parent, [id])
          }
          for (const id of live) if (!lineage.live.has(id)) sessionLogReads.delete(id)
          lineage = { at: Date.now(), children, live, incomplete: false }
          return lineage
        } catch {
          return { ...lineage, incomplete: true }
        } finally {
          read.done = true
          if (lineageRead === read) lineageRead = null
        }
      })()
    }
    const read = lineageRead
    read.waiters++
    try { return await waitUntil(read.promise, signal) }
    finally {
      if (--read.waiters === 0 && !read.done) {
        if (lineageRead === read) lineageRead = null
        read.controller.abort()
      }
    }
  }

  /** Every session delegated from `sessionId`, at any depth. */
  async function delegatedSessions(sessionId, signal) {
    if (!sessionId) return []
    const tree = await lineageChildren(signal)
    const children = tree.children
    const seen = new Set([sessionId])
    const out = []
    if (tree.incomplete) out.incomplete = true
    const stack = (children.get(sessionId) ?? []).slice()
    while (stack.length) {
      const id = stack.pop()
      if (seen.has(id)) continue
      seen.add(id)
      out.push(id)
      for (const child of children.get(id) ?? []) stack.push(child)
    }
    return out
  }

  // Share session reads across all reports. Prepared logs change infrequently;
  // live sessions get a short TTL and capture invalidates their exact entry.
  const sessionLogReads = new Map()
  const LOG_READ_LIMIT = 8
  let activeLogReads = 0
  const logReadQueue = []

  async function withLogReadSlot(signal, operation, priority = false) {
    signal.throwIfAborted()
    if (activeLogReads >= LOG_READ_LIMIT) {
      await new Promise((resolve, reject) => {
        const item = { resolve, reject }
        const abort = () => {
          const i = logReadQueue.indexOf(item)
          if (i >= 0) logReadQueue.splice(i, 1)
          reject(signal.reason)
        }
        item.wake = () => { signal.removeEventListener('abort', abort); resolve() }
        signal.addEventListener('abort', abort, { once: true })
        if (priority) {
          const firstNormal = logReadQueue.findIndex((queued) => !queued.priority)
          item.priority = true
          if (firstNormal < 0) logReadQueue.push(item)
          else logReadQueue.splice(firstNormal, 0, item)
        } else logReadQueue.push(item)
      })
    } else activeLogReads++
    try {
      signal.throwIfAborted()
      return await operation()
    } finally {
      const next = logReadQueue.shift()
      if (next) next.wake()
      else activeLogReads--
    }
  }

  function waitForLogRead(id, read, signal) {
    if (signal?.aborted) {
      if (read.waiters === 0 && !read.done) {
        if (sessionLogReads.get(id) === read) sessionLogReads.delete(id)
        read.controller.abort()
      }
      signal.throwIfAborted()
    }
    read.waiters++
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', abort)
        if (--read.waiters === 0 && !read.done) {
          if (sessionLogReads.get(id) === read) sessionLogReads.delete(id)
          read.controller.abort()
        }
        fn(value)
      }
      const abort = () => finish(reject, signal.reason)
      signal?.addEventListener('abort', abort, { once: true })
      read.records.then((value) => finish(resolve, value), (error) => finish(reject, error))
      if (signal?.aborted) abort()
    })
  }

  /** Prefer captured prices; recover sessions no longer in the detailed ring. */
  async function recordsOfSessionIds(ids, signal) {
    const sessionQuery = ctx.get('sessionQuery')
    const batches = new Array(ids.length)
    let incomplete = !!ids.incomplete
    let cursor = 0
    signal?.throwIfAborted()
    async function readNext() {
      while (cursor < ids.length) {
        signal?.throwIfAborted()
        const index = cursor++
        const id = ids[index]
        if (typeof id !== 'string' || !id) continue
        const captured = () => bySession.get(id)?.map((i) => records[i])
        const current = captured()
        if (rollup.calls === 0 && !rollup.pendingRecords?.length) {
          batches[index] = current
          continue
        }
        if (typeof sessionQuery?.observeSession !== 'function') {
          incomplete = true
          batches[index] = current
          continue
        }

        signal?.throwIfAborted()
        let read = sessionLogReads.get(id)
        if (!read || read.until <= Date.now()) {
          read = { until: Infinity, controller: new AbortController(), waiters: 0, done: false }
          sessionLogReads.set(id, read)
          read.records = withLogReadSlot(read.controller.signal, () => readSessionSamples(
            sessionQuery, id, AbortSignal.any([read.controller.signal, AbortSignal.timeout(5000)]), true,
          )).then(({ samples, source }) => {
            read.controller.signal.throwIfAborted()
            read.until = Date.now() + (source === 'prepared' && !lineage.live.has(id) ? 300_000 : 30_000)
            return { records: samples.map((sample) => recordFromSample(id, sample)), incomplete: false }
          }).catch(() => {
            if (sessionLogReads.get(id) === read) sessionLogReads.delete(id)
            return { records: [], incomplete: true }
          }).finally(() => { read.done = true })
        } else {
          // Touch successful entries so the size cap evicts least-recently used.
          sessionLogReads.delete(id)
          sessionLogReads.set(id, read)
        }
        const result = await waitForLogRead(id, read, signal)
        if (result.incomplete) incomplete = true
        const recovered = result.records
        if (recovered.some(isMagpieGroup)) requestLedger()
        for (const rec of recovered) if (isMagpieGroup(rec)) priceRecord(rec, true)
        const retained = captured()
        if (!retained?.length) {
          batches[index] = recovered
          continue
        }
        // Log usage is timestamped at completion; captured calls are stamped
        // at start. Recover only the prefix that finished before any retained
        // call could have begun, preserving captured prices without overlap.
        const firstRetained = retained.reduce((first, rec) => Math.min(first, rec.time), Infinity)
        batches[index] = recovered.filter((rec) => rec.time < firstRetained).concat(retained)
      }
    }
    // Large delegation trees can contain hundreds of archived sessions. A
    // single deadline across serial reads dropped the tail of those trees.
    await Promise.all(Array.from({ length: Math.min(8, ids.length) }, readNext))
    for (const [id, read] of sessionLogReads) {
      if (read.done && (read.until <= Date.now() || sessionLogReads.size > 2048)) sessionLogReads.delete(id)
    }
    const selected = batches.flatMap((batch) => batch ?? [])
    const selectedClaims = createRouteClaims(selected)
    // Recovered log rows are views of archived calls, not extra canonical
    // claims. Still reject duplicate IDs within this actual report scope.
    const result = selected.map((rec) => isMagpieGroup(rec) && rec.responseId && selectedClaims.count(rec.responseId) > 1
      ? { ...rec, usd: null, priced: false, pricingSource: 'pending', actualProvider: null, actualModel: null, displayName: rec.model }
      : rec)
    if (incomplete) result.incomplete = true
    return result
  }

  /**
   * Write the ring to the JSONL file (ordered through a queue).
   *
   * The file is append-only in the common case. Rewriting all of it on every
   * captured call is O(n) per call: at a full ring that is ~10 MB of write
   * amplification for one new line, and it grows with the history it is
   * supposed to be cheap to keep. Eviction does not force a rewrite either —
   * it leaves the evicted lines in place and records how many to skip — so the
   * append path keeps working after the ring fills, which is when it matters.
   * A full rewrite happens only when the dead prefix has grown to the size of
   * the ring, or when a backfill has resorted the whole thing.
   */
  function persist() {
    if (loading) return
    // Read the intent here, not inside the async body: an eviction landing
    // while a write is in flight would otherwise have its rewrite request
    // cleared by that write, leaving the file reconciled by an append it
    // cannot be reconciled by.
    const rewrite = persistRewrite
    persistRewrite = false
    persistQueue = persistQueue.then(async () => {
      const file = recordsFile()
      // Everything this task records about the file is derived BEFORE the write
      // and applied as a delta. Calls keep arriving during the await, so reading
      // `records.length` afterwards credits the file with records it does not
      // contain — and they are then skipped forever.
      if (!rewrite) {
        const fresh = records.slice(persistedCount)
        if (fresh.length === 0) return
        const text = fresh.map((r) => JSON.stringify(r)).join('\n') + '\n'
        persistedCount += fresh.length
        try {
          // Unlocked on purpose: an append is not a read-modify-write, and
          // POSIX makes a single small `O_APPEND` write atomic, so two writers
          // interleave whole lines rather than corrupting each other's.
          await appendFilePrivate(file, text)
        } catch (error) {
          persistedCount = Math.max(0, persistedCount - fresh.length)
          throw error
        }
        return
      }
      const count = records.length
      const skipBefore = rollup.fileSkip
      const text = count === 0 ? '' : records.map((r) => JSON.stringify(r)).join('\n') + '\n'
      // A rewrite replaces the whole file, so it takes the lock: an append
      // landing between this read of the ring and the rename would otherwise
      // be erased with no trace.
      await withFileLock(file, () => writeFileAtomic(file, text))
      // The file now starts at the ring's first record — except for whatever
      // was evicted while the write was in flight, whose lines are inside what
      // was just written and are a dead prefix of it.
      rollup.fileSkip -= skipBefore
      persistedCount = Math.max(0, count - rollup.fileSkip)
      persistRollup()
    }).catch(() => {
      // Persistence is best-effort, but a dropped rewrite is not: without it
      // the next append would extend a file that no longer matches the ring.
      if (rewrite) persistRewrite = true
    })
  }

  /**
   * The one-hour cache-write count a usage report carried, as a record field —
   * or nothing, so records from routes without the split stay byte-identical.
   */
  function longCacheWrites(usage) {
    const long = cacheWrite1hOf(usage)
    return long > 0 ? { cacheWrite1hTokens: long } : {}
  }

  /** Price one call at its own timestamp; store USD. Idempotent. */
  function priceRecord(rec, refresh = false) {
    if (isMagpieGroup(rec)) {
      if (!refresh && rec.pricingSource) return rec
      // Older captured records did not store response IDs. Preserve their
      // original amount as an explicitly unconfirmed legacy estimate.
      if (!rec.responseId && rec.usd != null && rec.pricingSource !== 'magpie-ledger') {
        rec.legacyUsd ??= rec.usd
        rec.priced = false
        rec.pricingSource = 'legacy'
        return rec
      }
      // A group can send each call to a differently priced provider. Never use
      // a guessed group rate: retain the old amount separately for audit and
      // wait for the gateway's exact client response ID.
      const duplicate = routeClaims().count(rec.responseId) > 1
      const match = duplicate ? null
        : resolveGroup({ clientResponseId: rec.responseId, sessionId: rec.sessionId, requestedModel: rec.model })
      // A reconnect or a staged history rebuild must not erase a previously
      // confirmed amount until the feed can establish whether it still exists.
      if (!duplicate && !match && rec.pricingSource === 'magpie-ledger' && !ledger.ready()) return rec
      if (rec.pricingSource !== 'magpie-ledger' && rec.usd != null && rec.legacyUsd === undefined) rec.legacyUsd = rec.usd
      if (rec.attr) {
        rec.legacyAttr ??= rec.attr
        delete rec.attr
      }
      rec.usd = match?.priced ? match.usd : null
      rec.priced = !!match?.priced
      rec.pricingSource = match?.priced ? 'magpie-ledger' : 'pending'
      rec.actualProvider = match?.actualProvider ?? null
      rec.actualModel = match?.actualModel ?? null
      rec.displayName = rec.model
      rec.base = null
      // The catalogue's per-model schedules never apply: a group row keeps no
      // rate card. The vendor that answered it can still bill by the hour —
      // DeepSeek's own API and Volcengine Ark's pay-as-you-go both do, at the
      // same windows — so the split comes from the vendor instead.
      rec.peak = vendorPeakStateOf(rec.actualProvider, rec.actualModel, rec.time)
      if (match) {
        if (match.cacheWrite1hTokens) rec.cacheWrite1hTokens = match.cacheWrite1hTokens
        else delete rec.cacheWrite1hTokens
      }
      return rec
    }
    if (rec.usd !== undefined && rec.usd !== null) return rec
    const priced = priceWithCatalog(rec)
    rec.usd = priced.usd
    rec.priced = priced.priced
    rec.displayName = priced.displayName
    rec.base = priced.base
    rec.peak = priced.peak
    return rec
  }

  /**
   * Attach the content-attribution map to a freshly captured record.
   *
   * Stored as `{ 'category|detail': usd }`, rounded — counts and dollars only,
   * never the text they were derived from. Skipped when the record could not
   * be priced (there is no bill to attribute) or when the request carried no
   * readable content.
   */
  function attachAttribution(rec, segments, outputChars) {
    if (!segments || !segments.length || !rec.priced || !(rec.usd > 0)) return
    try {
      const card = ratesFor(rec.model, rec.time)
      if (!card) return
      // The write zone at the rate this call's writes were actually bought at
      // (a one-hour write is dearer than the card's five-minute rate).
      const rates = { ...card, cacheCreationInputCostPerToken: cacheWriteRateOf(card, rec) }
      const raw = normalizeTo(attributeCost(segments, rec, outputChars, rates), rec.usd)
      const attr = {}
      for (const [key, usd] of Object.entries(raw)) {
        const rounded = roundCost(usd)
        if (rounded > 0) attr[key] = rounded
      }
      if (Object.keys(attr).length) rec.attr = attr
    } catch { /* attribution never blocks recording a call */ }
  }

  /** Record one model call (called from the llm/stream wrapper). */
  function recordCall(options, usage, startedAt, segments, outputChars, responseId) {
    const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : undefined
    if (sessionId) sessionLogReads.delete(sessionId)
    if (isMagpieGroup(options)) requestLedger()
    const rec = priceRecord({
      seq: recordSeq++,
      time: startedAt,
      sessionId,
      ...(responseId ? { responseId } : {}),
      provider: options?.provider ?? 'unknown',
      model: options?.model ?? 'unknown',
      // What the call was for. Ordinary conversation turns leave `purpose`
      // unset; the loop stamps 'compaction' / 'session-title' on the auxiliary
      // calls, which cost real money and are otherwise invisible — a long
      // session's compactions can outweigh the turns that triggered them.
      purpose: options?.purpose ?? 'agent',
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      ...longCacheWrites(usage),
      reasoningTokens: usage.reasoningTokens ?? 0,
    })
    attachAttribution(rec, segments, outputChars)
    records.push(rec)
    ringChanged()
    if (rec.responseId && routeClaims().count(rec.responseId) > 1) {
      for (const prior of records) {
        if (prior.responseId === rec.responseId && isMagpieGroup(prior)) priceRecord(prior, true)
      }
      if (rollup.pendingRecords?.length && refreshPending(rollup, (archived) => priceRecord(archived, true))) persistRollup()
      persistRewrite = true
    }
    if (!rec.priced && !isMagpieGroup(rec)) syncPricesAfterMiss()
    if (records.length > maxRecords) {
      // Eviction reindexes the whole ring (the indices below it just shifted).
      evictOldest(records.length - maxRecords)
    } else if (sessionId) {
      const list = bySession.get(sessionId)
      if (list) list.push(records.length - 1)
      else bySession.set(sessionId, [records.length - 1])
    }
    persist()
  }

  // ── capture: wrap the llm/stream waterfall, observe usage, pass chunks ────
  //
  // The live estimate is display-only and never enters a total. DSH 0.3 no
  // longer writes `assistant/chunk` events to the durable log: the settlement
  // events embed the compact stream, while an open attempt is published as
  // process-local `agent/assistant-stream` frames. Track those frames here and
  // pair them with the route of the `llm/stream` call that owns them; the API
  // poll reads the resulting estimate. Clearing happens before `recordCall`, so
  // a detail fold can never contain both the estimate and its settled record.
  const LIVE_CHARS_PER_TOKEN = 4
  const LIVE_PUBLISH_CHARS = 64
  const MAX_LIVE_SESSIONS = 64
  /** sessionId → { model, provider, token } for the conversation call in flight. */
  const liveRoutes = new Map()
  /** sessionId → { attemptId, turn, step, time, chars, model, provider, token }. */
  const liveAttempts = new Map()
  let liveTokenSeq = 0

  function isConversationCall(options) {
    return options?.purpose == null || options.purpose === 'agent'
  }

  /** Assistant output characters carried by one streamed chunk. */
  function liveCharsOfChunk(chunk) {
    if (!chunk || typeof chunk.type !== 'string') return 0
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      return typeof chunk.text === 'string' ? chunk.text.length : 0
    }
    if (chunk.type === 'tool-call-delta') {
      return (typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta.length : 0)
        + (typeof chunk.name === 'string' ? chunk.name.length : 0)
    }
    return 0
  }

  function putLiveAttempt(sessionId, attempt) {
    liveAttempts.set(sessionId, attempt)
    if (liveAttempts.size <= MAX_LIVE_SESSIONS) return
    for (const key of liveAttempts.keys()) {
      if (key === sessionId) continue
      liveAttempts.delete(key)
      if (liveAttempts.size <= MAX_LIVE_SESSIONS) break
    }
  }

  function startLiveAttempt(sessionId, frame) {
    const route = liveRoutes.get(sessionId)
    putLiveAttempt(sessionId, {
      attemptId: frame?.attemptId ?? null,
      turn: Number.isFinite(frame?.turn) ? frame.turn : null,
      step: Number.isFinite(frame?.step) ? frame.step : null,
      time: 0,
      chars: 0,
      model: route?.model ?? null,
      provider: route?.provider ?? null,
      token: route?.token ?? null,
    })
  }

  function advanceLiveAttempt(sessionId, frame) {
    let attempt = liveAttempts.get(sessionId)
    const route = liveRoutes.get(sessionId)
    const frameAttemptId = frame?.attemptId ?? null
    if (!attempt || (frameAttemptId !== null && attempt.attemptId !== frameAttemptId)) {
      attempt = {
        attemptId: frameAttemptId,
        turn: Number.isFinite(frame?.turn) ? frame.turn : null,
        step: Number.isFinite(frame?.step) ? frame.step : null,
        time: 0,
        chars: 0,
        model: route?.model ?? null,
        provider: route?.provider ?? null,
        token: route?.token ?? null,
      }
      putLiveAttempt(sessionId, attempt)
    }
    if (attempt.model === null && route) {
      attempt.model = route.model
      attempt.provider = route.provider
      attempt.token = route.token
    }
    const chars = liveCharsOfChunk(frame?.chunk)
    if (chars === 0) return
    if (!attempt.time && Number.isFinite(frame?.time)) attempt.time = frame.time
    attempt.chars += chars
  }

  function endLiveAttempt(sessionId, attemptId) {
    const attempt = liveAttempts.get(sessionId)
    if (!attempt) return
    if (attemptId != null && attempt.attemptId != null && attempt.attemptId !== attemptId) return
    liveAttempts.delete(sessionId)
  }

  function clearLiveForSession(sessionId, token = null) {
    if (token !== null && liveRoutes.get(sessionId)?.token === token) liveRoutes.delete(sessionId)
    const attempt = liveAttempts.get(sessionId)
    if (attempt && (token === null || attempt.token === token || attempt.token === null)) {
      liveAttempts.delete(sessionId)
    }
  }

  /** The open attempt's estimate, or null when nothing has streamed enough. */
  function liveEstimateOf(sessionId) {
    const attempt = typeof sessionId === 'string' ? liveAttempts.get(sessionId) : null
    if (!attempt || attempt.chars < LIVE_PUBLISH_CHARS) return null
    const shown = Math.floor(attempt.chars / LIVE_PUBLISH_CHARS) * LIVE_PUBLISH_CHARS
    const outputTokens = Math.ceil(shown / LIVE_CHARS_PER_TOKEN)
    const model = attempt.model ?? liveRoutes.get(sessionId)?.model ?? null
    let usd = null
    // A routed group has no output rate until the gateway ledger can match
    // the response later; without a ledger the catalogue is the only source.
    if (model && !(ledger && model.startsWith('group/'))) {
      const result = pricing.priceRecord({
        model,
        time: attempt.time || Date.now(),
        inputTokens: 0,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
      })
      usd = result?.usd ?? null
    }
    const provider = attempt.provider ?? liveRoutes.get(sessionId)?.provider ?? null
    return { turn: attempt.turn, step: attempt.step, outputTokens, usd, provider, model }
  }

  ctx.on('agent/assistant-stream', (payload) => {
    const sessionId = payload?.agent?.session?.id
    if (typeof sessionId !== 'string') return
    const frame = payload?.frame
    if (frame?.type === 'start') startLiveAttempt(sessionId, frame)
    else if (frame?.type === 'chunk') advanceLiveAttempt(sessionId, frame)
    else if (frame?.type === 'end') endLiveAttempt(sessionId, frame.attemptId)
  }, { global: true })
  ctx.on('agent/disposed', (payload) => {
    const sessionId = payload?.agent?.session?.id
    if (typeof sessionId !== 'string') return
    liveAttempts.delete(sessionId)
    liveRoutes.delete(sessionId)
  }, { global: true })

  ctx.on('llm/stream', (options, next) => {
    const source = next()
    const startedAt = Date.now()
    const trackedSession = typeof options?.sessionId === 'string' && isConversationCall(options) ? options.sessionId : null
    const routeToken = trackedSession ? ++liveTokenSeq : null
    if (trackedSession) {
      liveRoutes.set(trackedSession, {
        model: typeof options?.model === 'string' ? options.model : null,
        provider: typeof options?.provider === 'string' ? options.provider : null,
        token: routeToken,
      })
    }
    let usage = null
    let responseId = null
    // Categorize the request while it is in hand — the content is a pure
    // function of this call and is gone once the stream ends. Only the counts
    // survive; no prompt text is kept or persisted.
    let segments = null
    try { segments = segmentsOf(options) } catch { /* attribution is best-effort */ }
    // Output split (visible text vs thinking) as observed on the wire, since
    // the usage chunk reports one output total for both.
    const outputChars = { text: 0, reasoning: 0 }

    async function* observe() {
      try {
        for await (const chunk of source) {
          if (chunk && chunk.type === 'usage' && chunk.usage) usage = chunk.usage
          else if (chunk && chunk.type === 'finish') {
            const response = chunk.replayState?.response
            if (response?.kind === 'pi-ai' && typeof response.responseId === 'string') responseId = response.responseId
          }
          else if (chunk && chunk.type === 'text-delta') outputChars.text += (chunk.text ?? '').length
          else if (chunk && chunk.type === 'reasoning-delta') outputChars.reasoning += (chunk.text ?? '').length
          yield chunk
        }
      } finally {
        // Clear the open estimate before the settled record lands (see above).
        if (trackedSession) clearLiveForSession(trackedSession, routeToken)
        if (usage) recordCall(options, usage, startedAt, segments, outputChars, responseId)
      }
    }
    return observe()
  })

  // ── aggregations ──────────────────────────────────────────────────────────
  /**
   * The earliest instant a rolling window covers; 0 for all history.
   *
   * The rolling convention lives here so `windowOf` is the only place that has
   * to think about it.
   */
  const sinceOf = (rangeDays) => (rangeDays > 0 ? Date.now() - rangeDays * 86400000 : 0)

  /**
   * The half-open interval `[since, until)` a request asks for.
   *
   * Two kinds of window reach the host and they are not the same question:
   * `rangeDays` counts back from now (ROLLING — 1 is the last 24 hours), while
   * `day` names a whole CALENDAR day on this host's clock. Only the calendar
   * day has an end, and that end is the point: yesterday must not include the
   * calls made this morning, which no count of days back can express. Every
   * aggregator takes the resolved window, so no two of them can disagree about
   * what the report is showing.
   */
  function windowOf(source) {
    const named = typeof source?.day === 'string' ? resolveDay(source.day) : null
    if (named !== null) {
      return { since: dayStart(named), until: dayStart(shiftDay(named, 1)), day: named, days: 0, all: false }
    }
    const days = Number.isFinite(Number(source?.rangeDays)) ? Number(source.rangeDays) : 30
    return { since: sinceOf(days), until: Infinity, day: null, days, all: days <= 0 }
  }

  /** Everything, plus the rollup that stands in for what the ring forgot. */
  const ALL_TIME = { since: 0, until: Infinity, day: null, days: 0, all: true }

  /** Is a record inside the window? Half-open, so a day never double-counts. */
  const inWindow = (time, win) => time >= win.since && time < win.until

  /**
   * Per-model fold of a record subset (all amounts USD).
   *
   * `withRollup` folds in what the ring has already forgotten. It belongs to
   * whole-history scopes only — a session or a date range must not inherit
   * totals from records it never contained.
   */
  function foldRecords(list, win = ALL_TIME, withRollup = false, byProvider = false) {
    const acc = emptyFold()
    for (const rec of list) {
      if (!inWindow(rec.time, win)) continue
      priceRecord(rec)
      foldOne(acc, rec)
    }
    if (withRollup) mergeFold(acc, reportingRollup())
    const rawRows = Object.values(acc.byModel)
    // The dock groups by billing provider before combining equal display names.
    // A report's dominant provider cannot represent a mixed-currency model.
    const formatModelRows = (rows) => (byProvider ? rows : mergeModelRows(rows))
      .map((row) => ({
        ...row,
        usd: roundCost(row.usd),
        peakUsd: roundCost(row.peakUsd),
        offPeakUsd: roundCost(row.offPeakUsd),
        // The rate card's currency is a display rule, so it follows the
        // current config rather than whatever was stamped at capture time:
        // records priced before `rateCurrency` was set render the same way.
        base: row.base ? { ...row.base, currency: currencyFor(row.model) } : null,
      }))
      .sort((a, b) => b.usd - a.usd)
    const groupRoutes = foldGroupRoutes(rawRows)
    const directModels = groupRoutes.length
      ? formatModelRows(rawRows.filter((row) => typeof row?.model !== 'string' || !row.model.startsWith('group/')))
      : null
    return {
      calls: acc.calls,
      tokens: acc.uncachedInputTokens + acc.outputTokens,
      uncachedInputTokens: acc.uncachedInputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      outputTokens: acc.outputTokens,
      totalUsd: roundCost(acc.usd),
      peakUsd: roundCost(acc.peakUsd),
      offPeakUsd: roundCost(acc.offPeakUsd),
      peakCalls: acc.peakCalls,
      offPeakCalls: acc.offPeakCalls,
      priced: acc.priced && !list.incomplete,
      ...(list.incomplete ? { incomplete: true } : {}),
      byModel: formatModelRows(rawRows),
      groupRoutes,
      ...(directModels ? { directModels } : {}),
      byPurpose: Object.values(acc.byPurpose)
        .map((row) => ({ ...row, usd: roundCost(row.usd) }))
        .sort((a, b) => b.usd - a.usd),
    }
  }

  /** All-time totals including the rollup, memoised for the dock's 8s poll. */
  function allTimeTotals() {
    if (allTimeCache && allTimeCache.version === ringVersion) return allTimeCache.value
    const value = foldRecords(records, ALL_TIME, true)
    allTimeCache = { version: ringVersion, value }
    return value
  }

  /**
   * Fold per-record attribution maps into the category → detail tree the
   * dashboard renders.
   *
   * `attributedUsd` is deliberately reported next to the range total: records
   * captured before this feature existed carry no attribution and can never
   * gain one (the content is not stored), so the UI must be able to say what
   * share of the bill the tree actually covers instead of implying it is all
   * of it.
   */
  function attribution(list, win = ALL_TIME, withRollup = true) {
    const byCat = new Map()
    let attributedUsd = 0
    let totalUsd = 0
    let attributedCalls = 0
    let calls = 0
    // An attribution key is `category|detail`, with a bare key meaning the
    // category has no detail axis. Splitting it in one place keeps the live
    // records and the rollup reading the same convention.
    function addAttr(key, usd) {
      const split = key.indexOf('|')
      const cat = split > 0 ? key.slice(0, split) : key
      const sub = split > 0 ? key.slice(split + 1) : '—'
      let row = byCat.get(cat)
      if (!row) {
        row = { cat, usd: 0, children: new Map() }
        byCat.set(cat, row)
      }
      row.usd += usd
      row.children.set(sub, (row.children.get(sub) ?? 0) + usd)
      attributedUsd += usd
    }
    for (const rec of list) {
      if (!inWindow(rec.time, win)) continue
      priceRecord(rec)
      calls++
      totalUsd += rec.usd ?? 0
      if (!rec.attr) continue
      attributedCalls++
      for (const [key, usd] of Object.entries(rec.attr)) addAttr(key, usd)
    }
    // Attribution the ring has forgotten. Only whole-history scopes get it —
    // a rollup entry has no timestamp finer than the day it was folded on.
    if (win.all && withRollup) {
      for (const [key, usd] of Object.entries(reportingRollup().attr)) addAttr(key, usd)
    }
    // Fold the long tail: a category with 30 one-off MCP tool names is a wall
    // of noise, and the folded row keeps the full amount rather than dropping it.
    const MAX_CHILDREN = 6
    const categories = [...byCat.values()]
      .map((row) => {
        const children = [...row.children.entries()]
          .map(([sub, usd]) => ({ sub, usd }))
          .sort((a, b) => b.usd - a.usd)
        let shown = children
        if (children.length > MAX_CHILDREN) {
          const rest = children.slice(MAX_CHILDREN - 1)
          // A flag and a count, not a sentence. This row used to carry the
          // Chinese label itself, which put one untranslated string in the
          // middle of the English report — and broke the rule the rest of this
          // file keeps, that the host stores ids (a storage format) and the
          // browser owns every word the user reads. `sub` stays a plain row
          // key; `folded` is what the client renders from.
          shown = children.slice(0, MAX_CHILDREN - 1).concat({
            sub: 'other',
            usd: rest.reduce((sum, c) => sum + c.usd, 0),
            folded: true,
            count: rest.length,
          })
        }
        return {
          cat: row.cat,
          usd: roundCost(row.usd),
          children: shown.map((c) => ({ ...c, usd: roundCost(c.usd) })),
        }
      })
      .sort((a, b) => b.usd - a.usd)
    return {
      categories,
      attributedUsd: roundCost(attributedUsd),
      attributedCalls,
      rangeUsd: roundCost(totalUsd),
      rangeCalls: calls,
    }
  }

  /**
   * Spend rate and what peak hours are costing.
   *
   * The projection divides by the number of days actually OBSERVED, not by the
   * requested range: a 30-day window holding two days of history would
   * otherwise report a daily average 15x too low and forecast accordingly.
   *
   * `peakExtraUsd` re-prices every peak-window call at the same period's
   * off-peak rates and takes the difference — the real, already-paid premium
   * for when the work ran, not a share of the bill. It only exists for models
   * that bill peak/off-peak at all (DeepSeek's first-party API today).
   */
  function forecast(list, win = ALL_TIME) {
    const days = new Set()
    let first = Infinity
    let last = 0
    let usd = 0
    let peakUsd = 0
    let peakExtraUsd = 0
    for (const rec of list) {
      if (!inWindow(rec.time, win)) continue
      priceRecord(rec)
      usd += rec.usd ?? 0
      days.add(dayKeyOf(rec.time))
      if (rec.time < first) first = rec.time
      if (rec.time > last) last = rec.time
      if (rec.peak !== 'peak') continue
      peakUsd += rec.usd ?? 0
      // A ledger-confirmed group call carries its exact cost and no rate
      // card, but the vendors that bill by the hour charge exactly double in
      // the peak window, so the premium is half of what the call cost.
      if (rec.pricingSource === 'magpie-ledger') {
        if (rec.usd > 0) peakExtraUsd += rec.usd * (1 - 1 / VENDOR_PEAK_FACTOR)
        continue
      }
      const offPeak = offPeakRatesFor(rec.model, rec.time)
      const paid = ratesFor(rec.model, rec.time)
      if (!offPeak || !paid || !(rec.usd > 0)) continue
      // Same tokens, cheap-window card. Ratio rather than a re-run of the
      // full cost function: the record's stored cost is the ground truth and
      // the token mix is already baked into it.
      const tokens = {
        input: (rec.inputTokens ?? 0),
        read: (rec.cacheReadTokens ?? 0),
        write: (rec.cacheWriteTokens ?? 0),
        out: (rec.outputTokens ?? 0),
      }
      const at = (r) => tokens.input * r.inputCostPerToken
        + tokens.read * r.cacheReadInputCostPerToken
        + tokens.write * cacheWriteRateOf(r, rec)
        + tokens.out * r.outputCostPerToken
      const paidUsd = at(paid)
      const cheapUsd = at(offPeak)
      if (paidUsd > 0 && cheapUsd < paidUsd) peakExtraUsd += (paidUsd - cheapUsd) / paidUsd * rec.usd
    }
    // Span the history actually covers, so one busy day does not read as a
    // sustained daily rate.
    const spanDays = last > first ? Math.max(1, Math.ceil((last - first) / 86400000)) : days.size || 0
    const observedDays = Math.max(days.size, spanDays)
    const perDayUsd = observedDays > 0 ? usd / observedDays : 0
    return {
      observedDays,
      activeDays: days.size,
      perDayUsd: roundCost(perDayUsd),
      per30dUsd: roundCost(perDayUsd * 30),
      peakExtraUsd: roundCost(peakExtraUsd),
      peakUsd: roundCost(peakUsd),
    }
  }

  /**
   * Spend per session, most expensive first.
   *
   * A session is the unit a user actually recognises ("that refactor cost me
   * more than the whole week's chat"), which no per-model or per-day view
   * surfaces. Titles are not stored with records, so the browser resolves them
   * from its own session list — the host only knows ids.
   *
   * Calls made without a `sessionId` (a plugin calling `ctx.llm.stream` on its
   * own, such as an auto-review before a tool call) belong to no session and
   * no turn, so they come back as one separate `noSession` row: without it the
   * split silently sums to less than the total above it.
   */
  function sessionSplit(list, win = ALL_TIME, limit = 8) {
    const rows = new Map()
    let noSession = null
    for (const rec of list) {
      if (!inWindow(rec.time, win)) continue
      if (!rec.sessionId) {
        priceRecord(rec)
        noSession ??= { usd: 0, calls: 0, lastAt: 0 }
        noSession.usd += rec.usd ?? 0
        noSession.calls++
        if (rec.time > noSession.lastAt) noSession.lastAt = rec.time
        continue
      }
      priceRecord(rec)
      const row = rows.get(rec.sessionId) ?? { sessionId: rec.sessionId, usd: 0, calls: 0, lastAt: 0 }
      row.usd += rec.usd ?? 0
      row.calls++
      if (rec.time > row.lastAt) row.lastAt = rec.time
      rows.set(rec.sessionId, row)
    }
    return {
      bySession: [...rows.values()]
        .map((row) => ({ ...row, usd: roundCost(row.usd) }))
        .sort((a, b) => b.usd - a.usd)
        .slice(0, limit),
      noSession: noSession && { ...noSession, usd: roundCost(noSession.usd) },
    }
  }

  /**
   * Spend over the periods a budget can be set against.
   *
   * Computed on the host from the same records the rest of the report uses, so
   * a budget bar can never disagree with the totals above it. Day and month
   * boundaries follow the HOST's local calendar: a budget is a human intention
   * about "this month", and the user's month is the one on their wall.
   */
  function periodTotals(list) {
    const now = new Date()
    const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
    const monthKey = (d) => `${d.getFullYear()}-${d.getMonth()}`
    const today = dayKey(now)
    const month = monthKey(now)
    let dayUsd = 0
    let monthUsd = 0
    let allUsd = 0
    const pending = { day: false, month: false, all: rollup.priced === false }
    for (const rec of list) {
      priceRecord(rec)
      const usd = rec.usd ?? 0
      const unknown = rec.priced === false || rec.usd == null
      allUsd += usd
      pending.all ||= unknown
      const at = new Date(rec.time)
      if (monthKey(at) === month) {
        monthUsd += usd
        pending.month ||= unknown
        if (dayKey(at) === today) { dayUsd += usd; pending.day ||= unknown }
      }
    }
    // The rollup's per-day buckets carry the forgotten records. Day and month
    // are host-local, so each bucket is tested against the local calendar —
    // from its own local midnight, not a UTC instant, which lands on the
    // neighbouring day in a zone more than twelve hours off UTC. (A bucket
    // written while keys were still UTC dates is read as that date, local.)
    for (const [day, row] of Object.entries(reportingRollup().byDay)) {
      const at = new Date(dayStart(day))
      allUsd += row.usd
      pending.all ||= !!row.pending
      if (monthKey(at) === month) {
        monthUsd += row.usd
        pending.month ||= !!row.pending
        if (dayKey(at) === today) { dayUsd += row.usd; pending.day ||= !!row.pending }
      }
    }
    return { day: roundCost(dayUsd), month: roundCost(monthUsd), all: roundCost(allUsd), pending }
  }

  /**
   * Add a record's cost to its bucket's per-model split, keyed like `byModel`.
   *
   * Kept beside the bucket rather than in `addBucket`, which also feeds the
   * persisted rollup: an archived day keeps its total and no split, and the
   * chart draws the difference as an "archived" segment rather than guessing.
   */
  function addModelShare(bucket, rec) {
    const models = bucket.models ?? (bucket.models = {})
    const key = modelKeyOf(rec)
    models[key] = (models[key] ?? 0) + (rec.usd ?? 0)
  }

  /** A bucket on the wire: money rounded, the split rounded with it. */
  function roundBucket(row) {
    const models = {}
    for (const [key, usd] of Object.entries(row.models ?? {})) models[key] = roundCost(usd)
    return { ...row, usd: roundCost(row.usd), models }
  }

  /** Global timeline buckets (by host-local day, then by hour) for the dashboard. */
  function timeline(list, win = ALL_TIME, withRollup = true) {
    const byDay = {}
    const byHour = {}
    for (const rec of list) {
      if (!inWindow(rec.time, win)) continue
      priceRecord(rec)
      const day = dayKeyOf(rec.time)
      addBucket(byDay, day, { day }, rec)
      addModelShare(byDay[day], rec)
      const hour = hourKeyOf(rec.time)
      addBucket(byHour, hour, { hour }, rec)
      addModelShare(byHour[hour], rec)
    }
    // Days the ring no longer holds still belong on the chart, when the window
    // covers them. A bucket is a whole day, so it is tested as one. Copied with
    // its own (absent) split, never sharing the live bucket's object.
    for (const [day, row] of Object.entries(withRollup ? reportingRollup().byDay : {})) {
      if (!dayInWindow(day, win)) continue
      mergeBucket(byDay, day, { usd: row.usd, calls: row.calls, tokens: row.tokens, day })
    }
    // Every day of the window comes back, the quiet ones as zeros, so a bar's
    // position on the chart is its date and a gap reads as a gap. A bounded
    // window runs from its first day to today (or to its end); all time runs
    // across the data it has, so a session finished a month ago does not
    // trail a month of empty days.
    const keys = Object.keys(byDay).sort()
    const firstDay = win.all ? keys[0] : dayKeyOf(win.since)
    const lastDay = win.all ? keys[keys.length - 1] : dayKeyOf(Math.min(win.until - 1, Date.now()))
    if (firstDay && lastDay) {
      // Bounded by count as well as by date: an absurd stored timestamp must
      // not turn one request into a hundred thousand empty days.
      for (let day = firstDay, n = 0; day <= lastDay && n < 4000; day = shiftDay(day, 1), n++) {
        if (!byDay[day]) byDay[day] = { day, usd: 0, calls: 0, tokens: 0 }
      }
    }
    const days = Object.values(byDay)
      .map(roundBucket)
      .sort((a, b) => a.day.localeCompare(b.day))
    // A window of a day or less is drawn by the hour, so its hours come back
    // dense — the quiet ones as zeros — and the chart's bars sit at their real
    // position on the clock instead of closing up around the busy ones. Built
    // here because the hour keys are on the host's clock, not the browser's.
    if (win.day || (win.days > 0 && win.days <= 1)) {
      const end = Math.min(win.until, Date.now())
      // The top of the window's first LOCAL hour: flooring the epoch by 3600000
      // would floor to a UTC hour, which is half past in a +05:30 zone.
      const first = new Date(win.since)
      first.setMinutes(0, 0, 0)
      for (let at = first.getTime(); at < end; at += 3600000) {
        // Stepping by the hour and keying by the local clock: a DST fall-back
        // hour keys twice and lands once, a spring-forward hour is never keyed.
        const key = hourKeyOf(at)
        if (!byHour[key]) byHour[key] = { hour: key, usd: 0, calls: 0, tokens: 0 }
      }
    }
    const hours = Object.values(byHour)
      .map(roundBucket)
      .sort((a, b) => a.hour.localeCompare(b.hour))
    return { days, hours }
  }

  /** 24×7 heatmap (host-local hour × weekday), on the same clock as the day bars. */
  function heatmap(list, win = ALL_TIME) {
    const grid = new Map()
    for (const rec of list) {
      if (!inWindow(rec.time, win)) continue
      priceRecord(rec)
      const d = new Date(rec.time)
      const hour = d.getHours()
      const weekday = d.getDay()
      const key = `${weekday}:${hour}`
      let cell = grid.get(key)
      if (!cell) {
        cell = { weekday, hour, usd: 0, calls: 0 }
        grid.set(key, cell)
      }
      cell.usd += rec.usd ?? 0
      cell.calls++
    }
    const cells = []
    for (let w = 0; w < 7; w++) {
      for (let h = 0; h < 24; h++) {
        const cell = grid.get(`${w}:${h}`)
        cells.push(cell
          ? { weekday: w, hour: h, usd: roundCost(cell.usd), calls: cell.calls }
          : { weekday: w, hour: h, usd: 0, calls: 0 })
      }
    }
    return cells
  }

  // ── agent-facing tool ─────────────────────────────────────────────────────
  //
  // Lets the model answer "how much has this cost?" in-conversation instead of
  // making the user open the report and read it back.
  //
  // Mounted through `ctx.inject` for the same reason as the carriers below: a
  // bare `ctx.get('tools')` at apply time can run before the registry has
  // initialized and then silently register nothing.
  //
  // `agentTool: false` skips the registration entirely — the dashboard and
  // the carriers are unaffected. Someone who never asks the model about spend
  // pays the schema on every request for nothing.
  if (cfg.agentTool !== false) ctx.inject(['tools'], (child) => {
    // `defineTool` lives in a host-profile package, so it cannot be imported
    // statically here (see hostkit.js).
    //
    // Guarded, because `defineTool` VALIDATES its definition and throws on a
    // bad one — and a throw from inside a plugin's fiber is a fatal load
    // failure for the whole harness. A cost plugin must not be able to stop
    // dsh from starting; the worst it may do is not register its own tool.
    optionalHostImport('@deepseek-ai/dsh-tools').then((mod) => {
      if (!mod?.defineTool) return
      const { defineTool } = mod
      try {
        registerBillStats(child, defineTool)
      } catch (error) {
        console.warn('dsh-bill: bill_stats not registered —', error?.message ?? error)
      }
    })
  })

  function registerBillStats(child, defineTool) {
      child.effect(() => child.tools.register(defineTool({
        name: 'bill_stats',
        description: 'Query this machine\'s recorded LLM spend: totals, per-model breakdown, '
          + 'peak/off-peak split, loop overhead (compaction), and a 30-day projection. '
          + 'All amounts are USD. Optionally scope to one session, a number of days back, '
          + 'or one calendar day.',
        // The spend store belongs to the DSH host, not to a Session's execution
        // host, so the call must not be refused when the Session runs remotely.
        host: 'independent',
        // The property MAP, not a wrapped object schema: `defineTool` supplies
        // the `{ type: 'object', properties }` envelope itself, so a wrapped
        // one arrives as a property literally named `type`.
        // Properties are optional unless marked `required: true`, and both of
        // these are.
        parameters: {
          rangeDays: { type: 'number', description: 'How many days back from now to include. Default 30; 1 is the last 24 hours; 0 means all history.' },
          day: { type: 'string', description: "One calendar day on this machine's clock: 'today', 'yesterday', or 'YYYY-MM-DD'. Takes precedence over rangeDays." },
          sessionId: { type: 'string', description: 'Restrict to one session id. Omit for every session.' },
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              summary: { type: 'string' },
              totalUsd: { type: 'number' },
              calls: { type: 'number' },
              byModel: { type: 'array', items: { type: 'object', additionalProperties: true } },
              byPurpose: { type: 'array', items: { type: 'object', additionalProperties: true } },
              forecast: { type: 'object', additionalProperties: true },
              attribution: { type: 'object', additionalProperties: true },
              subagents: { type: 'object', additionalProperties: true },
            },
            additionalProperties: true,
          },
          // The model reads the one-line summary; the structured body stays
          // available for follow-up questions without another call.
          render: (args, value) => [{ type: 'text', text: value?.summary ?? JSON.stringify(value) }],
        },
        execute: async (args) => {
          await Promise.all([storeReady, ensurePricingLoaded(), ensureFxLoaded()])
          const win = windowOf(args)
          // Same scoping rule as the dashboard route: a session covers the
          // agents that session delegated, at any depth.
          const delegatedIds = args?.sessionId ? await delegatedSessions(args.sessionId) : null
          const sessionIds = delegatedIds ? [args.sessionId, ...delegatedIds] : null
          if (sessionIds && delegatedIds.incomplete) sessionIds.incomplete = true
          const list = sessionIds ? await recordsOfSessionIds(sessionIds) : records
          // Only the account-wide all-time total includes the global rollup.
          const folded = foldRecords(list, win, !sessionIds && win.all)
          const fc = forecast(list, win)
          const delegated = sessionIds ? sessionIds.length - 1 : 0
          const scope = args?.sessionId
            ? `session ${args.sessionId}` + (delegated > 0 ? ` plus ${delegated} delegated session${delegated === 1 ? '' : 's'}` : '')
            : 'all sessions'
          // The window is named the way the report's picker names it, so the
          // model and the screen agree about what was asked.
          const windowText = win.day
            ? `on ${win.day}`
            : win.days > 0
              ? (win.days === 1 ? 'over the last 24 hours' : `over the last ${win.days} days`)
              : 'all time'
          const top = folded.byModel.slice(0, 3)
            .map((row) => `${row.displayName ?? row.model} $${row.usd}`).join(', ')
          const summary = [
            `$${folded.totalUsd} across ${folded.calls} calls (${scope}, ${windowText}).`,
            top ? `Top models: ${top}.` : '',
            fc.per30dUsd > 0 ? `At the observed rate that is ~$${fc.per30dUsd}/30d.` : '',
            fc.peakExtraUsd > 0 ? `$${fc.peakExtraUsd} of it is the peak-hour premium.` : '',
            folded.incomplete ? 'Some session logs could not be read; totals are incomplete.' : folded.priced ? '' : 'Some calls used models with no listed price and are excluded.',
          ].filter(Boolean).join(' ')
          return {
            summary,
            totalUsd: folded.totalUsd,
            calls: folded.calls,
            priced: folded.priced,
            ...(folded.incomplete ? { incomplete: true } : {}),
            byModel: folded.byModel,
            byPurpose: folded.byPurpose,
            forecast: fc,
            attribution: attribution(list, win, !sessionIds),
            subagents: sessionIds ? { sessions: delegated } : null,
          }
        },
      })), 'dsh-bill: bill_stats tool')
  }

  // ── historical backfill ───────────────────────────────────────────────────
  //
  // Live capture only sees calls made after the plugin is installed, which
  // makes the report empty on day one. The durable session log has the rest:
  // per-step token counts, the model route, and a timestamp.
  //
  // What it does NOT have is the request body. No prompt, no tool results, no
  // system prompt — the log records the route and the provider's usage report,
  // nothing of what was sent. So cost and tokens backfill exactly, and content
  // attribution cannot be reconstructed at all. Backfilled records carry
  // `source: 'log'` so the report can be honest about which rows have neither
  // attribution nor a peak split derived from live data.
  //
  // Before the first eviction, a session that already has ANY record is
  // skipped wholesale. Once the rollup contains calls, it no longer identifies
  // their sessions, so automatic import stops; scoped reports can still read
  // those logs without adding anything to the account totals.

  /** Pull the usage samples out of one session's event log. */
  function samplesFromEvents(events) {
    const samples = new Map()
    let provider = 'unknown'
    let model = 'unknown'
    for (const ev of events ?? []) {
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'request/header') {
        const cfg = ev.data?.header?.config
        if (typeof cfg?.model === 'string' && cfg.model) model = cfg.model
        if (typeof cfg?.provider === 'string' && cfg.provider) provider = cfg.provider
        continue
      }
      // DSH 0.3 embeds an attempt's compact stream in `assistant/message` /
      // `assistant/attempt` instead of logging top-level `assistant/chunk`
      // events; older logs still carry the chunk shape. A legacy step reports
      // usage twice (chunk then finalized message), so both share the
      // turn:step key and the later report replaces the earlier. A failed or
      // retried attempt settles separately as `assistant/attempt` and keeps
      // its own sample so its bill is not folded into the final message.
      const usage = usageOfEvent(ev)
      if (!usage) continue
      const key = ev.type === 'assistant/attempt'
        ? `attempt:${ev.seq}`
        : `${ev.data?.turn ?? '?'}:${ev.data?.step ?? '?'}`
      const source = ev.data?.message?.source
      samples.set(key, {
        time: typeof ev.time === 'number' ? ev.time : Date.now(),
        provider: typeof source?.provider === 'string' ? source.provider : provider,
        model: typeof source?.model === 'string' ? source.model : model,
        responseId: source?.replayState?.response?.kind === 'pi-ai' ? source.replayState.response.responseId : undefined,
        turn: ev.data?.turn,
        usage,
      })
    }
    return [...samples.values()]
  }

  async function readSessionSamples(sessionQuery, id, signal, withSource = false) {
    const obs = await sessionQuery.observeSession(id, { signal, projectionMode: 'none' })
    try {
      if (withSource) signal?.throwIfAborted()
      // A fork starts with already-billed events from its source session.
      const inherited = obs?.inheritedEventCount ?? 0
      const samples = samplesFromEvents(inherited > 0 ? obs.events?.slice(inherited) : obs?.events)
      return withSource ? { samples, source: obs?.source } : samples
    } finally {
      obs?.[Symbol.dispose]?.()
    }
  }

  function recordFromSample(id, sample) {
    const { usage } = sample
    return {
      time: sample.time,
      sessionId: id,
      ...(typeof sample.responseId === 'string' ? { responseId: sample.responseId } : {}),
      ...(Number.isFinite(sample.turn) ? { turn: sample.turn } : {}),
      provider: sample.provider,
      model: sample.model,
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      ...longCacheWrites(usage),
      reasoningTokens: usage.reasoningTokens ?? 0,
      purpose: 'agent',
      source: 'log',
    }
  }

  /**
   * Import every session that has no records yet. Best effort, never fatal.
   *
   * Runs once at startup, as soon as capture is live — it does NOT wait for
   * the pricing catalogue, because a cold fetch can hang for tens of seconds
   * or fail offline, and that must not block importing history. An imported
   * record is priced with whatever the catalogue has right now (built-in
   * overrides, a warm file cache, or nothing → usd:null unpriced), and
   * repriceUnpriced tops up the still-unpriced rows once the catalogue lands.
   * A session that already has ANY record is skipped wholesale, which keeps
   * the pass idempotent across restarts (see the header comment above
   * for the undercounting trade-off).
   *
   * Cost model: a persisted `readSession` re-lists the ENTIRE artifact tree
   * before loading one session, so importing N missing sessions that way is N
   * full listings — O(sessions²) file walks that peg a core for tens of
   * minutes on large homes — and its per-read race timed out WITHOUT aborting,
   * so timed-out loads kept running in the background while the loop moved on,
   * piling work up behind the deadline. The replacement lists the tree ONCE
   * and then borrows each session's own artifact via `observeSession` (bounded
   * concurrency, abortable, no replay snapshot), so the pass is O(sessions)
   * file work and the shared AbortSignal makes it cancellable as a unit: a
   * budget exhaustion persists what was imported and the next boot resumes
   * exactly where `bySession` left off.
   *
   * Requires a session-query with `observeSession`; older hosts skip the
   * import rather than falling back to the per-session crawl.
   */
  async function backfillFromLog() {
    // The rollup has no session IDs: absence from bySession can mean already
    // billed and evicted. Replaying those logs would add their spend again.
    if (rollup.calls > 0 || rollup.pendingRecords?.length) return
    const sessionQuery = ctx.get('sessionQuery')
    if (!sessionQuery || typeof sessionQuery.listSessions !== 'function') return
    if (typeof sessionQuery.observeSession !== 'function') {
      console.warn('dsh-bill: session backfill skipped — session-query has no observeSession')
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(new Error('backfill budget exhausted')),
      backfillTimeoutMs,
    )
    try {
      let listed
      try {
        listed = await sessionQuery.listSessions(controller.signal)
      } catch {
        if (controller.signal.aborted) {
          console.warn('dsh-bill: session backfill listing stopped at the budget; nothing imported this boot')
        }
        return
      }
      const ids = []
      for (const entry of Array.isArray(listed) ? listed : []) {
        const id = typeof entry?.header?.id === 'string' ? entry.header.id : undefined
        if (id && !bySession.has(id)) ids.push(id)
      }
      if (ids.length === 0) return
      let imported = 0
      // The observation lease hands back the raw (uncloned) event log, so this
      // pass never deep-copies an event array the way readSession's replay
      // snapshot does. A small worker pool keeps the per-session artifact
      // reads bounded, and every worker stops on the shared signal.
      const CONCURRENCY = 4
      let cursor = 0
      const worker = async () => {
        for (;;) {
          controller.signal.throwIfAborted()
          const index = cursor++
          if (index >= ids.length) return
          const id = ids[index]
          try {
            const samples = await withLogReadSlot(controller.signal, () => readSessionSamples(sessionQuery, id, controller.signal))
            if (bySession.has(id)) continue // Live capture may have won the race.
            for (const sample of samples) {
              records.push(priceRecord({ seq: recordSeq++, ...recordFromSample(id, sample) }))
              imported++
            }
          } catch (error) {
            if (controller.signal.aborted) throw error
            console.warn('dsh-bill: session backfill skipped a session —', error?.message ?? error)
          }
        }
      }
      // allSettled, not all: Promise.all settles on the first abort while
      // sibling workers can still be mid-session, and a record they push after
      // the sort/persist below would sit in memory unpersisted. Waiting for
      // every worker relies on observeSession honouring the signal promptly.
      const results = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker()))
      if (controller.signal.aborted) {
        // Budget exhausted mid-pass: keep what was imported and let the next
        // boot resume where bySession left off.
        const reason = controller.signal.reason
        console.warn('dsh-bill: session backfill stopped at the budget —', reason?.message ?? reason)
      } else {
        // Workers only reject on abort today; surface anything else as a failure.
        const failure = results.find((r) => r.status === 'rejected')
        if (failure) throw failure.reason
      }
      if (imported === 0) return
      // Chronological order keeps the timeline and the ring eviction sane.
      records.sort((a, b) => a.time - b.time)
      // The imported rows land throughout the ring, so the file can no longer
      // be reconciled by appending.
      persistRewrite = true
      ringChanged()
      if (records.some(isMagpieGroup)) {
        requestLedger()
        for (const rec of records) if (isMagpieGroup(rec)) priceRecord(rec, true)
      }
      if (records.length > maxRecords) evictOldest(records.length - maxRecords)
      rebuildSessionIndex()
      persist()
    } catch (error) {
      if (controller.signal.aborted) {
        console.warn('dsh-bill: session backfill stopped at the budget —', error?.message ?? error)
      } else {
        console.warn('dsh-bill: session backfill failed —', error?.message ?? error)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  // ── account balance ───────────────────────────────────────────────────────
  //
  // Spend is only half the question; the other half is what is left. The key is
  // resolved and used HERE, on the host — the browser only ever sees the
  // resulting numbers, so a credential never reaches a page.
  //
  // Both services are optional probes rather than injects: a deployment with no
  // stored credentials, or one not on DeepSeek, should lose this readout and
  // keep the rest of the plugin.
  const BALANCE_TIMEOUT_MS = 15000

  /** Parse DeepSeek's balance payload into the browser-facing shape. */
  function parseBalance(data) {
    const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : []
    // An account can carry several currencies, and the wire values are strings.
    const entry = infos.find((info) => info && info.currency === 'CNY') ?? infos[0]
    if (!entry || typeof entry !== 'object') return { ok: false, reason: 'fetch-failed' }
    const num = (value) => {
      const n = typeof value === 'number' ? value : Number.parseFloat(String(value))
      return Number.isFinite(n) ? n : 0
    }
    return {
      ok: true,
      currency: typeof entry.currency === 'string' ? entry.currency : 'CNY',
      total: num(entry.total_balance),
      granted: num(entry.granted_balance),
      toppedUp: num(entry.topped_up_balance),
    }
  }

  async function readBalance() {
    const deepseekAuth = ctx.get('deepseekAuth')
    if (deepseekAuth && typeof deepseekAuth.authorize === 'function') {
      // DSH 0.2.2-rc.3 moved DeepSeek request authentication to
      // ctx.deepseekAuth. Let it resolve the API key or account sign-in,
      // deployment origin, and request headers; a custom Models-page endpoint
      // or key reference is then followed instead of guessed at.
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), BALANCE_TIMEOUT_MS)
      try {
        const authorization = await deepseekAuth.authorize({
          consumer: 'dsh-bill',
          // The API balance endpoint takes API keys; an account sign-in has its
          // own Platform wallet balance through the account service.
          accepts: ['api-key'],
          billing: 'auto',
          destination: { path: '/user/balance' },
        }, controller.signal)
        if (!authorization) {
          return { ok: false, reason: ctx.get('credentials') ? 'no-key' : 'no-credentials' }
        }
        const signal = authorization.revoked
          ? AbortSignal.any([controller.signal, authorization.revoked])
          : controller.signal
        const response = await fetch(authorization.endpoint, {
          headers: authorization.headers,
          redirect: 'error',
          signal,
        })
        if (response.status === 401 && typeof authorization.reject === 'function') {
          await authorization.reject().catch(() => {})
        }
        if (!response.ok) return { ok: false, reason: 'fetch-failed', status: response.status }
        return parseBalance(await response.json())
      } finally {
        clearTimeout(timer)
      }
    }

    // Legacy hosts without ctx.deepseekAuth: read the llm-deepseek settings
    // namespace and credential reference directly, then call the official API.
    const settings = ctx.get('settings')
    let apiKeyEnv = 'DEEPSEEK_API_KEY'
    let baseURL = 'https://api.deepseek.com'
    if (settings && typeof settings.get === 'function') {
      const cfg = settings.get('llm-deepseek')
      if (cfg && typeof cfg === 'object') {
        if (typeof cfg.apiKeyEnv === 'string' && cfg.apiKeyEnv) apiKeyEnv = cfg.apiKeyEnv
        if (typeof cfg.baseURL === 'string' && cfg.baseURL) baseURL = cfg.baseURL.replace(/\/+$/, '')
      }
    }
    const credentials = ctx.get('credentials')
    if (!credentials || typeof credentials.resolve !== 'function') return { ok: false, reason: 'no-credentials' }
    const resolved = await credentials.resolve(apiKeyEnv)
    const key = resolved && typeof resolved.value === 'string' ? resolved.value : ''
    if (!key) return { ok: false, reason: 'no-key' }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), BALANCE_TIMEOUT_MS)
    let response
    try {
      response = await fetch(baseURL + '/user/balance', {
        headers: { Authorization: 'Bearer ' + key },
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) return { ok: false, reason: 'fetch-failed', status: response.status }
    return parseBalance(await response.json())
  }

  // ── request dispatch ──────────────────────────────────────────────────────
  //
  // One function behind the carrier. The browser half hands it a
  // `{ action, ... }` body and gets an object back; keeping the dispatch
  // transport-free means a second carrier, should the host ever offer a working
  // one, is ~10 lines rather than a second copy of the report.
  // ── periods, long-polled ──────────────────────────────────────────────────
  //
  // Today / this month / all time belong to no session, so no projection can
  // push them, and the sidebar line and the budget bar used to ask for them
  // every few seconds whether or not anything had been spent. Instead a
  // `periods` answer carries a `rev`, and a request that sends the `rev` it
  // already holds is held open until the answer would differ: the ring moved,
  // the local day turned, or the rate card was reloaded. Idle, that is one
  // small request per `PERIODS_MAX_WAIT_MS`; spending, the figure lands about
  // `PERIODS_SETTLE_MS` after the call is recorded. It rides the same
  // carrier as every other action, so it needs nothing from the host beyond
  // what the report already uses.

  /** Longest a `periods` request is held; below any proxy's idle timeout. */
  const PERIODS_MAX_WAIT_MS = 25_000
  /** How long a woken request waits for the rest of a burst before answering. */
  const PERIODS_SETTLE_MS = 250
  /**
   * Distinguishes this instance's revs from a previous process's, whose ring
   * versions started from the same 0: a page that outlived a host restart must
   * not be told "unchanged" about figures it never saw.
   */
  const bootId = Math.random().toString(36).slice(2, 10)

  /** Identity of the current `periods` answer: everything that can move it. */
  function periodsRev(now = new Date()) {
    return `${bootId}.${ringVersion}.${pricingEpoch()}.${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
  }

  /** One fold per rev, shared by every window asking. */
  let periodsMemo = null
  function periodsAnswer() {
    const rev = periodsRev()
    if (periodsMemo?.rev !== rev) periodsMemo = { rev, periods: periodTotals(records) }
    return periodsMemo
  }

  /**
   * Hold a `periods` request whose caller already has the current answer, until
   * the ring moves (plus `PERIODS_SETTLE_MS`, so a burst of calls is one
   * answer), the local day turns, `waitMs` runs out, or `signal` aborts.
   * Anything else — no `sinceRev`, a stale one, no `waitMs` — answers at once,
   * which is also exactly what an older client gets.
   */
  function waitForSpend(sinceRev, waitMs, signal) {
    const budget = Math.min(Number.isFinite(waitMs) ? waitMs : 0, PERIODS_MAX_WAIT_MS)
    const now = new Date()
    if (!(budget > 0) || sinceRev !== periodsRev(now) || signal?.aborted) return undefined
    return new Promise((resolve) => {
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
      // +1 s so the wake lands on the new day rather than on the old one's last tick.
      const timer = setTimeout(done, Math.min(budget, midnight - now + 1000))
      let settle = null
      const wake = () => { settle ??= setTimeout(done, PERIODS_SETTLE_MS) }
      ringWaiters.add(wake)
      signal?.addEventListener('abort', done, { once: true })
      function done() {
        clearTimeout(timer)
        clearTimeout(settle)
        ringWaiters.delete(wake)
        signal?.removeEventListener('abort', done)
        resolve()
      }
    })
  }

  // Cache the pure turn fold, not its price view: a gateway reconciliation can
  // update the view without a new session event.
  const turnStates = new Map()
  async function sessionTurns(sessionId, signal) {
    const query = ctx.get('sessionQuery')
    if (!sessionId || typeof query?.observeSession !== 'function') return null
    return withLogReadSlot(signal ?? new AbortController().signal, async () => {
      const obs = await query.observeSession(sessionId, { signal, projectionMode: 'none' })
      try {
        let entry = turnStates.get(sessionId)
        if (!entry || obs.cursor < entry.cursor || obs.inheritedEventCount !== entry.inherited) {
          entry = { state: billTurnsProjection.init(obs.header, obs.inheritedEventCount), cursor: -1, inherited: obs.inheritedEventCount }
        }
        for (const event of obs.events ?? []) {
          if (typeof event.seq === 'number' && event.seq <= entry.cursor) continue
          entry.state = billTurnsProjection.apply(entry.state, event)
        }
        entry.cursor = obs.cursor
        if (turnStates.size >= 128 && !turnStates.has(sessionId)) turnStates.delete(turnStates.keys().next().value)
        turnStates.set(sessionId, entry)
        if (entry.state.turns.some((turn) => turn.attempts.some(isMagpieGroup))) requestLedger()
        return billTurnsProjection.wire.view(entry.state)
      } finally { obs?.[Symbol.dispose]?.() }
    }, true)
  }

  async function handleAction(body, signal) {
    await Promise.all([storeReady, ensurePricingLoaded(), ensureFxLoaded()])
    const action = body?.action
    const fx = getFx()
    // Every amount below is USD; the browser converts with this table, so a
    // currency switch is instant and identical across every component.
    const base = { fx: fx.rates, fxSource: fx.source, unit: 'USD' }

    if (action === 'ledger-status') return { ...base, ...ledgerStatus }
    if (action === 'session-turns') {
      const turns = await sessionTurns(body.sessionId, signal)
      return { ...base, ...(turns ?? {}), live: liveEstimateOf(body.sessionId) }
    }
    if (action === 'session-cost') {
      const sessionId = body.sessionId
      // Refresh live-session metadata before consulting a prepared-log cache.
      const delegated = await delegatedSessions(sessionId, signal)
      const own = await recordsOfSessionIds([sessionId], signal)
      const sessionCost = (rows) => foldRecords(rows, ALL_TIME, false, true)
      // Delegated agents bill under their own session ids, so their calls are
      // reported BESIDE this conversation's own figures rather than folded into
      // them: the dock adds the two for the headline, the panel names the
      // delegate line, and the per-call figures keep describing this session's
      // own calls.
      return {
        ...base,
        ...sessionCost(own),
        sessionId,
        live: liveEstimateOf(sessionId),
        subagents: { sessions: delegated.length, ...sessionCost(await recordsOfSessionIds(delegated, signal)) },
      }
    }
    if (action === 'session-subagents') {
      // The dock's headline needs the delegated figure on every poll while the
      // detail panel is closed, so it gets the two additions instead of the
      // fold `session-cost` builds.
      const sessionId = body.sessionId
      const delegated = await delegatedSessions(sessionId, signal)
      let calls = 0
      let usd = 0
      const selected = await recordsOfSessionIds(delegated, signal)
      let priced = !selected.incomplete
      for (const rec of selected) {
        priceRecord(rec)
        calls++
        if (rec.usd == null || rec.priced === false) priced = false
        usd += rec.usd ?? 0
      }
      return { ...base, sessionId, sessions: delegated.length, calls, usd: roundCost(usd), priced, ...(selected.incomplete ? { incomplete: true } : {}) }
    }
    if (action === 'overview') {
      // Two figures for the compact dock readout: current-session spend and
      // the all-time total. The browser renders them as two plain lines.
      const sessionId = body.sessionId
      const sessionList = sessionId ? (bySession.get(sessionId) ?? []).map((i) => records[i]) : []
      const session = foldRecords(sessionList)
      const total = allTimeTotals()
      return {
        ...base,
        sessionId,
        sessionUsd: session.totalUsd,
        sessionCalls: session.calls,
        totalUsd: total.totalUsd,
        totalCalls: total.calls,
        // Peak split of THIS session — the dock line reports what the
        // current conversation is paying, not the all-time average.
        peakUsd: session.peakUsd,
        offPeakUsd: session.offPeakUsd,
        peakCalls: session.peakCalls,
        offPeakCalls: session.offPeakCalls,
      }
    }
    if (action === 'dashboard') {
      const win = windowOf(body)
      // With a session id the same report is built over that session's records
      // alone — the conversation's own tab. Account-wide figures (the budget
      // periods, the forecast, the per-session split, the archived rollup)
      // have no meaning inside one session and come back empty.
      const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : null
      // A conversation's tab answers what the conversation spent, and the
      // delegated agents it started paid out of the same pocket: their records
      // join the fold. The count rides along so the page can say so.
      const delegatedIds = sessionId ? await delegatedSessions(sessionId, signal) : null
      const sessionIds = delegatedIds ? [sessionId, ...delegatedIds] : null
      if (sessionIds && delegatedIds.incomplete) sessionIds.incomplete = true
      // Seven passes over the ring per request, and more than one view can be
      // mounted on different windows. Keyed by window so those views do not
      // evict each other, and stamped with the ring version plus a one-minute
      // bucket — every window moves with the clock, so a machine sitting idle
      // across midnight must not keep serving yesterday's answer. Only the
      // account-wide report is cached: a session folds its own few records, and
      // caching one per session visited would evict the expensive global
      // entries.
      const stamp = `${ringVersion}:${Math.floor(Date.now() / 60000)}`
      // `rangeDays` and `day` both come off the wire, so the key is built from
      // the resolved window (a validated day key, or a number) rather than from
      // whatever the caller sent.
      const cacheKey = win.day ?? `d${win.days}`
      const cached = sessionId ? undefined : dashboardCache.get(cacheKey)
      if (cached && cached.stamp === stamp) return { ...base, ...cached.payload }
      const scope = sessionIds ? await recordsOfSessionIds(sessionIds, signal) : records
      // The rollup has no timestamp finer than a day and no per-model time
      // axis, so it joins the all-time view only. A bounded window reports
      // what the ring still holds, and says so when that is not everything.
      const folded = foldRecords(scope, win, !sessionId && win.all)
      const tl = timeline(scope, win, !sessionId)
      const hm = heatmap(scope, win)
      const payload = {
        rangeDays: win.days,
        // The day this request resolved to — 'yesterday' is only a name, and
        // this is the date it named, which is what the report prints.
        day: win.day,
        ...folded,
        timelineDays: tl.days,
        timelineHours: tl.hours,
        heatmap: hm,
        sessionId,
        subagents: sessionIds ? { sessions: sessionIds.length - 1 } : null,
        attribution: attribution(scope, win, !sessionId),
        forecast: sessionId ? null : forecast(records, win),
        periods: sessionId ? null : periodTotals(records),
        // What the window asked for versus what the ring can still answer.
        archived: !sessionId && reportingRollup().calls > 0 ? { calls: reportingRollup().calls } : null,
        ...(sessionId ? { bySession: [], noSession: null } : sessionSplit(records, win)),
        perDayUsd: roundCost(folded.totalUsd / Math.max(1, win.days)),
      }
      // The resolved window is the key, so the map stays bounded however many
      // windows a caller asks for: a day key or a day count, nothing else.
      if (!sessionId) {
        if (dashboardCache.size > 16) dashboardCache.clear()
        dashboardCache.set(cacheKey, { stamp, payload })
      }
      return { ...base, ...payload }
    }
    if (action === 'periods') {
      // Day / month / all-time spend and nothing else. The budget bar and the
      // sidebar line need exactly these, and asking `dashboard` for them made
      // the two cheapest surfaces in the plugin the most expensive requests:
      // a full timeline, heatmap, attribution tree, forecast and per-session
      // table built over the whole ring, then discarded.
      //
      // `sinceRev` + `waitMs` make it a long poll (see `waitForSpend`). The
      // fx table is read after the wait, so a held answer is not a stale one.
      await waitForSpend(body.sinceRev, body.waitMs, signal)
      const { rev, periods } = periodsAnswer()
      const fxNow = getFx()
      return { fx: fxNow.rates, fxSource: fxNow.source, unit: 'USD', rev, periods }
    }
    if (action === 'balance') {
      try {
        return { ...base, balance: await readBalance() }
      } catch (error) {
        return { ...base, balance: { ok: false, reason: 'fetch-failed', message: error?.message } }
      }
    }
    // The browser half's preference store. See DEFAULT_PREFS for why this is
    // here rather than in the harness's own settings document.
    if (action === 'prefs') return { ...base, ok: true, prefs: prefs }
    if (action === 'prefs-set') {
      return { ...base, ok: true, prefs: await writePrefs(body?.patch ?? {}) }
    }
    if (action === 'fx') return { ...base, ok: true }
    if (action === 'ping') return { ...base, ok: true, records: records.length }
    return { ...base, ok: false, error: 'unknown action' }
  }

  // ── carriers ──────────────────────────────────────────────────────────────
  //
  // Mounted in its own child fiber through `ctx.inject`, so it waits for
  // its service to initialize (a bare `ctx.get` here runs before the
  // carrier is ready and silently registers nothing) and an assembly without
  // that service simply never starts the child.

  // There is deliberately no Connection RPC channel. `ctx.connection.rpc.handle`
  // has never mounted for a plugin: through DSH 0.2.1-alpha.3 it registers the
  // route via `owner.webServer`, where `owner` is a shadow context that
  // resolves services from the Connection plugin's OWN fiber — which injects
  // only `credentials` — so it throws `cannot get property "webServer" without
  // inject` whatever the caller injects (issue #1). The harness itself only
  // ever uses `rpc.intercept`, which does not touch `webServer`. And on the
  // browser side `connection.rpc.call` is a plain POST to `/<channel>/<endpoint>`
  // anyway, so the channel would buy nothing over the route below. It used to be
  // tried first and caught; all that bought was a warning on every boot and one
  // dead round-trip per page before the client fell back.

  // Plain HTTP — the one carrier. A bare fetch reaches it, so the numbers can
  // also be `curl`ed out from a script.
  //
  // Registered inside `child.effect`, like the tool above:
  // `webServer.register` owns an entry in a table shared by the whole host and
  // hands back the disposer that removes it, and it THROWS on a duplicate
  // (kind, path). Registered bare, that disposer is dropped, so the route
  // outlives the fiber that created it. The next hot reload
  // then rebuilds this plugin, the rebuild's `register` hits the leaked entry,
  // and the throw takes down the new generation — cordis rolls the fiber back to
  // the previous one, whose module instance is now the only one serving. The
  // dashboard keeps answering, so nothing looks broken, but every number comes
  // from the superseded module: on-disk fixes appear to have no effect until the
  // whole host is restarted.
  ctx.inject(['webServer'], (child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact',
      path: '/dsh-bill/api',
      // Spend data is private: the browser sends its session cookie with the
      // same-origin fetch; named WebServer routes default to `required`.
      auth: 'required',
      handler: async (req, res) => {
        const sendJson = (obj) => {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          res.end(JSON.stringify(obj))
        }
        // A held `periods` request (see `waitForSpend`) is released when the
        // browser goes away rather than at the end of its wait.
        const gone = new AbortController()
        if (typeof res.on === 'function') res.on('close', () => { if (!res.writableEnded) gone.abort() })
        try {
          sendJson(await handleAction(await readBody(req), gone.signal))
        } catch (error) {
          sendJson({ ok: false, error: error?.message ?? String(error) })
        }
      },
    }), 'dsh-bill: http api')
  })

  // Per-turn cost, folded from the durable session log and pushed to the
  // client. See ./projection.js for why this is a second source of truth
  // rather than a duplicate of the capture path. The open step's live estimate
  // is intentionally not another projection: DSH 0.3 persists no per-chunk
  // session events, so the host tracks `agent/assistant-stream` frames and
  // serves that display-only value through the API poll (see capture above).
  ctx.inject(['sessionProjections'], (child) => {
    // `register` returns the registration's effect disposer (a callable
    // thenable); handing it back to a child effect keeps the unit tied to this
    // plugin generation, so reload/unload releases it before re-registering.
    child.effect(
      () => child.sessionProjections.register(billTurnsProjection),
      'dsh-bill: billTurns projection',
    )
  })

  // ── lifecycle ─────────────────────────────────────────────────────────────
  // `hostkitReady` first: it decides whether the borrowed home resolver is in
  // charge, and every path below is computed from it.
  const storeReady = hostkitReady
    .then(() => loadPrefs())
    .then(() => loadRollup())
    .then(() => loadPersisted())
    // Capture is live from the moment apply() returns, so calls can land while
    // the read above is still in flight. Writes stay suppressed until it has
    // finished, which keeps the file free of the records held in memory and
    // makes the merge in loadPersisted a plain concatenation.
    .then(() => { loading = false; persist() })
  storeReady
    // Backfill runs as soon as capture is live and does NOT wait for the
    // pricing catalogue: a cold fetch (models.dev, ~4 MB, possibly offline or
    // firewalled) must not block importing history. Each imported record is
    // priced with whatever the catalogue has right now — built-in overrides, a
    // warm file cache, or nothing (usd:null, shown as unpriced) — and
    // repriceUnpriced tops up the still-unpriced rows once it lands.
    .then(() => backfillFromLog())
    // Pricing and FX load in the background afterwards; FX is display-only and
    // never gates a record. repriceUnpriced runs after the catalogue is ready
    // (and only after backfill has settled, so it sees every imported log row).
    .then(() => Promise.all([
      ensurePricingLoaded().then(repriceUnpriced).catch(() => {}),
      ensureFxLoaded().catch(() => {}),
    ]))
    .catch(() => {})

  // Reuse a complete feed checkpoint on restart; bind it to the exact gateway
  // and credential without storing the credential itself.
  const ledgerFile = () => homePath('dsh-bill', 'magpie-ledger.json')
  const ledgerIdentity = createHash('sha256').update(JSON.stringify([ledgerOptions.url, ledgerOptions.key ?? null])).digest('hex')
  async function loadLedger() {
    if (!ledger) return
    try {
      const text = await readFileOrNull(ledgerFile())
      if (!text) return
      const saved = JSON.parse(text)
      if (saved.identity === ledgerIdentity && saved.state) {
        ledger = createMagpieLedger({ ...ledgerOptions, state: saved.state })
      }
    } catch { /* Rebuild from the gateway on invalid or missing checkpoint. */ }
  }
  let ledgerSave = Promise.resolve()
  let ledgerSavedAt = 0
  function persistLedger(force = false) {
    if (!force && Date.now() - ledgerSavedAt < 30_000) return
    ledgerSavedAt = Date.now()
    const state = ledger.snapshot()
    ledgerSave = ledgerSave.then(() => withFileLock(ledgerFile(), () =>
      writeFileAtomic(ledgerFile(), JSON.stringify({ identity: ledgerIdentity, state }))))
      .catch(() => {})
  }

  // Build the complete index once; then follow the same cursor incrementally.
  // The staged scan prevents a partial history from appearing uniquely matched.
  if (ledger) ctx.effect(() => {
    let stopped = false
    let historyPages = 0
    let firstReady = true
    const timers = new Set()
    function schedule(source, ms) {
      if (stopped) return
      const timer = setTimeout(() => { timers.delete(timer); tick(source) }, ms)
      timers.add(timer)
      timer.unref?.()
    }
    async function tick(source) {
      const startedAt = Date.now()
      ledgerStatus.state = source.ready() ? 'syncing' : 'rebuilding'
      try {
        const wasReady = source.ready()
        const page = await source.syncPage()
        if (stopped) return
        ledgerStatus.pages++
        ledgerStatus.state = page.rebuilding ? 'rebuilding' : 'ready'
        ledgerStatus.lastSuccess = Date.now()
        ledgerStatus.lastDurationMs = Date.now() - startedAt
        ledgerStatus.lastError = null
        if (page.rebuilding && ++historyPages % 5 === 0) persistLedger()
        if (source.ready() && (page.changed || !wasReady || firstReady)) {
          firstReady = false
          ledgerVersion++
          let changed = false
          for (const rec of records) {
            if (!rec || !isMagpieGroup(rec)) continue
            const before = JSON.stringify(rec)
            priceRecord(rec, true)
            if (JSON.stringify(rec) !== before) changed = true
          }
          if (rollup.pendingRecords?.length) {
            if (refreshPending(rollup, (rec) => priceRecord(rec, true))) persistRollup()
          }
          // Historical projection views can change even when no ring row did.
          ringChanged()
          if (changed) { persistRewrite = true; persist() }
          persistLedger(!wasReady || firstReady)
        }
        // Magpie shares one freshly built ledger only with its immediately
        // following pages. Read short bursts while that memo is warm, then
        // yield to model traffic rather than rebuilding the entire ledger for
        // every single page or holding the gateway continuously.
        const delay = page.hasMore ? (historyPages % 8 === 0 ? 30000 : 100) : 60000
        schedule(source, delay)
      } catch (error) {
        if (stopped) return
        ledgerStatus.state = 'retrying'
        ledgerStatus.lastDurationMs = Date.now() - startedAt
        // Keep the diagnostic bounded and omit gateway URLs/credentials.
        ledgerStatus.lastError = error?.name === 'TimeoutError' ? 'timeout'
          : typeof error?.status === 'number' ? `HTTP ${error.status}` : 'request failed'
        // Gateway unavailable: retain confirmed records and retry in background.
        schedule(source, 5000)
      }
    }
    let started = false
    requestLedger = () => {
      if (started || stopped) return
      started = true
      storeReady.then(loadLedger).then(() => schedule(ledger, 0), () => schedule(ledger, 5000))
    }
    storeReady.then(() => {
      if (records.some(isMagpieGroup) || rollup.pendingRecords?.some(isMagpieGroup)) requestLedger()
    }).catch(() => {})
    return () => { stopped = true; ledgerAbort.abort(); requestLedger = () => {}; for (const timer of timers) clearTimeout(timer) }
  })

  // The catalogue refreshes lazily: whichever request or tool call asks for
  // a price moves the clock, and nothing asks while the user is simply
  // chatting. A call captured then is priced against whatever list was loaded
  // last, which is the OLD rate once magpie has repriced a model. The tick
  // closes the window on its own; it fetches only when the window expired.
  ctx.effect(() => {
    const tick = setInterval(() => {
      ensurePricingLoaded().then(repriceUnpriced).catch(() => {})
    }, PRICE_TICK_MS)
    tick.unref?.()
    return () => clearInterval(tick)
  })
  },
}

/** Read a JSON request body (small); empty body → {} . */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) {
        req.destroy()
        reject(new Error('body too large'))
      }
    })
    req.on('end', () => {
      if (!data.trim()) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}
