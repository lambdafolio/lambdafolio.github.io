/**
 * Verify `api/src/env.ts` distinguishes a real decrypt from a failure.
 *
 * Run: npm run check:api (after `npm run build:api`)
 *
 * Why this file exists: on a missing private key, dotenvx still returns
 * `parsed`, still writes values into `process.env`, and reports the problem only
 * via `error` — an OBJECT, so `error.message` is undefined. It leaves
 * `OLLAMA_API_KEY` set to `encrypted:BGmE...`. An app that only checks
 * truthiness therefore boots "successfully" and then fails with a 401 that
 * reads like a bad token instead of an unreadable config.
 *
 * The probe runs in a child process with the private key absent *and* with any
 * sibling `.env.keys` made unreachable, because dotenvx discovers that file
 * automatically. Without that isolation this test would pass on a developer
 * machine (where `.env.keys` exists) and prove nothing about Azure (where it
 * must not).
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { copyFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * Stage a throwaway copy of the module with no `.env.keys` nearby, so dotenvx
 * cannot find a key by walking up the tree.
 */
// Paths resolved from the compiled location. This file lands at
// api/dist/api/src/check-env.js, so `here` is `api/dist/api/src`:
//   ..        -> api/dist/api
//   ../..     -> api/dist        (the package root)
//   ../../../ -> api
//   ../../../../ -> repository root
const packageRoot = join(here, '..', '..')
const apiRoot = join(packageRoot, '..')
const repoRoot = join(apiRoot, '..')

const sandbox = join('/tmp', `lambdafolio-env-test-${process.pid}`)
rmSync(sandbox, { recursive: true, force: true })
mkdirSync(join(sandbox, 'src'), { recursive: true })
copyFileSync(join(here, 'env.js'), join(sandbox, 'src', 'env.js'))
// The probe is plain JavaScript and is not compiled, so it is read from the
// source tree rather than from beside this compiled file.
copyFileSync(join(apiRoot, 'src', 'env-probe.mjs'), join(sandbox, 'src', 'env-probe.mjs'))
// A copy of the ciphertext with no private key beside it — the Azure case.
copyFileSync(join(repoRoot, '.env.production'), join(sandbox, '.env.production'))
// Dependencies only; the point is to isolate `.env.keys`, not to test npm.
//
// Linked from the API package, not the repository root: `api/` is an independent
// package with its own lockfile, and the deploy workflow installs only
// `api/node_modules`. Linking the root made this symlink dangle there, so the
// probe could not import `@dotenvx/dotenvx` and the suite died before asserting
// anything. The API package's own directory is the one that is guaranteed to
// exist wherever these tests run.
symlinkSync(join(apiRoot, 'node_modules'), join(sandbox, 'node_modules'), 'dir')

let passed = 0
function ok(name: string, fn: () => void): void {
  try { fn(); passed++; console.log(`  ok    ${name}`) }
  catch (err) { console.error(`  FAIL  ${name}\n        ${message(err)}`); process.exitCode = 1 }
}

function run(): { ok: boolean; error: string | null; ollamaPresent: boolean } {
  const out = execFileSync(process.execPath, [join(sandbox, 'src', 'env-probe.mjs')], {
    cwd: sandbox,
    env: {
      PATH: process.env.PATH,
      // No DOTENV_PRIVATE_KEY_PRODUCTION, and a HOME that has no .env.keys.
      HOME: sandbox
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const line = out.trim().split('\n').filter(l => l.startsWith('{')).pop()
  if (!line) throw new Error('the probe produced no JSON line')
  return JSON.parse(line) as { ok: boolean; error: string | null; ollamaPresent: boolean }
}

console.log('env: a failed decrypt is never reported as success')

const result = run()

ok('a missing private key is reported as failure', () => {
  if (result.ok !== false) {
    throw new Error(`expected ok=false, got ok=${result.ok} — the ciphertext-as-key bug`)
  }
})

ok('the failure carries a usable reason', () => {
  if (!result.error || result.error === 'unknown decryption failure') {
    throw new Error(`unhelpful error: ${result.error}`)
  }
})

ok('a failed decrypt leaves no ciphertext in the environment', () => {
  if (result.ollamaPresent) {
    throw new Error('OLLAMA_API_KEY is still set (as ciphertext) after a failed decrypt')
  }
})

rmSync(sandbox, { recursive: true, force: true })

console.log(`\n${passed} assertion(s) passed`)

/** Narrow an unknown `catch` binding to a printable message. */
function message(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
