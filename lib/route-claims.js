/**
 * A snapshot of exact response-ID claims in the canonical ring and pending
 * rollup detail. Build once when those collections change, then query in O(1).
 * Query-only session/backfill views must not be added as extra records.
 *
 * A provided record is checked by object identity, not by its values: two
 * physically distinct calls can have otherwise identical fields. Rebuild the
 * index after changing the collections or their response IDs.
 */
export function createRouteClaims(records = [], pendingRecords = []) {
  if (!Array.isArray(records) || !Array.isArray(pendingRecords)) {
    throw new TypeError('records and pendingRecords must be arrays')
  }
  const claims = new Map()
  for (const list of [records, pendingRecords]) {
    for (const rec of list) {
      const id = rec?.responseId
      if (typeof id !== 'string' || !id) continue
      const previous = claims.get(id)
      if (previous) previous.count++
      else claims.set(id, { count: 1, record: rec })
    }
  }
  return Object.freeze({
    count(id) {
      return typeof id === 'string' && id ? claims.get(id)?.count ?? 0 : 0
    },
    hasUnique(id, rec) {
      if (typeof id !== 'string' || !id) return false
      const entry = claims.get(id)
      return entry?.count === 1 && (rec === undefined || entry.record === rec)
    },
  })
}
