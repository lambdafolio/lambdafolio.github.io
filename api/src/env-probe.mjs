/**
 * Child process for check-env.ts: loads the env and prints a single JSON line.
 *
 * Kept in its own file so the parent can control the environment completely
 * (no inherited private key) and observe the module's first-run behaviour.
 *
 * Stays `.mjs` rather than `.ts`: it is a harness, never shipped, and being plain
 * JavaScript means it can be copied verbatim into the sandbox the test builds.
 * It imports the compiled `env.js` beside it.
 */
import { loadEnv } from './env.js'

const result = loadEnv()
process.stdout.write(`${JSON.stringify({
  ok: result.ok,
  error: result.error ?? null,
  ollamaPresent: Boolean(process.env.OLLAMA_API_KEY)
})}\n`)
