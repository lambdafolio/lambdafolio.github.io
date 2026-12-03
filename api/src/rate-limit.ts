/**
 * Per-IP rate limiting, backed by the Table storage the app already has.
 *
 * Why not a captcha: the threat here is not "a bot posts spam in a comment box",
 * it is "someone fills the issue tracker with junk using our GitHub token".
 * A rate limit addresses that directly, needs no third party, and adds no
 * account for the operator to manage — which is why this replaced Cloudflare
 * Turnstile rather than sitting beside it.
 *
 * Why Table storage rather than memory: Consumption instances are recycled and
 * scale out to several workers, so an in-process counter would neither survive
 * nor be shared. The app already holds `Storage Table Data Contributor` for the
 * Functions host, so the store costs nothing extra.
 *
 * Failure policy: if the limiter cannot be reached, requests are ALLOWED and the
 * failure is logged. Rate limiting is a mitigation, not an authorisation check —
 * failing closed would turn a storage blip into an outage of the intake form,
 * and the worst case of failing open is the spam the limiter exists to slow.
 */
import { TableClient } from '@azure/data-tables'

const TABLE = 'intakerate'

/** Fixed window, in minutes. A window is one row per IP. */
const WINDOW_MINUTES = 60

/** Requests allowed per IP per window. `confirm` is tighter: it creates issues. */
export const LIMITS = {
  parse: 20,
  confirm: 5
}

export { WINDOW_MINUTES }

/**
 * The slice of `TableClient` this module uses.
 *
 * Declared structurally so the offline tests can inject a fake without
 * implementing the whole SDK surface, and so the test seam has a real type
 * instead of `any`.
 */
export interface RateLimitStore {
  getEntity(partitionKey: string, rowKey: string): Promise<Record<string, unknown>>
  upsertEntity(entity: Record<string, unknown>, mode?: 'Merge' | 'Replace'): Promise<void>
  updateEntity(entity: Record<string, unknown>, mode?: 'Merge' | 'Replace', options?: { etag?: string }): Promise<void>
  createEntity(entity: Record<string, unknown>): Promise<void>
  createTable(): Promise<void>
}

/** Conflict from a conditional update: another request changed the row first. */
function isConflict(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 412
}

/** Precondition failed on create: the row already exists. */
function isExists(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 409
}

/** Row absent. */
function isMissing(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 404
}

let client: RateLimitStore | null = null

/**
 * Test seam: replace the Table client.
 *
 * Exported so `check-rate-limit.mjs` can exercise the counting logic offline.
 * A module-level singleton is right for the runtime (one client per worker) but
 * untestable without a seam, and mocking `@azure/data-tables` by module surgery
 * is more fragile than this one line.
 */
export function __setTableClientForTests(fake: RateLimitStore | null): void {
  client = fake
}

/** Lazily create the table client; the table itself is created on first use. */
async function table(): Promise<RateLimitStore | null> {
  if (client) return client

  // The rate limiter uses its OWN connection settings, not the host's.
  //
  // The host connection (`AzureWebJobsStorage`) has to be key-based on
  // Consumption, because Azure Files does not support managed identity there.
  // Table storage *does*, so this path stays credential-free — which is why the
  // two are configured separately rather than sharing one setting.
  const account = process.env.RATE_LIMIT_STORAGE__accountName
  const endpoint = process.env.RATE_LIMIT_STORAGE__tableServiceUri

  if (!account || !endpoint) {
    console.warn('[ratelimit] no table connection configured — limiting disabled')
    return null
  }

  const { DefaultAzureCredential } = await import('@azure/identity')
  client = new TableClient(endpoint, TABLE, new DefaultAzureCredential()) as unknown as RateLimitStore

  // The table must exist before the first write; create it once, tolerate races
  // and the "already exists" case, and keep going if creation fails (the
  // failure policy is to allow requests).
  try {
    await client.createTable()
  } catch (err) {
    const e = err as { statusCode?: number; message?: string } | null
    if (e?.statusCode !== 409) {
      console.warn('[ratelimit] could not ensure table:', e?.message ?? err)
    }
  }

  return client
}

/**
 * Hash the client IP.
 *
 * Stored hashed, not raw: the counter only needs to recognise the same caller
 * again, and a table of visitor IPs is a privacy liability with no upside. Salted
 * so the hash cannot be reversed by enumerating the IPv4 space.
 */
async function hashedIp(ip: string): Promise<string> {
  const salt = process.env.RATE_LIMIT_SALT ?? 'lambdafolio'
  const data = new TextEncoder().encode(`${salt}:${ip}`)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** The current fixed window's key component. */
function windowKey(now: Date = new Date()): string {
  const bucket = Math.floor(now.getTime() / (WINDOW_MINUTES * 60_000))
  return `${bucket}`
}

/**
 * How many times one check will retry a lost ETag race before giving up.
 *
 * Each retry re-reads the row and re-attempts the guarded write, so a caller
 * competing with a handful of concurrent requests still lands. Running out is
 * treated as "allow" — see the failure policy at the top of the file.
 */
const MAX_ATTEMPTS = 4

/** Outcome of one rate-limit check. */
export interface RateLimitResult {
  allowed: boolean
  remaining: number
  limit: number
  /** Set when the check was skipped: no IP, no store, or a store failure. */
  skipped?: 'no-ip' | 'no-storage' | 'error'
}

/**
 * Count a request and decide whether it is allowed.
 *
 * Returns `{ allowed, remaining, limit, retryAfter }`. Never throws: see the
 * failure policy at the top of this file.
 *
 * This is deliberately a fixed-window counter rather than the sliding-window
 * or block strategy that `rate-limiter-flexible` offers. The library has no
 * Azure Table store, so adopting it would mean either a new paid Redis resource
 * (~$15/mo for a form that submits a few times a week) or writing a store
 * adapter that reimplements exactly what this file already does. A fixed window
 * is the right complexity for the threat: it stops a `for` loop, which is what
 * the endpoint actually faces, and its one weakness — a caller can burst across
 * a window boundary — is bounded by `limit` twice per hour rather than unbounded.
 */
export async function checkRateLimit(
  ip: string | null | undefined,
  scope: 'parse' | 'confirm' = 'parse'
): Promise<RateLimitResult> {
  const limit = scope === 'confirm' ? LIMITS.confirm : LIMITS.parse
  const rawIp = (String(ip ?? '').split(',')[0] ?? '').trim()

  // No IP means we cannot attribute the request; allow it rather than lock out a
  // caller whose address the platform did not forward. Note the contrast with
  // using a literal 'unknown' key: that would put every unattributable caller in
  // one bucket, letting one of them consume everyone else's budget.
  if (!rawIp) return { allowed: true, remaining: limit, limit, skipped: 'no-ip' as const }

  try {
    const tableClient = await table()
    if (!tableClient) return { allowed: true, remaining: limit, limit, skipped: 'no-storage' as const }

    const partitionKey = windowKey()
    // The scope is part of the key, not just a stored column. Sharing one
    // counter made five parse attempts exhaust the entire confirm budget, so a
    // visitor could browse-search their way into being unable to submit — and
    // every normal parse/confirm pair spent two units of the tighter allowance.
    const rowKey = `${scope}:${await hashedIp(rawIp)}`

    // Atomic increment.
    //
    // `Merge` UPDATES properties; it does not add to a number. Reading a count
    // and writing `count + 1` therefore loses concurrent updates: N requests can
    // all read 0 and all write 1, so the limiter silently permits far more than
    // `limit`. Each write is therefore guarded by the ETag we read, which makes
    // the store reject it (412) if anyone else got there first; on rejection we
    // re-read and try again.
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let entity: Record<string, unknown> | null = null
      try {
        entity = await tableClient.getEntity(partitionKey, rowKey)
      } catch (err) {
        // 404 is the normal first-request path, not an error.
        if (!isMissing(err)) throw err
      }

      const current = Number(entity?.['count'] ?? 0)
      if (current >= limit) {
        return { allowed: false, remaining: 0, limit }
      }

      const next = {
        partitionKey,
        rowKey,
        count: current + 1,
        scope,
        // Advisory only — the row is partitioned by window, so a stale one is
        // never read again. Storage lifecycle rules are what actually reap it.
        expiresAt: Math.floor(Date.now() / 1000) + WINDOW_MINUTES * 180
      }

      try {
        if (!entity) {
          // Conditional create: 409 means a concurrent request created it, so
          // fall through to another attempt rather than overwriting its count.
          await tableClient.createEntity(next)
        } else {
          // `Merge` keeps us from rewriting fields another writer owns, while
          // the ETag makes the write conditional on nothing having changed.
          await tableClient.updateEntity(next, 'Merge', { etag: String(entity['etag'] ?? entity['odata.etag'] ?? '') })
        }
        return { allowed: true, remaining: limit - current - 1, limit }
      } catch (err) {
        if (isConflict(err) || isExists(err)) continue
        throw err
      }
    }

    // Every attempt lost a race. Allow: the caller was competing, not looping,
    // and a false refusal costs a legitimate visitor their submission.
    console.warn('[ratelimit] gave up after contention; allowing request')
    return { allowed: true, remaining: limit, limit, skipped: 'error' as const }
  } catch (err) {
    const e = err as { message?: string } | null
    console.error('[ratelimit] check failed, allowing request:', e?.message ?? err)
    return { allowed: true, remaining: limit, limit, skipped: 'error' as const }
  }
}
