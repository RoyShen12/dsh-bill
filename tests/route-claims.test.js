import assert from 'node:assert/strict'
import { createRouteClaims } from '../lib/route-claims.js'

const a = { responseId: 'one', sessionId: 'first' }
const duplicate1 = { responseId: 'dup', sessionId: 'first' }
const duplicate2 = { responseId: 'dup', sessionId: 'second' }
const pending = { responseId: 'pending', sessionId: 'first' }
const crossRing = { responseId: 'cross', sessionId: 'first' }
const crossPending = { responseId: 'cross', sessionId: 'second' }
const ring = [a, duplicate1, duplicate2, crossRing, {}, { responseId: '' }]
const archived = [pending, crossPending]
const claims = createRouteClaims(ring, archived)
assert.equal(claims.count('one'), 1)
assert.equal(claims.count('dup'), 2)
assert.equal(claims.count('cross'), 2)
assert.equal(claims.count('absent'), 0)
assert.equal(claims.count(null), 0)
assert.equal(claims.hasUnique('one'), true)
assert.equal(claims.hasUnique('one', a), true)
assert.equal(claims.hasUnique('one', { ...a }), false)
assert.equal(claims.hasUnique('pending', pending), true)
assert.equal(claims.hasUnique('dup'), false)
assert.equal(claims.hasUnique('cross'), false)
assert.equal(claims.hasUnique(''), false)
assert.equal(claims.hasUnique('absent'), false)
assert.equal(claims.hasUnique(null), false)

// Even two references to one object represent two positions in the ledger.
assert.equal(createRouteClaims([a, a]).hasUnique('one', a), false)
// Query-only backfill copies do not enter the index; replacing collections means
// rebuilding rather than mutating an existing snapshot.
ring.push({ ...a })
assert.equal(claims.hasUnique('one', a), true)
assert.equal(createRouteClaims(ring, archived).hasUnique('one'), false)
assert.throws(() => createRouteClaims({}, []), TypeError)
console.log('route claims tests passed')
