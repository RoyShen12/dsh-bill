/**
 * Keep per-call detail of all evicted routed calls in rollup.pendingRecords.
 * The name is historical: a record stays here after it is priced, allowing a
 * later gateway correction, ambiguity or deletion to change its contribution.
 * These records are excluded from the persisted aggregate; a reporting-only
 * view folds them on top. The host writes fileSkip, aggregate and detail in the
 * same atomic rollup snapshot.
 */

const clone = (value) => structuredClone(value)
const pendingOf = (rollup) => Array.isArray(rollup.pendingRecords) ? rollup.pendingRecords : []
const hasPrice = (r) => r?.priced === true && typeof r.usd === 'number' && Number.isFinite(r.usd) && r.usd >= 0

/** Retain one evicted routed call without folding it into the stored totals. */
export function stashPending(rollup, record) {
  if (!Array.isArray(rollup.pendingRecords)) rollup.pendingRecords = []
  rollup.pendingRecords.push(clone(record))
  return rollup
}

/**
 * Produce a reporting-only aggregate, including priced and unpriced routed
 * details. fold(snapshot, record) is the host's regular archived-call fold,
 * including day buckets. Never persist this materialized view.
 */
export function materializePending(rollup, fold) {
  const view = clone(rollup)
  for (const original of pendingOf(view)) {
    fold(view, original)
  }
  return view
}

/**
 * Refresh retained details from an authoritative completed feed. resolve gets
 * an isolated copy and returns the updated call; null means that its previous
 * match is no longer valid. The caller decides when the feed is authoritative
 * and enforces exact, unique, one-to-one response identity. Unpriced entries,
 * including legacy calls without response IDs, remain as detail.
 *
 * Commit the replacements together only after every resolve succeeds. Return
 * true if anything changed, so the host can invalidate caches and persist the
 * containing rollup atomically. No record is folded away or removed here.
 */
export function refreshPending(rollup, resolve) {
  const current = pendingOf(rollup)
  const updated = []
  let changed = false
  for (const original of current) {
    const result = resolve(clone(original))
    const next = result ?? { ...original, usd: null, priced: false, actualProvider: null, actualModel: null, pricingSource: 'pending' }
    if (!next || typeof next !== 'object' || next.responseId !== original.responseId) {
      throw new TypeError('a routed refresh must preserve its response identity')
    }
    if (!hasPrice(next) && next.pricingSource !== 'legacy') { next.usd = null; next.priced = false }
    if (JSON.stringify(next) !== JSON.stringify(original)) changed = true
    updated.push(next)
  }
  if (changed) rollup.pendingRecords = updated
  return changed
}
