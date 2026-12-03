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

/** In-memory stand-in for a TableClient, plus a failure switch. */
function fakeStore() {
  const rows = new Map<string, unknown>()
  const state: { failMode: FailMode } = { failMode: null }
  return {
    rows,
    state,
    getEntity: async (pk: string, rk: string): Promise<unknown> => {
      if (state.failMode) throw new Error(state.failMode)
      const row = rows.get(`${pk}/${rk}`)
      if (!row) {
        const err = new Error('not found') as Error & { statusCode?: number }
        err.statusCode = 404
        throw err
      }
      return row
    },
    upsertEntity: async (e: { partitionKey: string; rowKey: string }): Promise<void> => {
      if (state.failMode) throw new Error(state.failMode)
      rows.set(`${e.partitionKey}/${e.rowKey}`, e)
    },
    createTable: async (): Promise<void> => {}
  }
}

const store = fakeStore()
__setTableClientForTests(store as never)

console.log('rate limit: counting')

await ok('allows up to the limit, then refuses', async () => {
  store.rows.clear()
  const ip = '203.0.113.1'
  for (let i = 0; i < LIMITS.parse; i++) {
    const r = await checkRateLimit(ip, 'parse')
    assert.equal(r.allowed, true, `request ${i + 1} should be allowed`)
  }
  const over = await checkRateLimit(ip, 'parse')
  assert.equal(over.allowed, false, `request ${LIMITS.parse + 1} should be refused`)
  assert.equal(over.remaining, 0)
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
  await checkRateLimit('203.0.113.7', 'parse')
  const keys = [...store.rows.keys()]
  assert.equal(keys.length, 1)
  const only = keys[0]
  if (!only) throw new Error('expected one stored row')
  assert.ok(!only.includes('203.0.113.7'), 'the raw IP must not appear in the key')
  assert.match(only.split('/')[1] ?? '', /^[0-9a-f]{64}$/, 'rowKey should be a sha-256 hex digest')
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
