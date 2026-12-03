/**
 * GitHub **user-to-server** OAuth for the intake form.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 *
 * The bot-authored path (`installationToken`) creates issues as
 * `lambdafolio-intake[bot]`, which has one consequence that matters: every
 * visitor is a "stranger" to `triage.yml`, whose reply handler only accepts a
 * comment from `issue.user.login`. On a bot-authored issue the submitter can
 * never correct a misreading in-thread, and the account requirement that keeps
 * spam out is gone, because the service is the account.
 *
 * A user-to-server token fixes both: the issue is authored by the person who
 * asked for it, so the reply loop works and the GitHub account gate is real.
 *
 * ── Why the existing App, not a second OAuth App ───────────────────────────
 *
 * A GitHub App already owns an OAuth client. Enabling "user authorization
 * during installation" (or using `/login/oauth/authorize`) makes the same client
 * id usable here. The App's *private key* cannot mint a user token — that needs
 * the client secret and the user's consent — so both halves are needed and
 * neither substitutes for the other:
 *
 *   private key   → acts as the App (installation token, bot authorship)
 *   client secret → exchanges a user's code for a user token (their authorship)
 *
 * ── Why the submission travels in `state` ──────────────────────────────────
 *
 * The naive version stores the pending submission in a table keyed by a random
 * state value. That needs a table, a TTL, and a delete path — three things to
 * get wrong for a form that submits a few times a week. Instead the text is
 * sealed into `state`: AES-256-GCM, key derived from the client secret (which
 * only this service knows), with a 15-minute expiry and the text bound as
 * associated data. The callback verifies and decrypts in one step, so the flow
 * survives a function restart with no storage at all.
 *
 * The trade: the submission passes through GitHub's authorize request. For a
 * public suggestion about a programming language that is acceptable; if it ever
 * stops being acceptable, swap `sealState`/`openState` for a table and nothing
 * else changes.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/** How long a pending submission stays valid. GitHub's own code is 10 minutes. */
const STATE_TTL_MS = 15 * 60 * 1000

/** The authorize page and token exchange. */
const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
const TOKEN_URL = 'https://github.com/login/oauth/access_token'

/** A submitted suggestion, sealed for the OAuth round trip. */
export interface SealedSubmission {
  text: string
  /** Where to send the visitor once the issue exists. */
  returnTo: string
}

export class OAuthConfigError extends Error {}

/** The App's OAuth client id, or null when the feature is not configured. */
export function clientId(): string | null {
  return process.env.GITHUB_APP_CLIENT_ID || null
}

/** The App's OAuth client secret, or null. Never logged, never returned to a client. */
function clientSecret(): string | null {
  return process.env.GITHUB_APP_CLIENT_SECRET || null
}

/** Whether the OAuth path can run in this deployment. */
export function oauthConfigured(): boolean {
  return Boolean(clientId() && clientSecret())
}

/**
 * The key used to seal `state`.
 *
 * Derived from the client secret with a fixed label, so rotating the secret
 * invalidates outstanding states — which is the right behaviour: a rotated
 * secret should not decrypt submissions authorised under the old one.
 */
function stateKey(): Buffer {
  const secret = clientSecret()
  if (!secret) throw new OAuthConfigError('GITHUB_APP_CLIENT_SECRET is not set.')
  return createHash('sha256').update(`lambdafolio-intake-state:${secret}`).digest()
}

/**
 * Seal a submission into an opaque `state` value.
 *
 * Format: base64url(iv) . base64url(tag) . base64url(ciphertext). Three parts
 * because GCM needs the IV and tag separately, and concatenating them without
 * lengths would be ambiguous.
 *
 * The plaintext is JSON holding the text, the return path, and an issued-at
 * timestamp — the timestamp is *inside* the ciphertext so it cannot be edited
 * without the key.
 */
export function sealState(submission: SealedSubmission): string {
  const key = stateKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plaintext = JSON.stringify({
    ...submission,
    iat: Date.now()
  })
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [iv, tag, ciphertext].map(b => b.toString('base64url')).join('.')
}

/**
 * Verify and open a `state` value.
 *
 * Returns null for anything unusable — wrong shape, tampered, or expired. Null
 * rather than an exception because every failure means the same thing to the
 * caller: send the visitor back to the form with an explanation, not a stack
 * trace.
 */
export function openState(state: string): SealedSubmission | null {
  const parts = String(state ?? '').split('.')
  if (parts.length !== 3) return null

  let key: Buffer
  try {
    key = stateKey()
  } catch {
    return null
  }

  try {
    // Destructured with explicit narrowing rather than `parts.map(...)`: under
    // `noUncheckedIndexedAccess` each element is `Buffer | undefined`, and
    // passing one to `createDecipheriv` would be a runtime throw for a
    // three-part string that is malformed in a different way.
    const iv = Buffer.from(parts[0] ?? '', 'base64url')
    const tag = Buffer.from(parts[1] ?? '', 'base64url')
    const ciphertext = Buffer.from(parts[2] ?? '', 'base64url')
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) return null

    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    const parsed = JSON.parse(plaintext) as SealedSubmission & { iat?: number }

    if (typeof parsed?.text !== 'string' || typeof parsed?.iat !== 'number') return null
    if (Date.now() - parsed.iat > STATE_TTL_MS) return null

    return { text: parsed.text, returnTo: parsed.returnTo }
  } catch {
    // A bad tag throws here; so does malformed JSON and a bad base64url part.
    return null
  }
}

/**
 * The URL that starts the flow.
 *
 * `state` carries the sealed submission, and no `scope` is requested: opening an
 * issue on a public repository needs no scope beyond the default `read:user`,
 * which is the App's own limit. Asking for `repo` would demand far more consent
 * than the task needs, which is both worse UX and a bigger blast radius if the
 * token leaked.
 */
export function authorizeUrl(submission: SealedSubmission): string {
  const id = clientId()
  if (!id) throw new OAuthConfigError('GITHUB_APP_CLIENT_ID is not set.')
  const params = new URLSearchParams({
    client_id: id,
    state: sealState(submission)
  })
  return `${AUTHORIZE_URL}?${params.toString()}`
}

/**
 * Exchange an OAuth `code` for a user-to-server token.
 *
 * The token is used for exactly one request (create the issue) and never stored.
 * That is the whole reason this flow is safe to run on a shared function: there
 * is no session to leak and nothing to revoke.
 */
export async function userToken(code: string): Promise<string> {
  const id = clientId()
  const secret = clientSecret()
  if (!id || !secret) throw new OAuthConfigError('GitHub OAuth is not configured.')

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      // GitHub requires a UA on every API call, including this one.
      'User-Agent': 'lambdafolio-intake'
    },
    body: JSON.stringify({
      client_id: id,
      client_secret: secret,
      code
    })
  })

  if (!res.ok) {
    throw new OAuthConfigError(`GitHub refused the token exchange (${res.status}).`)
  }

  const body = (await res.json()) as { access_token?: string; error?: string }
  if (!body.access_token) {
    // GitHub answers 200 with `error` for a bad or reused code, so an ok status
    // is not a success signal here.
    throw new OAuthConfigError(`GitHub did not return a token: ${body.error ?? 'unknown error'}`)
  }
  return body.access_token
}
