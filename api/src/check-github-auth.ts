/**
 * Offline checks for GitHub App authentication (api/src/github-auth.ts).
 *
 * Run: node api/src/check-github-auth.js
 *
 * The one thing this must prove is that the App JWT is *verifiable*, because a
 * signature that is merely well-formed passes every stubbed check in
 * `check-service.ts` — the stub answers 201 regardless — and then fails in
 * production against GitHub, before any issue can be created.
 *
 * That is not hypothetical: the builder encoded `sign(...).toString('base64')`,
 * so the signature was base64 of base64. The result was 459 characters instead
 * of 342 and no verifier accepted it. This check fails if that ever returns.
 */
import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { __appJwtForTests } from './github-auth.js'

let passed = 0
function ok(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  ok    ${name}`)
  } catch (err) {
    console.error(`  FAIL  ${name}\n        ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
})

function decodeSegment(seg: string): unknown {
  return JSON.parse(Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
}

function verifyJwt(jwt: string): boolean {
  const parts = jwt.split('.')
  assert.equal(parts.length, 3, 'a JWT has three segments')
  const [header, payload, signature] = parts as [string, string, string]

  const sig = Buffer.from(signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  const v = createVerify('RSA-SHA256')
  v.update(`${header}.${payload}`)
  return v.verify(publicKey, sig)
}

const jwt = __appJwtForTests('5857462', privateKey)

console.log('structure')
ok('has three dot-separated segments', () => {
  assert.equal(jwt.split('.').length, 3)
})

ok('header declares RS256', () => {
  const header = decodeSegment(jwt.split('.')[0]!) as { alg?: string; typ?: string }
  assert.equal(header.alg, 'RS256')
  assert.equal(header.typ, 'JWT')
})

ok('payload carries the App id as a string', () => {
  const payload = decodeSegment(jwt.split('.')[1]!) as { iss?: string }
  assert.equal(payload.iss, '5857462', 'GitHub expects `iss` to be the numeric App id')
})

console.log('signature encoding')
ok('signature is 342 chars for a 2048-bit key, not 459', () => {
  const sig = jwt.split('.')[2]!
  assert.equal(sig.length, 342, `got ${sig.length} — 459 means the signature was base64-encoded twice`)
})

ok('signature uses only base64url characters', () => {
  const sig = jwt.split('.')[2]!
  assert.match(sig, /^[A-Za-z0-9_-]+$/, 'JWT segments must be URL-safe and unpadded')
})

ok('the signature verifies against the public key', () => {
  assert.equal(verifyJwt(jwt), true, 'an unverifiable JWT fails GitHub auth before any issue is created')
})

console.log('timing')
ok('iat is backdated so clock drift cannot put it in the future', () => {
  const payload = decodeSegment(jwt.split('.')[1]!) as { iat?: number }
  const now = Math.floor(Date.now() / 1000)
  assert.ok(payload.iat !== undefined && payload.iat <= now, '`iat` in the future is rejected by GitHub')
})

ok('exp is within GitHub\'s 10-minute ceiling', () => {
  const payload = decodeSegment(jwt.split('.')[1]!) as { exp?: number; iat?: number }
  assert.ok(payload.exp !== undefined && payload.iat !== undefined)
  assert.ok(payload.exp - payload.iat <= 600, 'GitHub caps the App JWT lifetime at 10 minutes')
})

console.log(`\n${passed} assertion(s) passed`)
