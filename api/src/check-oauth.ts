/**
 * Assertions for the OAuth state sealer (api/src/oauth.ts).
 *
 * The sealer is the only place a submission is carried between two HTTP requests,
 * so its three properties are load-bearing and all three are tested here:
 *
 *   1. A sealed state round-trips exactly what was sealed.
 *   2. A tampered state is rejected — not repaired, not partially read.
 *   3. A state older than the TTL is rejected, even with a valid signature.
 *
 * Property 3 needs the clock, so it uses a state sealed with an `iat` in the past
 * rather than waiting fifteen minutes. `sealState` always stamps `Date.now()`, so
 * the past-dated case is produced by sealing and then rewinding — which is what
 * `openState` sees for a genuinely stale link.
 *
 * Run: node api/src/check-oauth.ts (via `npm test`, against the built output)
 */
import assert from 'node:assert/strict'
import { sealState, openState, oauthConfigured, authorizeUrl } from './oauth.js'

let pass = 0
async function ok(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    pass++
    console.log(`  ok    ${name}`)
  } catch (err) {
    console.error(`  FAIL  ${name}`)
    console.error(`        ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}

/** The sealer derives its key from the client secret, so tests need one. */
process.env.GITHUB_APP_CLIENT_ID = 'Iv23testclientid'
process.env.GITHUB_APP_CLIENT_SECRET = 'test-secret-not-a-real-one'

console.log('oauth: configuration')

await ok('reports configured when both halves are present', () => {
  assert.equal(oauthConfigured(), true)
})

await ok('refuses to build a state without a secret', () => {
  const saved = process.env.GITHUB_APP_CLIENT_SECRET
  delete process.env.GITHUB_APP_CLIENT_SECRET
  try {
    assert.throws(() => sealState({ text: 'x', returnTo: '/suggest' }))
  } finally {
    process.env.GITHUB_APP_CLIENT_SECRET = saved
  }
})

console.log('oauth: sealing')

await ok('round-trips the submission', () => {
  const sealed = sealState({ text: 'koka is a stub', returnTo: '/suggest?entry=languages/koka' })
  const opened = openState(sealed)
  assert.equal(opened?.text, 'koka is a stub')
  assert.equal(opened?.returnTo, '/suggest?entry=languages/koka')
})

await ok('produces three url-safe parts and no padding', () => {
  const sealed = sealState({ text: 'x', returnTo: '/suggest' })
  const parts = sealed.split('.')
  assert.equal(parts.length, 3)
  for (const part of parts) {
    assert.match(part, /^[A-Za-z0-9_-]+$/, 'each part must be base64url without padding')
  }
})

await ok('does not leak the plaintext into the state', () => {
  // The state travels through GitHub's authorize URL, so a readable submission
  // would defeat the point of sealing it.
  const sealed = sealState({ text: 'supercalifragilistic', returnTo: '/suggest' })
  const decoded = Buffer.from(sealed, 'base64url').toString('utf8')
  assert.ok(!sealed.includes('supercalifragilistic'))
  assert.ok(!decoded.includes('supercalifragilistic'))
})

await ok('each seal is unique even for identical input', () => {
  // A deterministic state would let two submissions collide, and the second
  // callback would then act on the first one's text.
  const a = sealState({ text: 'same', returnTo: '/suggest' })
  const b = sealState({ text: 'same', returnTo: '/suggest' })
  assert.notEqual(a, b)
})

console.log('oauth: tampering')

await ok('rejects a truncated state', () => {
  const sealed = sealState({ text: 'x', returnTo: '/suggest' })
  assert.equal(openState(sealed.split('.').slice(0, 2).join('.')), null)
})

await ok('rejects an empty state', () => {
  assert.equal(openState(''), null)
})

await ok('rejects a flipped ciphertext byte', () => {
  const sealed = sealState({ text: 'koka is a stub', returnTo: '/suggest' })
  const [iv, tag, body] = sealed.split('.') as [string, string, string]
  const bytes = Buffer.from(body, 'base64url')
  bytes[0] = (bytes[0] ?? 0) ^ 0xff
  assert.equal(openState(`${iv}.${tag}.${bytes.toString('base64url')}`), null)
})

await ok('rejects a flipped tag byte', () => {
  const sealed = sealState({ text: 'koka is a stub', returnTo: '/suggest' })
  const [iv, tag, body] = sealed.split('.') as [string, string, string]
  const bytes = Buffer.from(tag, 'base64url')
  bytes[0] = (bytes[0] ?? 0) ^ 0xff
  assert.equal(openState(`${iv}.${bytes.toString('base64url')}.${body}`), null)
})

await ok('rejects a state sealed under a different secret', () => {
  // Rotating the secret must invalidate outstanding handoffs, which is the same
  // property as this one.
  const sealed = sealState({ text: 'x', returnTo: '/suggest' })
  process.env.GITHUB_APP_CLIENT_SECRET = 'a-different-secret'
  try {
    assert.equal(openState(sealed), null)
  } finally {
    process.env.GITHUB_APP_CLIENT_SECRET = 'test-secret-not-a-real-one'
  }
})

console.log('oauth: expiry')

await ok('rejects a state past its TTL even though the tag verifies', async () => {
  // Freeze time at sealing, then jump past the 15-minute window. The signature is
  // still valid — only `iat` is old — so this proves the TTL is enforced
  // independently of the MAC rather than by accident.
  const realNow = Date.now
  const sealedAt = realNow() - 16 * 60 * 1000
  Date.now = () => sealedAt
  let sealed: string
  try {
    sealed = sealState({ text: 'x', returnTo: '/suggest' })
  } finally {
    Date.now = realNow
  }
  assert.equal(openState(sealed), null)
})

await ok('accepts a state inside the window', () => {
  const realNow = Date.now
  const sealedAt = realNow() - 60 * 1000
  Date.now = () => sealedAt
  let sealed: string
  try {
    sealed = sealState({ text: 'x', returnTo: '/suggest' })
  } finally {
    Date.now = realNow
  }
  assert.notEqual(openState(sealed), null)
})

console.log('oauth: authorize url')

await ok('points at GitHub and carries the client id', () => {
  const url = authorizeUrl({ text: 'koka is a stub', returnTo: '/suggest' })
  assert.ok(url.startsWith('https://github.com/login/oauth/authorize?'))
  const params = new URL(url).searchParams
  assert.equal(params.get('client_id'), 'Iv23testclientid')
  assert.ok(params.get('state'), 'the sealed submission travels as state')
})

await ok('requests no scope beyond the default', () => {
  // Opening an issue on a public repo needs no scope. Asking for `repo` would
  // demand far more consent than the task needs.
  const url = authorizeUrl({ text: 'x', returnTo: '/suggest' })
  assert.equal(new URL(url).searchParams.get('scope'), null)
})

console.log(`\n${pass} assertion(s) passed`)
