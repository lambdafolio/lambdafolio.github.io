/**
 * Load the committed dotenvx ciphertext into `process.env`.
 *
 * `.env.production` is ciphertext in the repository; `DOTENV_PRIVATE_KEY_PRODUCTION`
 * is the only secret in the Function App's configuration and is what unlocks it.
 * Decrypting here, rather than storing each key as an app setting, keeps one
 * source of truth for local runs, CI, and the deployed service — the cathedral
 * pattern (final-hill/cathedral).
 *
 * Resolution is attempted in several places on purpose: the deployment package
 * layout differs between `WEBSITE_RUN_FROM_PACKAGE=1` (zip expanded under
 * /home/site/wwwroot) and a local `func start` (repo root), and ESM provides no
 * `__dirname`.
 */
import { config as dotenvxConfig } from '@dotenvx/dotenvx'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** Candidate locations, nearest first. */
const CANDIDATES = [
  // Compiled layout: api/dist/api/src -> api/dist, which IS the package root.
  // This is the path that matters in Azure, where the zip's contents are the
  // package root and `.env.production` sits beside `host.json`.
  join(here, '..', '..', '.env.production'),
  // Source layout (running from api/src via a TS loader): api/src -> repo root.
  join(here, '..', '..', '..', '.env.production'),
  // Whatever directory the process was started in.
  join(process.cwd(), '.env.production'),
  // Expanded zip under App Service, if the layout differs from the above.
  '/home/site/wwwroot/.env.production'
]

/**
 * Result of a load attempt. A discriminated union rather than an optional-field
 * object, so `if (r.ok)` narrows `r.path` to a string and callers cannot read a
 * reason that was never set.
 */
export type EnvResult =
  | { ok: true; path: string }
  | { ok: false; path: string | null; error: string }

let cached: EnvResult | null = null

/**
 * Decrypt `.env.production` into `process.env`. Idempotent, and cached so the
 * first request pays the decrypt and the rest do not.
 */
export function loadEnv(): EnvResult {
  if (cached) return cached

  const path = CANDIDATES.find(p => existsSync(p))
  if (!path) {
    // Loud, because every later call fails with a less obvious error otherwise.
    console.error('[env] .env.production not found; tried:', CANDIDATES.join(', '))
    cached = { ok: false, path: null, error: '.env.production not found' }
    return cached
  }

  const result = dotenvxConfig({ path, quiet: true })

  // `parsed` is NOT a success signal. On a missing or wrong private key dotenvx
  // still returns `parsed` — populated with the *still-encrypted* values — and
  // reports the problem only via `error`. It also writes those encrypted strings
  // into `process.env`, so a naive "is the key set?" check passes while the
  // value is `encrypted:BGmE...`.
  //
  // `error` is an OBJECT (code / help / messageWithHelp), not a string, so
  // `error.message` is undefined — which is exactly how the first version of
  // this guard let a failed decrypt through. Both shapes are handled.
  const failure = describeFailure(result.error)
  if (failure) {
    console.error('[env] failed to decrypt', path, '-', failure)
    scrubEncryptedValues(result.parsed)
    cached = { ok: false, path, error: failure }
    return cached
  }

  // Belt and braces: a "successful" decrypt must have produced the key the
  // service actually needs, and it must not still be ciphertext.
  const key = process.env.OLLAMA_API_KEY
  if (!key || key.startsWith('encrypted:')) {
    const reason = !key ? 'OLLAMA_API_KEY missing' : 'OLLAMA_API_KEY is still ciphertext'
    console.error('[env] decrypted', path, 'but', reason)
    scrubEncryptedValues(result.parsed)
    cached = { ok: false, path, error: reason }
    return cached
  }

  cached = { ok: true, path }
  return cached
}

/**
 * Reduce dotenvx's error to a one-line reason.
 *
 * The declared type is deliberately loose: dotenvx returns an object with
 * `code`/`help`/`messageWithHelp`, but a string is possible too, and the first
 * version of this guard broke precisely because it assumed `.message` existed.
 */
function describeFailure(error: unknown): string | null {
  if (!error) return null
  if (typeof error === 'string') return error
  // dotenvx's error is an object with code/help/messageWithHelp, but nothing in
  // its types promises that, so the shape is read defensively.
  const e = error as { messageWithHelp?: string; message?: string; code?: string }
  return e.messageWithHelp ?? e.message ?? e.code ?? 'unknown decryption failure'
}

/**
 * Remove values dotenvx left as ciphertext.
 *
 * A partially-failed decrypt is worse than a clean failure: code that only
 * checks truthiness ("the key exists") proceeds to call the API with
 * `encrypted:...` as a bearer token and gets a 401 that reads like a bad
 * credential rather than an unreadable config file.
 */
function scrubEncryptedValues(parsed: Record<string, unknown> | null | undefined) {
  for (const [name, value] of Object.entries(parsed ?? {})) {
    if (typeof value === 'string' && value.startsWith('encrypted:')) {
      delete process.env[name]
    }
  }
  delete process.env.OLLAMA_API_KEY
}
