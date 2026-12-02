/**
 * Model pricing for dsh-bill.
 *
 * The catalogue, the name normalization, the DeepSeek peak/off-peak schedules
 * and the effective-date machinery all live in `llm-pricing` now; this module
 * is the adapter between that library and what the plugin stores:
 *
 *   - DSH reports its token buckets DISJOINTLY (`inputTokens` excludes the
 *     cache counts) and folds reasoning into `outputTokens`. Both are
 *     properties of the producer, not of the vendor, so `tokenCounts()`
 *     declares them to llm-pricing rather than leaving it to guess.
 *   - A record is priced at its own timestamp (`at`), so historical rows are
 *     never re-priced when a vendor changes rates or when the UTC hour moves
 *     DeepSeek between its peak and off-peak windows.
 *   - Plugin config `priceOverrides` become llm-pricing overrides, which
 *     outrank every catalogue.
 *   - Plugin config `magpieUrl` puts a local magpie gateway's own price list
 *     ahead of models.dev (see `magpie.js`): it is the gateway the calls go
 *     through, so its quote is the one the Usage page counts.
 *
 * Currency handling stays here: llm-pricing is USD-internal (as is the whole
 * plugin API), but the dashboard shows each model's base rate in the currency
 * its vendor actually publishes, and the USD→* table below is what the
 * browser converts with.
 *
 * @module dsh-bill/pricing
 */

import { CACHE_CREATE_1H_INPUT_MULTIPLIER, PricingCatalog, modelsDevSource, openRouterSource } from 'llm-pricing'
import { isPeakHour, periodAt } from 'llm-pricing/internal'
import { fileCache } from 'llm-pricing/node'
import { magpieSource, withMagpiePrices } from './magpie.js'

/**
 * How often magpie's own list is re-read: hourly.
 *
 * magpie is a loopback service answering ~78 KB in a few milliseconds, and its
 * quote is the price the calls are billed at, so a change to its ModelPrices
 * should show up in the dashboard within the hour rather than the next day.
 * models.dev keeps the library's 24h window: it is ~4 MB and quotes a reseller
 * list that changes on someone else's schedule.
 *
 * `refreshMs` is a property of the CATALOGUE, not of a source, so the two
 * intervals cannot live in one object — see {@link layered}.
 */
const MAGPIE_REFRESH_MS = 60 * 60 * 1000

/**
 * The shortest gap between two list re-reads asked for by an unpriced call.
 *
 * The hourly window is the wrong shape for the one change that matters most:
 * magpie gains a model, a call goes through it, and the record is unpriced
 * until the window happens to close. A call nothing could price is a good
 * reason to ask again right away, and this throttle is what keeps a model
 * nobody will ever price (a routing group whose members disagree) from turning
 * every one of its calls into a fetch.
 */
const MISS_REFRESH_MS = 5 * 60 * 1000

/**
 * The magpie catalogue when configured, the models.dev one otherwise.
 *
 * magpie is the primary catalogue when configured: it is the gateway the calls
 * go through, so its quote is what it bills (see `magpie.js`). models.dev is
 * the fallback — it quotes every provider separately, so first-party rates are
 * reachable for the ids magpie does not price — and OpenRouter fills in what
 * models.dev does not list.
 *
 * Two catalogues, not one with two sources, because the refresh intervals
 * differ (see {@link MAGPIE_REFRESH_MS}); their lookup order is restored in
 * {@link layered}.
 *
 * @param {object} overrides - the `priceOverrides` config, as a table.
 * @param {string} [magpieUrl] - magpie's `/v1/models`; omitted means the
 *   catalogue is models.dev's alone (the tests, a deployment without magpie).
 * @param {string} [magpieKey] - a gateway key for a magpie on another machine.
 */
function buildCatalog(overrides, magpieUrl, magpieKey) {
  const base = new PricingCatalog({
    sources: [modelsDevSource(), openRouterSource()],
    // Shared across restarts (models.dev is ~4 MB); a cache failure is
    // warned about and ignored by the library, never fatal.
    cache: fileCache(),
    overrides,
    onWarn: warnPricing,
  })
  if (!magpieUrl) return base
  const magpie = new PricingCatalog({
    sources: [magpieSource(magpieUrl)],
    fetch: withMagpiePrices(magpieUrl, magpieKey),
    // Its own cache entries (keyed by URL) at its own TTL, so the hourly poll
    // survives a restart without a cold download and never touches
    // models.dev's 4 MB copy.
    cache: fileCache(),
    refreshMs: MAGPIE_REFRESH_MS,
    overrides,
    onWarn: warnPricing,
  })
  return layered(magpie, base)
}

/**
 * magpie asked before the base catalogue, each at its own refresh interval.
 *
 * A `PricingCatalog` refreshes every source it owns on one clock, so an hourly
 * magpie source inside the models.dev catalogue would drag models.dev's 4 MB
 * download down to an hourly cadence with it. Two catalogues with their own
 * windows, asked in order, gives each source the interval it deserves.
 *
 * Only answers that came from magpie's LIVE list are taken from the magpie
 * catalogue. Its bundled archive (`source: 'fallback'`) and the built-in
 * DeepSeek overrides (`source: 'override'`) are copies the base catalogue
 * carries too — resolving them there instead keeps models.dev and OpenRouter
 * behind them, where taking them from the magpie catalogue would shadow a live
 * quote with a copy from the package.
 *
 * @param {PricingCatalog} magpie - magpie's list alone, hourly.
 * @param {PricingCatalog} base - models.dev and OpenRouter, daily.
 */
function layered(magpie, base) {
  /** Whether magpie's own list priced this model. Memoised by `getSchedule`. */
  const fromMagpie = (model) => magpie.getSchedule(model)?.source === 'magpie'
  /** The catalogue that answers for this model. */
  const pick = (model) => (fromMagpie(model) ? magpie : base)

  /** When the list was last re-read on a miss, and the re-read in flight. */
  let missedAt = 0
  let missSync = null

  /**
   * Re-read magpie's list because a call arrived that no catalogue could
   * price. Resolves whether the list moved, so a caller holding unpriced
   * records can price them now.
   *
   * Only magpie is re-read: a miss says the gateway's list has something this
   * copy does not, and models.dev's 4 MB keeps the 24h clock it was given.
   * Throttled by {@link MISS_REFRESH_MS}, and single-flight: a burst of
   * unpriced calls asks once.
   */
  function syncPrices() {
    if (missSync) return missSync
    if (Date.now() - missedAt < MISS_REFRESH_MS) return Promise.resolve(false)
    missedAt = Date.now()
    const before = magpie.state()?.loadedAt
    missSync = Promise.resolve(magpie.refresh())
      .then(() => magpie.state()?.loadedAt !== before)
      .catch(() => false)
      .finally(() => { missSync = null })
    return missSync
  }

  return {
    getSchedule: (model) => pick(model).getSchedule(model),
    getPrice: (model, at, facts) => pick(model).getPrice(model, at, facts),
    estimate: (args) => pick(args.model).estimate(args),
    syncPrices,
    /** Both, together: one stale catalogue is reason enough to reload. */
    ensureLoaded(options) {
      return Promise.all([magpie.ensureLoaded(options), base.ensureLoaded(options)]).then(() => {})
    },
    state() {
      const live = base.state()
      const mine = magpie.state()
      return {
        status: live.status,
        // Either catalogue loading reprices rows, so the memo epoch has to move
        // on the later of the two: an hourly magpie refresh invalidates
        // memoised prices even though models.dev downloaded nothing.
        loadedAt: Math.max(live.loadedAt, mine.loadedAt),
        source: mine.status === 'ready' ? `magpie+${live.source}` : live.source,
        size: live.size,
        magpie: mine,
      }
    },
  }
}

/**
 * A magpie that is not answering is retried every five minutes for as long as
 * the catalogue stays stale, which would print the same line ~300 times a day
 * on a deployment that simply has no magpie. Every other warning repeats only
 * as often as a load happens, and is worth seeing each time.
 */
const warnedOnce = new Set()

function warnPricing(message, error) {
  const text = String(message)
  if (text.includes('source "magpie"')) {
    const key = text + '|' + (error?.message ?? '')
    if (warnedOnce.has(key)) return
    warnedOnce.add(key)
  }
  console.warn('[dsh-bill] pricing:', message, error?.message ?? error ?? '')
}

/**
 * One catalogue per distinct (override table, magpie) pair, shared by every
 * pricing that configures the same one.
 *
 * Overrides and the magpie source are fixed at a catalogue's construction, so
 * two plugin instances in one process (a multi-user host, one harness per
 * user) that configure different ones need two catalogues: rebuilding one
 * global catalogue let whichever instance applied last reprice the other's
 * calls. The common case, every instance with no overrides and no magpie,
 * still loads models.dev (~4 MB) once.
 */
const catalogs = new Map()

/** The catalogue for one override table and magpie configuration. */
function catalogFor(table, magpieUrl, magpieKey) {
  const key = JSON.stringify([table, magpieUrl ?? null, magpieKey ?? null])
  let catalog = catalogs.get(key)
  if (!catalog) {
    catalog = buildCatalog(table, magpieUrl, magpieKey)
    catalogs.set(key, catalog)
    epoch++
  }
  return catalog
}

/**
 * Bumped whenever a rate card underneath `priceRecord` changes — a new
 * catalogue (fresh overrides) or a completed fetch, in any catalogue.
 *
 * Callers that MEMOISE a priced result need to know when that result can have
 * changed. Nothing else about the catalogue tells them: it is mutated in place
 * by `ensureLoaded`, so a cached price stays stale-but-plausible forever. One
 * counter across catalogues invalidates a little more than it must, never less.
 */
let epoch = 0

/**
 * Vendors that publish their price list in a currency other than USD. The
 * stored rates are always USD (the pricing basis); this only decides which
 * currency the dashboard renders a model's *base rate* in, converting with
 * the fx table below.
 */
const NATIVE_CURRENCY_RULES = [
  { test: (model) => model.includes('deepseek'), currency: 'CNY' },
]

/**
 * The ISO 4217 codes this runtime knows. A code outside it passes a `[A-Z]{3}`
 * check but has no fx rate either, so the rate card would render as `—`;
 * refusing it at startup names the mistake instead.
 */
const KNOWN_CURRENCIES = new Set(Intl.supportedValuesOf?.('currency') ?? [])

/** `code` as an upper-case ISO 4217 code, or null when it is not one. */
export function currencyCode(code) {
  if (typeof code !== 'string') return null
  const upper = code.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(upper)) return null
  return KNOWN_CURRENCIES.size === 0 || KNOWN_CURRENCIES.has(upper) ? upper : null
}

/** The currency a model's vendor publishes its list in. */
function nativeCurrency(model) {
  const name = String(model ?? '').toLowerCase()
  for (const rule of NATIVE_CURRENCY_RULES) {
    if (rule.test(name)) return rule.currency
  }
  return 'USD'
}

/**
 * Current rate-card generation. A memoised price is valid exactly as long as
 * this number has not moved.
 */
export function pricingEpoch() {
  return epoch
}

/**
 * One plugin instance's pricing: its `priceOverrides` and `rateCurrency`, over
 * the catalogue those overrides select.
 *
 * Both are plugin config, so they belong to the instance rather than to the
 * process. As module state, the last instance to apply decided them for every
 * other instance in the same process.
 *
 * @param {object} [options]
 * @param {object} [options.overrides] - the `priceOverrides` config.
 * @param {string} [options.magpieUrl] - magpie's `/v1/models`, made the
 *   catalogue's first source; omitted means models.dev alone.
 * @param {string} [options.magpieKey] - a gateway key, for a magpie on
 *   another computer that shares its prices.
 * @param {string} [options.rateCurrency] - one currency every base rate is
 *   rendered in, overriding each vendor's own list currency; anything but a
 *   currency code keeps the vendor's. A deployment that buys from a vendor in
 *   another currency than its home-market list (DeepSeek's international
 *   platform bills in USD) would otherwise read a rate card in a currency it
 *   never pays in.
 */
export function createPricing({ overrides, magpieUrl, magpieKey, rateCurrency } = {}) {
  const table = overrideTable(overrides)
  return pricingOver(catalogFor(table, magpieUrl, magpieKey), table, magpieUrl, magpieKey, currencyCode(rateCurrency))
}

function pricingOver(catalog, overrides, magpieUrl, magpieKey, rateCurrency) {
  /** The currency a model's base rate is shown in: the configured one, else its vendor's. */
  const currencyFor = (model) => rateCurrency ?? nativeCurrency(model)

  /**
   * Load whatever is stale — magpie after an hour, models.dev after a day —
   * and safe to call per request.
   */
  function ensurePricingLoaded() {
    const before = catalog.state()?.loadedAt
    return Promise.resolve(catalog.ensureLoaded()).then((result) => {
      if (catalog.state()?.loadedAt !== before) epoch++
      return result
    })
  }

  /** Catalogue provenance for diagnostics: { status, loadedAt, source, size }. */
  const pricingState = () => catalog.state()

  /**
   * Re-read the gateway's list after an unpriced call; see `layered`. Resolves
   * whether the table moved — the signal for a caller to re-price the rows it
   * had to record without a cost. Nothing to sync without a magpie configured.
   */
  function syncPrices() {
    if (typeof catalog.syncPrices !== 'function') return Promise.resolve(false)
    return catalog.syncPrices().then((moved) => {
      if (moved) epoch++
      return moved
    })
  }

  /**
   * The per-token rate card in force for one model at one instant, or null
   * when no catalogue prices it. Exposed for cost attribution, which needs the
   * individual rates rather than one total.
   */
  const ratesFor = (model, at) => catalog.getPrice(model, at)

  /** Which side of a peak/off-peak schedule a call landed on; see {@link peakStateOf}. */
  const peakStateFor = (model, timeMs) => peakStateOf(catalog.getSchedule(model), timeMs)

  /** The off-peak rate card in force at an instant; see {@link offPeakRatesOf}. */
  const offPeakRatesFor = (model, timeMs) => offPeakRatesOf(catalog.getSchedule(model), timeMs)

  /**
   * Price one call at its own timestamp.
   *
   * @param rec - { model, time, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheWrite1hTokens? }
   * @returns { usd, priced, displayName, base, peak } — `usd` is null when no
   *          catalogue lists the model, which the UI shows as unpriced rather
   *          than as $0. `peak` is 'peak' | 'offpeak' | null (see peakStateOf).
   */
  function priceRecord(rec) {
    const model = rec.model
    const at = rec.time
    const price = catalog.getPrice(model, at)
    if (!price) {
      // `displayName: null`, never undefined: this object feeds the byModel
      // fold rows the bill_stats tool returns, and the host's lossless-JSON
      // validator rejects the whole tree over one own `undefined` property.
      // Every consumer already renders a falsy displayName as the model id.
      return { usd: null, priced: false, displayName: null, base: null, peak: null }
    }
    const { cost } = catalog.estimate({ model, at, ...tokenCounts(rec), perRequest: true })
    return {
      usd: roundCost(cost),
      priced: true,
      displayName: price.displayName,
      peak: peakStateFor(model, at),
      base: {
        inputPerM: price.inputCostPerToken * 1e6,
        outputPerM: price.outputCostPerToken * 1e6,
        cacheReadPerM: price.cacheReadInputCostPerToken * 1e6,
        // Official pricing currency of this model (DeepSeek → CNY, others → USD)
        currency: currencyFor(model),
      },
    }
  }

  return {
    catalog, overrides, magpieUrl, magpieKey, rateCurrency,
    currencyFor, ensurePricingLoaded, pricingState, ratesFor, peakStateFor, offPeakRatesFor, priceRecord, syncPrices,
  }
}

/**
 * The pricing the module-level functions below read, for callers without an
 * instance of their own (the tests, the default projections). The plugin
 * prices through its own {@link createPricing}.
 */
let current = createPricing()

/** Set the module-level `rateCurrency`; anything but a currency code clears it. */
export function setRateCurrency(code) {
  const { catalog, overrides, magpieUrl, magpieKey } = current
  current = pricingOver(catalog, overrides, magpieUrl, magpieKey, currencyCode(code))
}

/** Point the module-level pricing at a catalogue with `overrides` applied. */
export function mergeOverrides(overrides) {
  const table = overrideTable(overrides)
  const { magpieUrl, magpieKey, rateCurrency } = current
  current = pricingOver(catalogFor(table, magpieUrl, magpieKey), table, magpieUrl, magpieKey, rateCurrency)
  return table
}

/** `currencyFor` of the module-level pricing. */
export function currencyFor(model) {
  return current.currencyFor(model)
}

/** `ensurePricingLoaded` of the module-level pricing. */
export function ensurePricingLoaded() {
  return current.ensurePricingLoaded()
}

/** `pricingState` of the module-level pricing. */
export function pricingState() {
  return current.pricingState()
}

/** `ratesFor` of the module-level pricing. */
export function ratesFor(model, at) {
  return current.ratesFor(model, at)
}

/** `peakStateFor` of the module-level pricing. */
export function peakStateFor(model, timeMs) {
  return current.peakStateFor(model, timeMs)
}

/** `offPeakRatesFor` of the module-level pricing. */
export function offPeakRatesFor(model, timeMs) {
  return current.offPeakRatesFor(model, timeMs)
}

/** `priceRecord` of the module-level pricing. */
export function priceRecord(rec) {
  return current.priceRecord(rec)
}

/**
 * Translate a DSH usage record into llm-pricing token counts.
 *
 * The two flags are the whole point: they describe what the PRODUCER wrote,
 * and neither can be inferred from the numbers.
 *
 *   - `inputIncludesCache: false` — DSH reports the three input buckets
 *     disjointly (`dsh-token-meter`: "The four buckets are disjoint", and the
 *     DeepSeek adapter subtracts cache hits out of `prompt_tokens` before
 *     handing them over). The library defaults to `true`, which would read our
 *     fresh count as a superset and silently drop the cached tokens' cost.
 *   - `reasoningIncludedInOutput: true` — DSH folds reasoning into
 *     `outputTokens`, so billing it again would double-charge.
 *
 * `cacheWrite1hTokens` is the part of `cacheWriteTokens` the provider reported
 * as written for one hour rather than five minutes (see {@link cacheWrite1hOf}).
 */
function tokenCounts(rec) {
  const writes1h = cacheWrite1hOf(rec)
  return {
    inputTokens: rec.inputTokens ?? 0,
    inputIncludesCache: false,
    cachedInputTokens: 0,
    cacheCreationInputTokens: rec.cacheWriteTokens ?? 0,
    ...(writes1h > 0 ? { cacheCreation1hInputTokens: writes1h } : {}),
    cacheReadInputTokens: rec.cacheReadTokens ?? 0,
    outputTokens: rec.outputTokens ?? 0,
    reasoningOutputTokens: rec.reasoningTokens ?? 0,
    reasoningIncludedInOutput: true,
  }
}

/**
 * The one-hour share of a call's cache writes, as the provider reported it.
 *
 * Anthropic sells two cache lifetimes and says which one each write bought:
 * `usage.cache_creation.ephemeral_1h_input_tokens` beside the five-minute
 * count. llm-pricing bills a one-hour write at 2x input against the
 * five-minute 1.25x, so ignoring the split reports a long-cache route's writes
 * at well under what they cost. The count travels on the usage report as
 * `cacheWrite1hTokens` (a subset of `cacheWriteTokens`); an adapter that does
 * not report it leaves every write at the five-minute rate, which is what the
 * catalogue's `cacheCreationInputCostPerToken` already encodes.
 *
 * Read off the wire rather than configured: the lifetime is the route's
 * request setting, and restating it here would be a second copy that drifts
 * the moment the route changes. Clamped to the write total so a malformed
 * report cannot bill more writes than there were.
 */
export function cacheWrite1hOf(usage) {
  const writes = Number(usage?.cacheWriteTokens) || 0
  const long = Number(usage?.cacheWrite1hTokens) || 0
  return Math.max(0, Math.min(long, writes))
}

/**
 * The blended per-token cache-write rate one call actually paid, for callers
 * that price token buckets by hand (attribution, the peak counterfactual)
 * instead of through `priceRecord`.
 */
export function cacheWriteRateOf(rates, usage) {
  const writes = Number(usage?.cacheWriteTokens) || 0
  const long = cacheWrite1hOf(usage)
  if (!(writes > 0) || !(long > 0)) return rates.cacheCreationInputCostPerToken
  const longRate = rates.inputCostPerToken * CACHE_CREATE_1H_INPUT_MULTIPLIER
  return ((writes - long) * rates.cacheCreationInputCostPerToken + long * longRate) / writes
}

/**
 * Peak/off-peak windows of the vendors a magpie group can resolve to.
 *
 * A ledger-resolved group call keeps no rate card — its exact cost comes from
 * the gateway — so the catalogue's per-model schedules never apply to it.
 * Whether its dollar landed in a peak window is still knowable: the vendor
 * that answered it is on the ledger row, and DeepSeek's own API and
 * Volcengine Ark's pay-as-you-go bill their DeepSeek models at exactly the
 * same windows, Beijing 09:00–12:00 and 14:00–18:00 on weekdays
 * (UTC 01:00–04:00 and 06:00–10:00). Volcengine applies them to
 * deepseek-v4.1-flash and its economy variant only; DeepSeek applies them
 * to every model it serves, with Chinese public holidays off-peak all day.
 *
 * Windows verified 2026-12-02 against
 * https://docs.volcengine.com/docs/82379/1544106 (model pricing) and
 * https://api-docs.deepseek.com/quick_start/pricing.
 */

// Days off of China's public holidays in 2026, as the State Council's notice
// lists them — DeepSeek's peak is Monday-to-Friday, and a holiday weekday is
// off-peak. The same table magpie's catalog keeps; add the next year when the
// notice comes out each November.
const CN_HOLIDAYS_2026 = new Set([
  '01-01', '01-02', '01-03',
  '02-15', '02-16', '02-17', '02-18', '02-19', '02-20', '02-21', '02-22', '02-23',
  '04-04', '04-05', '04-06',
  '05-01', '05-02', '05-03', '05-04', '05-05',
  '06-19', '06-20', '06-21',
  '09-25', '09-26', '09-27',
  '10-01', '10-02', '10-03', '10-04', '10-05', '10-06', '10-07',
])

const pad2 = (n) => String(n).padStart(2, '0')

/**
 * Volcengine Ark's pay-as-you-go bills only deepseek-v4.1-flash and its
 * economy variant by the hour; v4-pro and the GA v4-flash are flat-priced.
 * The ledger's model strings spell the checkpoint with hyphens or dots and
 * append its release date (`deepseek-v4-1-flash-1017`), so the test normalizes
 * punctuation and drops a trailing date stamp.
 */
function isVolcenginePeakModel(model) {
  const bare = String(model || '').toLowerCase().split('/').pop().replace(/-/g, '.').replace(/\.?\d{4}$/, '')
  if (bare === 'deepseek.v4.1.flash') return true
  return bare.startsWith('deepseek.v4.1.flash.economy') || bare.startsWith('deepseek.v4.1.flashjjb')
}

/**
 * Which side of a peak/off-peak window a ledger-resolved group call landed
 * on, by the vendor that answered it: 'peak' | 'offpeak' | null when the
 * vendor bills one rate around the clock.
 */
export function vendorPeakStateOf(actualProvider, actualModel, timeMs) {
  if (!actualProvider || !actualModel || !(timeMs > 0)) return null
  const provider = String(actualProvider).toLowerCase()
  // Decide first whether this vendor bills this model by the hour at all —
  // DeepSeek's own API everything, Volcengine Ark's pay-as-you-go only the
  // v4.1-flash family — so a flat-priced vendor's row stays untagged rather
  // than reading as an off-peak one.
  const deepseek = provider === 'deepseek'
  if (!deepseek && !(provider === 'volcengine' && isVolcenginePeakModel(actualModel))) return null
  const at = new Date(timeMs)
  const utcHour = at.getUTCHours()
  const weekday = at.getUTCDay()
  if (weekday === 0 || weekday === 6) return 'offpeak'
  if (!((utcHour >= 1 && utcHour < 4) || (utcHour >= 6 && utcHour < 10))) return 'offpeak'
  if (deepseek) {
    // Beijing and the UTC date of these windows agree: 01:00–10:00 UTC is
    // 09:00–18:00 in China, same calendar day.
    const md = `${pad2(at.getUTCMonth() + 1)}-${pad2(at.getUTCDate())}`
    if (at.getUTCFullYear() === 2026 && CN_HOLIDAYS_2026.has(md)) return 'offpeak'
  }
  return 'peak'
}

/**
 * The share of a peak-window call's cost that is the premium over the
 * off-peak rate. Both vendors bill exactly double in their peak hours, so a
 * confirmed peak call cost half of itself extra.
 */
export const VENDOR_PEAK_FACTOR = 2

/**
 * Which side of a peak/off-peak schedule a call landed on.
 *
 * `null` for every model that bills one rate around the clock — which is all
 * of them except DeepSeek's first-party API — so the UI can tell "no peak
 * pricing applies" apart from "all off-peak".
 *
 * Derived from the schedule rather than tracked separately: the peak windows
 * live in llm-pricing next to the rates they select, so a vendor that gains
 * or loses a peak schedule flows through here without a change.
 *
 * The window test is llm-pricing's too, and takes the whole `peak` shape
 * rather than its hour windows. A schedule is more than its hours — DeepSeek
 * has billed the off-peak rate around the clock at weekends since 2026-08-23
 * — and a local re-implementation reading `windowsUtc` alone keeps working
 * while tagging every weekend call as peak: the bill stays right (the library
 * prices it) and only the split this function feeds goes wrong.
 */
function peakStateOf(schedule, timeMs) {
  if (!schedule) return null
  const period = periodAt(schedule, timeMs)
  if (!period?.peak) return null
  return isPeakHour(period.peak, timeMs) ? 'peak' : 'offpeak'
}

/**
 * The off-peak rate card for a model at an instant, or null when it has no
 * peak schedule then.
 *
 * The counterfactual "what would this call have cost in the cheap window" — the
 * period's base rates, which are exactly what a peak call is charged instead
 * of. Lets the report quantify what peak hours cost rather than only reporting
 * how much of the bill landed in them.
 */
function offPeakRatesOf(schedule, timeMs) {
  if (!schedule) return null
  const period = periodAt(schedule, timeMs)
  if (!period?.peak) return null
  return period.rates
}

/**
 * The plugin's `priceOverrides` config as an llm-pricing override table.
 *
 * Config shape is per-million USD (`{ inputPerM, outputPerM, cacheReadPerM,
 * cacheWritePerM, displayName }`), keyed by model id with an optional
 * `vendor/` prefix. An entry missing input or output is skipped rather than
 * priced at 0.
 */
function overrideTable(overrides) {
  const built = {}
  for (const [key, override] of Object.entries(overrides ?? {})) {
    const slash = key.indexOf('/')
    const model = (slash > 0 ? key.slice(slash + 1) : key).toLowerCase()
    const input = Number(override.inputPerM)
    const output = Number(override.outputPerM)
    const cacheRead = Number(override.cacheReadPerM)
    const cacheWrite = Number(override.cacheWritePerM)
    if (!Number.isFinite(input) || !Number.isFinite(output)) continue
    const read = (Number.isFinite(cacheRead) ? cacheRead : input * 0.1) / 1e6
    built[model] = {
      displayName: override.displayName ?? model,
      source: 'override',
      periods: [{
        from: Number.NEGATIVE_INFINITY,
        rates: {
          inputCostPerToken: input / 1e6,
          cacheCreationInputCostPerToken: (Number.isFinite(cacheWrite) ? cacheWrite : input) / 1e6,
          cacheReadInputCostPerToken: read,
          cachedInputCostPerToken: read,
          outputCostPerToken: output / 1e6,
        },
      }],
    }
  }
  return built
}

/** Round to 6 significant digits (sub-cent precision, no float noise). */
export function roundCost(value) {
  if (!Number.isFinite(value)) return 0
  return Number(value.toPrecision(6))
}

// ── USD → all-currencies exchange rates ─────────────────────────────────────
//
// The host owns conversion: it fetches a live USD-based rate table (exchangerate-api,
// ~166 currencies, refreshed daily; frankfurter/ECB as backup), falls back to a
// hardcoded parity table when offline, and serves the whole table to the browser so
// every component converts identically and the user can pick any currency.

/** Offline fallback parities (USD per 1 unit shown as 1 USD = x). CFETS 2026-08-14 where noted. */
export const DEFAULT_FX = {
  USD: 1,
  CNY: 6.7878, // CFETS central parity 2026-08-14
  EUR: 0.864617,
  GBP: 0.738821,
  JPY: 159.237179,
  HKD: 7.847535,
  KRW: 1415.43407,
  INR: 95.531266,
  AUD: 1.412299,
  CAD: 1.38728,
  SGD: 1.278969,
  TWD: 31.971691,
  MYR: 4.086106,
  THB: 33.127366,
  CHF: 0.845, // rough parity; live value preferred
  NZD: 1.52, // rough parity; live value preferred
}
const FX_SOURCES = [
  'https://open.er-api.com/v6/latest/USD', // exchangerate-api: ~166 currencies
  'https://api.frankfurter.app/latest?from=USD', // ECB: ~30 currencies
]
const FX_REFRESH_MS = 24 * 60 * 60 * 1000

let fxState = {
  rates: { ...DEFAULT_FX },
  source: 'default', // 'live' | 'default'
  loadedAt: 0,
}
let fxInflight = null

async function loadFx() {
  for (const url of FX_SOURCES) {
    try {
      const response = await fetch(url, { headers: { accept: 'application/json' } })
      if (!response.ok) continue
      const json = await response.json()
      const raw = json?.rates
      if (!raw || typeof raw !== 'object') continue
      const rates = { ...DEFAULT_FX }
      let count = 0
      for (const [code, value] of Object.entries(raw)) {
        const n = Number(value)
        if (Number.isFinite(n) && n > 0) {
          rates[code.toUpperCase()] = n
          count++
        }
      }
      if (count > 0) {
        rates.USD = 1
        fxState = { rates, source: 'live', loadedAt: Date.now() }
        return
      }
    } catch { /* try next source */ }
  }
  fxState = { rates: { ...DEFAULT_FX }, source: 'default', loadedAt: Date.now() }
}

/** Ensure the FX table is loaded (24h TTL); shares one in-flight fetch. */
export function ensureFxLoaded() {
  if (fxState.source === 'live' && Date.now() - fxState.loadedAt < FX_REFRESH_MS) {
    return Promise.resolve()
  }
  if (!fxInflight) {
    fxInflight = loadFx().finally(() => { fxInflight = null })
  }
  return fxInflight
}

/** Current USD-based rate table + provenance. */
export function getFx() {
  return { rates: fxState.rates, source: fxState.source }
}
