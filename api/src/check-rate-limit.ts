/**
 * Checks for the rate limiter (api/src/rate-limit.ts).
 *
 * Run: npm run check:api  (compiled by tsc first)
 *
 * The limiter is the only thing between a public POST endpoint and an anonymous
 * `for` loop that fills the issue tracker, so two properties are tested rather
 * than assumed:
 *
 *   1. it actually refuses requests past the limit within a window;
 *   2. it FAILS OPEN — a storage outage must not take the intake form down.
 *
 * The Table client is injected through the module's test seam, so this runs
 * offline with no Azure credentials.
 */
import assert from 'node:assert/strict'
import {
  checkRateLimit, __setTableClientForTests, LIMITS, WINDOW_MINUTES
} from './rate-limit.js'

let passed = 0
async function ok(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`  ok    ${name}`)
  } catch (err) {
    console.error(`  FAIL  ${name}\n        ${message(err)}`)
    process.exitCode = 1
  }
}

/** A store failure can be switched on by a test to simulate an outage. */
type FailMode = string | null

/**
 * In-memory stand-in for a TableClient, plus a failure switch.
 *
 * It models ETags and conditional writes, because that is the property the tests
 * have to be able to prove. A fake that accepted every write would pass whether
 * or not the limiter was atomic — which is exactly how the original
 * read-then-write version looked correct.
 *
 * `loseRaces` makes the next N conditional updates fail with 412 so a test can
 * drive the retry path deterministically.
 */
function fakeStore() {
  const rows = new Map<string, { entity: Record<string, unknown>; etag: string }>()
  const state: { failMode: FailMode; loseRaces: number; updates: number } = {
    failMode: null,
    loseRaces: 0,
    updates: 0
  }
  let etagSeq = 0
  const missing = () => {
    const err = new Error('not found') as Error & { statusCode?: number }
    err.statusCode = 404
    return err
  }
  const conflict = () => {
    const err = new Error('precondition failed') as Error & { statusCode?: number }
    err.statusCode = 412
    return err
  }
  const exists = () => {
    const err = new Error('already exists') as Error & { statusCode?: number }
    err.statusCode = 409
    return err
  }
  return {
    rows,
    state,
    getEntity: async (pk: string, rk: string): Promise<unknown> => {
      if (state.failMode) throw new Error(state.failMode)
      const row = rows.get(`${pk}/${rk}`)
      if (!row) throw missing()
      return { ...row.entity, etag: row.etag }
    },
    createEntity: async (e: Record<string, unknown>): Promise<void> => {
      if (state.failMode) throw new Error(state.failMode)
      const key = `${e['partitionKey']}/${e['rowKey']}`
      if (rows.has(key)) throw exists()
      rows.set(key, { entity: { ...e }, etag: `e${++etagSeq}` })
    },
    updateEntity: async (
      e: Record<string, unknown>,
      _mode?: string,
      options?: { etag?: string }
    ): Promise<void> => {
      if (state.failMode) throw new Error(state.failMode)
      state.updates++
      if (state.loseRaces > 0) {
        state.loseRaces--
        throw conflict()
      }
      const key = `${e['partitionKey']}/${e['rowKey']}`
      const row = rows.get(key)
      if (!row) throw missing()
      // Conditional write: a stale ETag must be rejected, as the service does.
      if (options?.etag !== undefined && options.etag !== '' && options.etag !== row.etag) {
        throw conflict()
      }
      row.entity = { ...row.entity, ...e }
      row.etag = `e${++etagSeq}`
    },
    // Kept for interface compatibility; the limiter no longer merges blind.
    upsertEntity: async (e: Record<string, unknown>): Promise<void> => {
      const key = `${e['partitionKey']}/${e['rowKey']}`
      rows.set(key, { entity: { ...e }, etag: `e${++etagSeq}` })
    },
    createTable: async (): Promise<void> => {}
  }
}

const store = fakeStore()
__setTableClientForTests(store as never)

console.log('rate limit: counting')

await ok('allows up to the limit, then refuses', async () => {
  store.rows.clear()
  store.state.loseRaces = 0
  const ip = '203.0.113.1'
  for (let i = 0; i < LIMITS.parse; i++) {
    const r = await checkRateLimit(ip, 'parse')
    assert.equal(r.allowed, true, `request ${i + 1} should be allowed`)
  }
  const over = await checkRateLimit(ip, 'parse')
  assert.equal(over.allowed, false, `request ${LIMITS.parse + 1} should be refused`)
  assert.equal(over.remaining, 0)
})

await ok('the counter never overcounts or undercounts across a window', async () => {
  store.rows.clear()
  store.state.loseRaces = 0
  const ip = '203.0.113.10'
  for (let i = 0; i < LIMITS.parse; i++) await checkRateLimit(ip, 'parse')
  const key = [...store.rows.keys()][0]
  if (!key) throw new Error('expected a stored row')
  assert.equal(store.rows.get(key)?.entity['count'], LIMITS.parse, 'each allowed request increments exactly once')
})

await ok('a lost ETag race is retried, not silently dropped', async () => {
  store.rows.clear()
  store.state.loseRaces = 0
  const ip = '203.0.113.11'
  // Seed a row so the next call takes the update path, then make that one
  // conditional write lose a race.
  await checkRateLimit(ip, 'parse')
  store.state.loseRaces = 1
  const r = await checkRateLimit(ip, 'parse')
  assert.equal(r.allowed, true, 'a conflicting write must be retried, not treated as a failure')
  assert.equal(r.skipped, undefined, 'a successful retry is not a degraded result')
  const key = [...store.rows.keys()][0]
  if (!key) throw new Error('expected a stored row')
  assert.equal(store.rows.get(key)?.entity['count'], 2, 'the retried increment still lands exactly once')
})

await ok('a stale ETag is rejected by the store', async () => {
  // Guards the assumption the limiter relies on: if the fake accepted a stale
  // ETag, the atomicity tests above would pass without proving anything.
  store.rows.clear()
  store.state.loseRaces = 0
  await checkRateLimit('203.0.113.12', 'parse')
  const key = [...store.rows.keys()][0]
  if (!key) throw new Error('expected a stored row')
  const row = store.rows.get(key)
  if (!row) throw new Error('expected the row to exist')
  const [partitionKey, rowKey] = key.split('/')
  await assert.rejects(
    () => store.updateEntity({ partitionKey, rowKey, count: 99 }, 'Merge', { etag: 'stale' }),
    (err: unknown) => (err as { statusCode?: number }).statusCode === 412
  )
  assert.notEqual(row.entity['count'], 99, 'the rejected write must not have applied')
})

console.log('rate limit: scope')

await ok('parse attempts do not consume the confirm budget', async () => {
  store.rows.clear()
  store.state.loseRaces = 0
  const ip = '203.0.113.20'
  // Exhaust parse entirely.
  for (let i = 0; i < LIMITS.parse + 1; i++) await checkRateLimit(ip, 'parse')
  assert.equal((await checkRateLimit(ip, 'parse')).allowed, false, 'parse is exhausted')
  assert.equal((await checkRateLimit(ip, 'confirm')).allowed, true, 'confirm must have its own budget')
})

await ok('each scope gets its own row', async () => {
  store.rows.clear()
  store.state.loseRaces = 0
  const ip = '203.0.113.21'
  await checkRateLimit(ip, 'parse')
  await checkRateLimit(ip, 'confirm')
  assert.equal(store.rows.size, 2, 'one counter per scope, not one shared counter')
  const keys = [...store.rows.keys()]
  assert.ok(keys.some(k => (k.split('/')[1] ?? '').startsWith('parse:')), 'parse row is scope-prefixed')
  assert.ok(keys.some(k => (k.split('/')[1] ?? '').startsWith('confirm:')), 'confirm row is scope-prefixed')
})

await ok('a normal parse/confirm pair costs one unit from each budget', async () => {
  store.rows.clear()
  store.state.loseRaces = 0
  const ip = '203.0.113.22'
  await checkRateLimit(ip, 'parse')
  const confirm = await checkRateLimit(ip, 'confirm')
  assert.equal(confirm.remaining, LIMITS.confirm - 1, 'confirm starts at its own limit, not a shared one')
})

await ok('confirm is stricter than parse', async () => {
  assert.ok(LIMITS.confirm < LIMITS.parse, 'confirm creates issues, so it must be tighter')
  store.rows.clear()
  const ip = '203.0.113.2'
  for (let i = 0; i < LIMITS.confirm; i++) {
    assert.equal((await checkRateLimit(ip, 'confirm')).allowed, true)
  }
  assert.equal((await checkRateLimit(ip, 'confirm')).allowed, false)
})

await ok('a different IP has its own budget', async () => {
  store.rows.clear()
  for (let i = 0; i < LIMITS.parse; i++) await checkRateLimit('198.51.100.1', 'parse')
  assert.equal((await checkRateLimit('198.51.100.1', 'parse')).allowed, false)
  assert.equal((await checkRateLimit('198.51.100.2', 'parse')).allowed, true)
})

await ok('counts down `remaining`', async () => {
  store.rows.clear()
  const first = await checkRateLimit('203.0.113.9', 'parse')
  const second = await checkRateLimit('203.0.113.9', 'parse')
  assert.equal(first.remaining, LIMITS.parse - 1)
  assert.equal(second.remaining, LIMITS.parse - 2)
})

console.log('rate limit: privacy')

await ok('stores a hash, never the raw IP', async () => {
  store.rows.clear()
  store.state.loseRaces = 0
  await checkRateLimit('203.0.113.7', 'parse')
  const keys = [...store.rows.keys()]
  assert.equal(keys.length, 1)
  const only = keys[0]
  if (!only) throw new Error('expected one stored row')
  assert.ok(!only.includes('203.0.113.7'), 'the raw IP must not appear in the key')
  const rowKey = only.split('/')[1] ?? ''
  assert.match(rowKey, /^(parse|confirm):[0-9a-f]{64}$/, 'rowKey should be the scope plus a sha-256 hex digest')
})

await ok('the same IP reuses one row within a window', async () => {
  store.rows.clear()
  await checkRateLimit('203.0.113.8', 'parse')
  await checkRateLimit('203.0.113.8', 'parse')
  assert.equal(store.rows.size, 1)
})

console.log('rate limit: failure policy')

await ok('a storage outage allows the request', async () => {
  store.rows.clear()
  store.state.failMode = 'storage is down'
  const r = await checkRateLimit('203.0.113.3', 'parse')
  assert.equal(r.allowed, true, 'failing closed would turn a storage blip into an outage')
  assert.equal(r.skipped, 'error')
  store.state.failMode = null
})

await ok('a missing IP is allowed and not bucketed', async () => {
  store.rows.clear()
  const r = await checkRateLimit('', 'parse')
  assert.equal(r.allowed, true)
  assert.equal(r.skipped, 'no-ip')
  assert.equal(store.rows.size, 0, 'no row is written without an IP')
})

await ok('a comma-separated proxy chain uses the first entry', async () => {
  store.rows.clear()
  await checkRateLimit('203.0.113.4, 10.0.0.1, 10.0.0.2', 'parse')
  // Same first entry -> same bucket, so only one row exists.
  await checkRateLimit('203.0.113.4', 'parse')
  assert.equal(store.rows.size, 1, 'the left-most address is the client')
})

await ok('the window is a sane number of minutes', () => {
  assert.ok(WINDOW_MINUTES >= 1 && WINDOW_MINUTES <= 1440)
})

console.log(`\n${passed} assertion(s) passed`)

/** Narrow an unknown `catch` binding to a printable message. */
function message(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
