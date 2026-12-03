/**
 * Response helpers shared by both routes.
 *
 * CORS is applied here rather than relying on the platform setting alone: the
 * app setting covers preflight, but an explicit header on every response makes
 * the contract visible in the code and works identically under `func start`,
 * where platform CORS is not in play.
 */
const ORIGIN: string = process.env.ALLOWED_ORIGIN ?? 'https://lambdafolio.github.io'

/** Headers for every response. */
export function baseHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
    Vary: 'Origin'
  }
}

export function respond(status: number, payload: unknown): {
  status: number
  headers: Record<string, string>
  body: string
} {
  return {
    status,
    headers: baseHeaders(),
    // `jsonBody` would serialise too, but explicit stringify keeps the shape
    // identical between local and hosted runs.
    body: JSON.stringify(payload)
  }
}

/** Preflight. Azure Functions does not auto-answer OPTIONS for every runtime. */
export function preflight(): { status: number; headers: Record<string, string>; body: string } {
  return { status: 204, headers: baseHeaders(), body: '' }
}

/**
 * The caller's IP, for rate limiting.
 *
 * `x-forwarded-for` is a comma-separated chain; the left-most entry is the
 * original client. It is trivially spoofable in general, but on Azure Functions
 * the platform prepends the real address and the app is not reachable except
 * through it, so the first entry is the one to trust. `x-client-ip` is checked
 * as a fallback because App Service populates it directly.
 *
 * Rate limiting uses this only as a bucketing key, so a spoofed value degrades
 * to "some other bucket" rather than bypassing the check entirely — the bucket
 * is still counted, just under a different hash.
 */
export function clientIp(request: { headers: { get(name: string): string | null } }): string {
  const fwd = request.headers.get('x-forwarded-for')
  if (fwd) return (String(fwd).split(',')[0] ?? '').trim()
  return request.headers.get('x-client-ip') ?? ''
}

/**
 * HTTP status for a thrown value.
 *
 * `BadRequest` carries an explicit `status`; anything else is an unexpected
 * failure and becomes a 500. Narrowing here keeps every handler's `catch` to one
 * line and stops `err.status ?? 500` being re-derived in each of them.
 */
export function statusOf(err: unknown): number {
  if (err && typeof err === 'object' && 'status' in err) {
    const status = (err as { status?: unknown }).status
    if (typeof status === 'number') return status
  }
  return 500
}

/** Printable message for a thrown value. */
export function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
