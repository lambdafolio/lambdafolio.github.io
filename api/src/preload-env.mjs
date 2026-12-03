/**
 * Preload the dotenvx private key from the repository's `.env.keys`.
 *
 * Why a separate module: ESM hoists every `import` above the importing file's
 * own top-level code, so statements in `check-service.ts` run *after* the
 * service module has already been evaluated — too late to matter, because the
 * service decrypts on first call. Loading this module first (via `--import`)
 * puts the key in `process.env` before anything else executes.
 *
 * The staged `dist/.env.production` deliberately has no `.env.keys` beside it
 * (that file is never committed and never ships), so this mirrors Azure, where
 * the key arrives as an app setting.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (!process.env.DOTENV_PRIVATE_KEY_PRODUCTION) {
  // This file is plain JavaScript and is NOT compiled, so it always runs from
  // api/src; the repository root is two levels up. (The compiled test file
  // beside it lives in dist/api/src and needs three, which is why the search
  // walks upward rather than assuming one depth.)
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, '..', '..', '.env.keys'),   // api/src  -> repo root
    join(here, '..', '..', '..', '.env.keys') // dist/api/src -> repo root
  ]
  const keysPath = candidates.find(p => existsSync(p))
  try {
    if (!keysPath) throw new Error('not found')
    const keys = readFileSync(keysPath, 'utf8')
    const match = keys.match(/^DOTENV_PRIVATE_KEY_PRODUCTION=(.*)$/m)
    if (match?.[1]) {
      process.env.DOTENV_PRIVATE_KEY_PRODUCTION = match[1].replace(/^"|"$/g, '').trim()
    }
  } catch {
    console.warn('[preload-env] no .env.keys found; the decrypt will fail')
  }
}
