/**
 * Incremental, read-only view of Magpie's usage feed. The caller schedules one
 * page at a time and persists snapshot() together with its own data, if needed.
 * Nothing here writes files or makes requests until syncPage() is called.
 *
 * A rebuild is staged: a failed/interrupted read never publishes a partial
 * ledger, and no match is returned until the replacement has been completed.
 */

const CURSOR_ERRORS = new Set(['cursor_invalid', 'cursor_expired', 'cursor_reset', 'cursor_filter_changed'])
const text = (value) => typeof value === 'string' && value.length ? value : null

/** Resolve either a gateway origin, /v1, or the configured /v1/models URL. */
export function magpieLedgerUrl(base) {
  const url = new URL(base)
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/v1/models') ? path.slice(0, -7) + '/magpie/usage/requests'
    : path.endsWith('/v1') ? path + '/magpie/usage/requests'
      : path + '/v1/magpie/usage/requests'
  url.search = ''
  url.hash = ''
  return url.toString()
}

function emptyState(cursor) {
  return { version: 1, cursor, rebuilding: true, rows: [], pending: [], versions: [], pendingVersions: [] }
}

function validChange(item) {
  return item && text(item.id) && Number.isSafeInteger(item.seq) && item.seq > 0
}

function index(entries) {
  return new Map(entries.map((entry) => [entry.id, entry]))
}

// Sequence is bookkeeping, not a change to the reconciliation result.
function sameRow(a, b) {
  if (!a || !b) return a === b
  return a.id === b.id && a.original_ids?.client_response_id === b.original_ids?.client_response_id &&
    a.original_ids?.session_id === b.original_ids?.session_id && a.req === b.req &&
    a.provider === b.provider && a.model === b.model && a.priced === b.priced &&
    a.cost === b.cost && a.cache_write_1h === b.cache_write_1h
}

function sameRows(a, b) {
  if (a.size !== b.size) return false
  for (const [id, row] of a) if (!sameRow(row, b.get(id))) return false
  return true
}

/**
 * @param {object} options
 * @param {string} options.url Gateway URL or /v1/models URL.
 * @param {string} [options.key] Gateway key, when needed.
 * @param {Function} [options.fetch] Fetch implementation.
 * @param {AbortSignal} [options.signal] Lifecycle cancellation signal.
 * @param {object} [options.state] A previous snapshot for the same feed/filters/key.
 * @param {number} [options.limit] Page size, 1..500.
 * @param {'start'|'now'} [options.initialCursor] Whole history or future changes.
 *   Only used without state; expiry always rebuilds from start.
 * @param {Function} [options.include] Optional pure row predicate, stable across
 *   checkpoints; use it to retain only the routes the caller reconciles.
 */
export function createMagpieLedger({ url, key, fetch: fetcher = globalThis.fetch, signal, state, limit = 500, initialCursor = 'start', include = () => true } = {}) {
  const endpoint = magpieLedgerUrl(url)
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError('limit must be 1..500')
  if (typeof fetcher !== 'function') throw new TypeError('fetch is required')
  if (initialCursor !== 'start' && initialCursor !== 'now') throw new TypeError('initialCursor must be start or now')
  let current = state ? structuredClone(state) : emptyState(initialCursor)
  if (current.version !== 1 || !text(current.cursor) || typeof current.rebuilding !== 'boolean' ||
      !['rows', 'pending', 'versions', 'pendingVersions'].every((name) => Array.isArray(current[name]))) {
    throw new TypeError('invalid ledger state')
  }
  current = { ...current, rows: index(current.rows), pending: index(current.pending),
    versions: index(current.versions), pendingVersions: index(current.pendingVersions) }
  let busy = false
  let byResponse = null

  function snapshot() {
    return structuredClone({ ...current, rows: [...current.rows.values()], pending: [...current.pending.values()],
      versions: [...current.versions.values()], pendingVersions: [...current.pendingVersions.values()] })
  }

  async function syncPage() {
    if (busy) throw new Error('ledger sync already in progress')
    busy = true
    const timeout = AbortSignal.timeout(120_000)
    const controller = new AbortController()
    const cancelTimeout = () => controller.abort(timeout.reason)
    const cancelLifecycle = () => controller.abort(signal.reason)
    timeout.addEventListener('abort', cancelTimeout, { once: true })
    if (signal?.aborted) cancelLifecycle()
    else signal?.addEventListener('abort', cancelLifecycle, { once: true })
    try {
      controller.signal.throwIfAborted()
      const target = new URL(endpoint)
      target.searchParams.set('cursor', current.cursor)
      target.searchParams.set('limit', String(limit))
      const headers = { accept: 'application/json' }
      if (key) headers.authorization = `Bearer ${key}`
      // A large gateway can spend tens of seconds on any page, including a
      // resumed cursor. Avoid aborting progress merely because it is not first.
      const response = await fetcher(target.toString(), { headers, signal: controller.signal })
      const body = await response.json()
      controller.signal.throwIfAborted()
      if (!response.ok) {
        const code = body?.error?.code
        if (CURSOR_ERRORS.has(code) && current.cursor !== 'start') {
          current = { ...current, cursor: 'start', rebuilding: true, pending: new Map(), pendingVersions: new Map() }
          return { hasMore: true, rebuilding: true, reset: true, changed: false }
        }
        const error = new Error(body?.error?.message || `Magpie feed HTTP ${response.status}`)
        error.code = code
        error.status = response.status
        throw error
      }
      if (!Array.isArray(body?.rows) || !Array.isArray(body?.deleted) || !text(body?.next_cursor) || typeof body?.has_more !== 'boolean') {
        throw new Error('invalid Magpie feed page')
      }
      if (body.has_more && body.next_cursor === current.cursor) throw new Error('Magpie feed cursor did not advance')
      // Validate before touching state; the cursor and every change commit together.
      if (![...body.rows, ...body.deleted].every(validChange)) throw new Error('invalid Magpie feed change')
      const rows = current.rebuilding ? current.pending : current.rows
      const versions = current.rebuilding ? current.pendingVersions : current.versions
      // Evaluate the caller's predicate before mutating state, so even a thrown
      // predicate cannot leave a half-applied page behind its old cursor.
      const changes = [...body.rows.map((row) => {
        const keep = row.origin === 'gateway' && text(row.original_ids?.client_response_id) && include(row)
        return { id: row.id, seq: row.seq, row: keep ? {
          id: row.id, seq: row.seq, origin: row.origin,
          original_ids: { client_response_id: row.original_ids.client_response_id, session_id: text(row.original_ids.session_id) },
          req: text(row.req), provider: text(row.provider), model: text(row.model),
          priced: row.priced === true, cost: row.cost, cache_write_1h: row.cache_write_1h,
        } : null }
      }), ...body.deleted.map(({ id, seq }) => ({ id, seq }))].sort((a, b) => a.seq - b.seq)
      let changed = false
      let indexDirty = false
      for (const change of changes) {
        if ((versions.get(change.id)?.seq ?? 0) >= change.seq) continue
        versions.set(change.id, { id: change.id, seq: change.seq })
        const previous = rows.get(change.id)
        if (change.row) {
          if (!sameRow(previous, change.row)) changed = true
          rows.set(change.id, change.row)
          indexDirty = true
        } else {
          if (previous) { changed = true; indexDirty = true }
          rows.delete(change.id)
        }
      }
      current.cursor = body.next_cursor
      if (current.rebuilding && body.has_more) { changed = false; indexDirty = false }
      if (current.rebuilding && !body.has_more) {
        changed = !sameRows(current.rows, rows)
        indexDirty = true
        current.rows = rows
        current.versions = versions
        current.pending = new Map()
        current.pendingVersions = new Map()
        current.rebuilding = false
      }
      if (indexDirty) byResponse = null
      return { hasMore: body.has_more, rebuilding: current.rebuilding, reset: false, changed }
    } finally {
      timeout.removeEventListener('abort', cancelTimeout)
      signal?.removeEventListener('abort', cancelLifecycle)
      busy = false
    }
  }

  function responseIndex() {
    if (!byResponse) {
      byResponse = new Map()
      for (const row of current.rows.values()) {
        const id = row.original_ids?.client_response_id
        const group = byResponse.get(id) ?? []
        group.push(row)
        byResponse.set(id, group)
      }
    }
    return byResponse
  }

  function normalized(row) {
    const priced = row.priced === true && typeof row.cost === 'number' && Number.isFinite(row.cost) && row.cost >= 0
    return {
      id: row.id, seq: row.seq,
      clientResponseId: text(row.original_ids?.client_response_id),
      sessionId: text(row.original_ids?.session_id),
      requestedModel: text(row.req), actualProvider: text(row.provider), actualModel: text(row.model),
      usd: priced ? row.cost : null, priced,
      // Magpie documents an omitted field as zero for older requests.
      cacheWrite1hTokens: Number.isSafeInteger(row.cache_write_1h) && row.cache_write_1h >= 0 ? row.cache_write_1h : 0,
    }
  }

  /** The source's candidate IDs, before session or model checks. */
  function candidates(clientResponseId) {
    if (current.rebuilding || !text(clientResponseId)) return []
    return (responseIndex().get(clientResponseId) ?? []).map(({ id, seq }) => ({ id, seq }))
  }

  /** Latest observed version; null row means deleted or excluded by include. */
  function version(id) {
    if (current.rebuilding || !text(id)) return null
    const item = current.versions.get(id)
    if (!item) return null
    const row = current.rows.get(id)
    return { seq: item.seq, row: row ? normalized(row) : null }
  }

  /** Exact response ID only; conflicts and multiple candidates remain distinct. */
  function lookup({ clientResponseId, sessionId, requestedModel } = {}) {
    if (current.rebuilding || !text(clientResponseId)) return { status: 'missing' }
    // A duplicated response ID is ambiguous even if another field happens to
    // disqualify one copy; those fields are guards, not tie breakers.
    const candidates = responseIndex().get(clientResponseId) ?? []
    if (!candidates.length) return { status: 'missing' }
    if (candidates.length > 1) return { status: 'ambiguous' }
    const row = candidates[0]
    const session = text(row.original_ids?.session_id)
    if (text(sessionId) && session && sessionId !== session) return { status: 'conflict' }
    if (text(requestedModel) && text(row.req) && requestedModel !== row.req) return { status: 'conflict' }
    const { clientResponseId: _response, sessionId: _session, ...match } = normalized(row)
    return { status: 'matched', match }
  }

  function match(query) {
    const result = lookup(query)
    return result.status === 'matched' ? result.match : null
  }

  return { syncPage, snapshot, lookup, match, candidates, version, ready: () => !current.rebuilding }
}
