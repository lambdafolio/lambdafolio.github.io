/**
 * GitHub App authentication: mint short-lived installation tokens.
 *
 * Why an App rather than a personal access token:
 *
 *   - A PAT is a *human* credential. It is capped by org policy (366 days here),
 *     tied to one person's account, and dies when that person leaves or revokes
 *     it. Rotating it annually is a recurring chore with no security upside for
 *     a bot that only opens one kind of issue.
 *   - An App's private key has no expiry. It signs a JWT (10 minutes), which is
 *     exchanged for an installation token (1 hour), which is what actually calls
 *     the API. The long-lived secret is used for nothing else.
 *   - Issues are authored by `lambdafolio-intake[bot]`, so the tracker records a
 *     service rather than borrowing someone's identity.
 *
 * The private key lives in the committed dotenvx ciphertext (`.env.production`),
 * like every other secret in this project. It is never an app setting.
 */
import { createSign } from 'node:crypto'

/** Installation tokens last an hour; refresh a little early to avoid races. */
const TOKEN_TTL_MS = 55 * 60 * 1000

/** Cached installation token and the moment it stops being usable. */
interface CachedToken {
  token: string
  expiresAt: number
}

let cached: CachedToken | null = null

/**
 * Read the private key from the environment.
 *
 * dotenvx stores multi-line values with literal `\n` escapes, so they are
 * converted back to real newlines here. Without this the PEM parser fails with
 * an opaque "no start line" error.
 */
function privateKey(): string | null {
  const raw = process.env.GITHUB_APP_PRIVATE_KEY
  if (!raw) return null
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw
}

/**
 * Base64url-encode bytes.
 *
 * Takes a Buffer, not a string, because the two inputs differ in kind: the JWT
 * parts are JSON text (encode the UTF-8 bytes), while the RSA signature is
 * already raw bytes. Encoding the signature's *base64 text* a second time
 * produced a 459-character signature that no verifier accepts — GitHub included.
 */
function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/**
 * Build the App JWT.
 *
 * `iat` is backdated 60s because GitHub rejects a token whose `iat` is in the
 * future, and clocks drift. `exp` is capped at 10 minutes — GitHub's hard limit.
 */
function appJwt(appId: string, key: string): string {
  const now = Math.floor(Date.now() / 1000)
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64url(JSON.stringify({
    iat: now - 60,
    exp: now + 540,
    iss: String(appId)
  }))

  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${payload}`)
  // `sign` returns the raw signature bytes; base64url takes them as-is.
  const signature = base64url(signer.sign(key))

  return `${header}.${payload}.${signature}`
}

/**
 * Get an installation token, cached until shortly before expiry.
 *
 * Returns `{ token, source }` where `source` says whether it came from the App
 * or from a fallback PAT. The distinction matters for debugging: an issue
 * authored by a person instead of the bot means the App path is not working.
 */
export interface InstallationToken {
  token: string
  /** `app` when minted from the App key, `pat-fallback` when a PAT was used. */
  source: 'app' | 'app-cache' | 'pat-fallback'
}

export async function installationToken(): Promise<InstallationToken> {
  if (cached && cached.expiresAt > Date.now()) {
    return { token: cached.token, source: 'app-cache' as const }
  }

  const appId = process.env.GITHUB_APP_ID
  const key = privateKey()
  const owner = process.env.GITHUB_APP_INSTALLATION_OWNER

  // Fallback: a PAT, for local development or before the App is installed.
  if (!appId || !key || !owner) {
    const pat = process.env.GITHUB_TOKEN
    if (pat) return { token: pat, source: 'pat-fallback' as const }
    throw new Error(
      'No GitHub credential: set GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY ' +
      '(and GITHUB_APP_INSTALLATION_OWNER), or GITHUB_TOKEN.'
    )
  }

  const jwt = appJwt(appId, key)
  const headers = {
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'lambdafolio-intake'
  }

  // Find the installation for the org. `/orgs/{org}/installation` is the direct
  // route and avoids paging through every installation the App has.
  const instRes = await fetch(`https://api.github.com/orgs/${owner}/installation`, { headers })
  if (!instRes.ok) {
    throw new Error(`could not resolve the App installation for "${owner}" (${instRes.status})`)
  }
  const installation = (await instRes.json()) as { id: number }

  const tokenRes = await fetch(
    `https://api.github.com/app/installations/${installation.id}/access_tokens`,
    { method: 'POST', headers }
  )
  if (!tokenRes.ok) {
    throw new Error(`could not mint an installation token (${tokenRes.status})`)
  }
  const { token, expires_at } = (await tokenRes.json()) as { token: string; expires_at?: string }

  cached = {
    token,
    // Prefer the server's expiry; fall back to a conservative local TTL.
    expiresAt: expires_at ? new Date(expires_at).getTime() - 60_000 : Date.now() + TOKEN_TTL_MS
  }

  return { token, source: 'app' as const }
}

/** Test seam, mirroring the rate limiter's. */
export function __resetTokenCacheForTests() {
  cached = null
}

/**
 * Test seam for the JWT builder.
 *
 * Exported so a check can verify the signature against the public half of a
 * throwaway key. Without this, the double-encoding regression (a 459-character
 * signature that GitHub rejects) had no offline proof: every other check stubs
 * `fetch`, so a malformed JWT still looked like a successful auth.
 */
export const __appJwtForTests = appJwt
