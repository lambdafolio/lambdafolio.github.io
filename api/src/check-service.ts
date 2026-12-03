/**
 * Offline checks for the intake service (api/src/service.mjs).
 *
 * Run: node api/src/check-service.mjs
 *
 * What this can and cannot prove, stated up front because the distinction
 * matters: it exercises the *wiring* — that the service reuses the real parser
 * and rulebook, that a non-queueable verdict creates no issue, that a confirmed
 * one does, and that the GitHub payload carries the labels the triage workflow
 * expects. It does NOT call the model or GitHub; both are stubbed, and the live
 * behaviour is covered by a manual run against the deployed endpoint.
 */
import assert from 'node:assert/strict'
import { confirm, parse, submitAsUser, BadRequest, __useTestConfigForTests } from './service.js'

let passed = 0
/** Run one assertion, recording pass/fail. The promise is awaited by callers. */
async function ok(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`  ok    ${name}`)
  } catch (err) {
    console.error(`  FAIL  ${name}\n        ${message(err)}`)
    process.exitCode = 1
  }
}

// ---------------------------------------------------------------------------
// Stubs. Installed before the service is asked to do anything, so no test can
// accidentally reach the network.

/** Every issue body the service tried to create. */
let createdIssues: Array<{ title: string; body: string; labels: string[] }> = []
/** What the model stub will return, per test. */
let modelReply: Record<string, unknown> = {}
let modelCalls = 0
let githubStatus = 201
/** Echo comments the service posted: the queue consumer reads these, not the body. */
let postedComments: string[] = []

/** The slice of `Response` the stubs implement. */
interface StubResponse {
  ok?: boolean
  status?: number
  json: () => Promise<unknown>
  text?: () => Promise<string>
}

/** The stub's own signature — deliberately narrower than `fetch`. */
type StubFetch = (url: string, init?: { body?: unknown }) => Promise<StubResponse>

const realFetch = globalThis.fetch

const stubFetch: StubFetch = async (url, init) => {
  const target = String(url)

  if (target.includes('ollama.com')) {
    modelCalls++
    return {
      ok: true,
      json: async () => ({ message: { content: JSON.stringify(modelReply) } })
    }
  }

  if (target.includes('api.github.com') && target.endsWith('/issues')) {
    createdIssues.push(JSON.parse(String(init?.body ?? '{}')))
    return {
      ok: githubStatus < 300,
      status: githubStatus,
      json: async () => ({ number: 99, html_url: 'https://github.com/lambdafolio/lambdafolio.github.io/issues/99' }),
      text: async () => 'rejected'
    }
  }

  // The echo comment. Separate from the issue POST above because the queue
  // consumer requires a comment, and only a stub that distinguishes the two
  // endpoints can prove the service posts one.
  if (target.includes('api.github.com') && /\/issues\/\d+\/comments$/.test(target)) {
    postedComments.push(String(JSON.parse(String(init?.body ?? '{}')).body ?? ''))
    return {
      ok: true,
      status: 201,
      json: async () => ({ id: 1 })
    }
  }

  if (target.includes('challenges.cloudflare.com')) {
    return { json: async () => ({ success: true }) }
  }

  // The OAuth token exchange. Stubbed so `submitAsUser` can be exercised without
  // a real code; the token itself is never asserted on, only that the issue is
  // created with one.
  if (target.includes('github.com/login/oauth/access_token')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'gho_stub_user_token' })
    }
  }

  throw new Error(`unexpected fetch: ${target}`)
}

// One cast here, at the seam. The alternative — asserting every `return` — is
// noise, and it would hide a real signature change.
globalThis.fetch = stubFetch as unknown as typeof fetch

// The service requires its config to have loaded; provide the minimum it reads.
process.env.GITHUB_REPO = 'lambdafolio/lambdafolio.github.io'
process.env.GITHUB_TOKEN = 'test-token'

// OAuth client credentials for the `submitAsUser` tests. Placeholders: the token
// exchange is stubbed, and these tests assert on the issue the service builds,
// never on a real token. They must be set *after* any ambient clearing above, or
// `oauthConfigured()` reports false and the path throws before reaching the
// behaviour under test.
process.env.GITHUB_APP_CLIENT_ID = 'test-client-id'
process.env.GITHUB_APP_CLIENT_SECRET = 'test-client-secret'

/**
 * Force the PAT fallback.
 *
 * The suite runs with configuration marked loaded (see the seam below), so
 * `ensureSecrets()` never decrypts anything and `GITHUB_APP_*` are whatever the
 * ambient environment happens to hold. Clearing them makes the credential path
 * deterministic: these tests assert on the GitHub *requests* the service makes,
 * not on which credential signed them.
 */
function usePatFallback() {
  delete process.env.GITHUB_APP_ID
  delete process.env.GITHUB_APP_PRIVATE_KEY
  delete process.env.GITHUB_APP_INSTALLATION_OWNER
  process.env.GITHUB_TOKEN = 'test-token'
}

// Declare configuration loaded before anything calls the service. Without this,
// every call starts by decrypting the committed `.env.production` — which throws
// in secret-free CI, so the whole suite failed there while passing on a machine
// that had `.env.keys`.
__useTestConfigForTests()
usePatFallback()

function reset() {
  createdIssues = []
  postedComments = []
  modelCalls = 0
  githubStatus = 201
}

const CORRECTION = {
  kind: 'correction',
  entry: 'languages/datalog',
  field: 'paradigms',
  proposed: ['logic', 'declarative'],
  name: 'Datalog',
  aliases: null,
  sources: null,
  rationale: 'Sets paradigms to logic and declarative.'
}

const DUPLICATE = {
  kind: 'new-entry',
  entry: null,
  field: null,
  proposed: null,
  name: 'Datalog',
  aliases: null,
  sources: null,
  rationale: 'Names Datalog, which already exists.'
}

console.log('parse: creates nothing')

await ok('a bare name returns an echo and leaves the tracker untouched', async () => {
  reset()
  modelReply = DUPLICATE
  const result = await parse({ text: 'Datalog' })
  assert.equal(result.echo.verdict, 'duplicate')
  assert.equal(result.echo.ready, false, 'a duplicate must not read as ready')
  assert.equal(createdIssues.length, 0)
})

await ok('a clean correction reports ready', async () => {
  reset()
  modelReply = CORRECTION
  const result = await parse({ text: 'datalog paradigms are logic and declarative' })
  assert.equal(result.echo.verdict, 'queued')
  assert.equal(result.echo.ready, true)
  assert.equal(createdIssues.length, 0)
})

await ok('the proposal is echoed back for display', async () => {
  reset()
  modelReply = CORRECTION
  const { proposal } = await parse({ text: 'datalog paradigms' })
  assert.equal(proposal.entry, 'languages/datalog')
  assert.equal(proposal.field, 'paradigms')
})

await ok('empty text is rejected before the model is called', async () => {
  reset()
  await assert.rejects(() => parse({ text: '   ' }), BadRequest)
  assert.equal(modelCalls, 0, 'no model call for an empty submission')
})

await ok('over-long text is rejected before the model is called', async () => {
  reset()
  await assert.rejects(() => parse({ text: 'x'.repeat(2001) }), BadRequest)
  assert.equal(modelCalls, 0)
})

await ok('confirm enforces the same length limit as parse', async () => {
  // The confirm route is anonymous too, so the ceiling has to live on both:
  // otherwise a caller skips `/api/parse` and posts an unbounded prompt straight
  // to the model.
  reset()
  await assert.rejects(() => confirm({ text: 'x'.repeat(2001) }), BadRequest)
  assert.equal(modelCalls, 0, 'the model is never called for an over-long submission')
  assert.equal(createdIssues.length, 0, 'and no issue is created')
})

await ok('confirm accepts text at exactly the limit', async () => {
  reset()
  modelReply = DUPLICATE
  // A duplicate verdict is the cheap way to exercise the length gate without
  // asserting on issue creation; 2000 must not be rejected.
  const result = await confirm({ text: 'x'.repeat(2000) })
  assert.equal(result.created, false)
})

console.log('confirm: only a queueable verdict writes')

await ok('a duplicate creates no issue and says why', async () => {
  reset()
  modelReply = DUPLICATE
  const result = await confirm({ text: 'Datalog' })
  assert.equal(result.created, false)
  assert.equal(createdIssues.length, 0, 'a duplicate must never reach GitHub')
  if (result.created) throw new Error('expected the duplicate to be refused')
  assert.ok(result.message.length > 0, 'the visitor gets an explanation')
})

await ok('a clean correction creates exactly one issue', async () => {
  reset()
  modelReply = CORRECTION
  const result = await confirm({ text: 'datalog paradigms are logic and declarative' })
  assert.equal(result.created, true)
  assert.equal(createdIssues.length, 1)
  if (!result.created) throw new Error('expected the issue to be created')
  assert.equal(result.issue.number, 99)
})

await ok('the created issue is labelled queued, and NOT suggestion', async () => {
  // This is the load-bearing detail: `suggestion` is the trigger for the
  // reply-to-confirm workflow. If it appeared here, triage would try to confirm
  // an issue the visitor already confirmed inline.
  reset()
  modelReply = CORRECTION
  await confirm({ text: 'datalog paradigms' })
  const issue = createdIssues[0]
  if (!issue) throw new Error('expected one created issue')
  assert.deepEqual(issue.labels, ['queued'])
  assert.ok(!issue.labels.includes('suggestion'))
})

await ok('a needs-curator verdict is queued for a human, not dropped', async () => {
  reset()
  // A name that does not exist yet, with a non-ASCII spelling, needs a curator.
  modelReply = { ...DUPLICATE, name: 'Ωmega', rationale: 'New language.' }
  const result = await confirm({ text: 'Ωmega' })
  assert.equal(result.created, true)
  const curatorIssue = createdIssues[0]
  if (!curatorIssue) throw new Error('expected one created issue')
  assert.ok(curatorIssue.labels.includes('needs-curator'))
})

await ok('the issue body quotes the submission verbatim', async () => {
  reset()
  modelReply = CORRECTION
  const text = 'datalog paradigms are logic and declarative'
  await confirm({ text })
  const quoted = createdIssues[0]
  if (!quoted) throw new Error('expected one created issue')
  assert.ok(quoted.body.includes(text), 'the original text must survive')
})

await ok('a GitHub rejection surfaces as an error, not a fake success', async () => {
  reset()
  modelReply = CORRECTION
  githubStatus = 422
  await assert.rejects(() => confirm({ text: 'datalog paradigms' }), BadRequest)
})

await ok('a created issue publishes an echo comment for the queue consumer', async () => {
  // The intake skill reads the echo *comment* and forbids reading the live body,
  // because the body is editable by its author. Triage skips these issues (they
  // arrive already `queued`, without the `suggestion` label), so if the service
  // does not post the comment the consumer has nothing to read.
  reset()
  modelReply = CORRECTION
  await confirm({ text: 'datalog paradigms are logic and declarative' })
  assert.equal(postedComments.length, 1, 'exactly one echo comment per created issue')
  assert.ok(postedComments[0]?.trim().length, 'the echo comment must not be empty')
})

await ok('no issue means no echo comment', async () => {
  reset()
  modelReply = DUPLICATE
  await confirm({ text: 'Datalog' })
  assert.equal(createdIssues.length, 0)
  assert.equal(postedComments.length, 0, 'a duplicate writes nothing to the tracker')
})

await ok('confirm re-parses instead of trusting a client proposal', async () => {
  // A malicious client claims a different entry; the service must ignore it.
  reset()
  modelReply = CORRECTION
  await confirm({ text: 'datalog paradigms', proposal: { entry: 'languages/linux', field: 'memory' } })
  const rederived = createdIssues[0]
  if (!rederived) throw new Error('expected one created issue')
  assert.ok(rederived.body.includes('datalog'), 'the service re-derives from text')
})

console.log('oauth submit (user-authored)')

await ok('a confirmed submission arrives queued, not confirm-needed', async () => {
  // The site form confirms before the issue exists. Without `confirmed` the issue
  // would be labelled `confirm-needed` and carry an echo telling its own author
  // to reply "yes" — asking them to confirm what they just confirmed.
  reset()
  modelReply = CORRECTION
  const result = await submitAsUser({ text: 'datalog paradigms are logic', code: 'code' })
  assert.equal(result.created, true)
  assert.ok(createdIssues[0]?.labels.includes('queued'))
  assert.ok(!createdIssues[0]?.labels.includes('confirm-needed'))
  assert.ok(!/Reply \*\*yes\*\*/.test(createdIssues[0]?.body ?? ''), 'no request for a second confirmation')
})

await ok('the reading appears once — in the body, not also as a comment', async () => {
  // Posting the echo as a comment as well showed the same paragraph twice, which
  // is what made the thread look like it was asking for approval repeatedly.
  reset()
  modelReply = CORRECTION
  await submitAsUser({ text: 'datalog paradigms are logic', code: 'code' })
  assert.equal(createdIssues.length, 1)
  assert.equal(postedComments.length, 0, 'the body is the record; no duplicate comment')

  const body = createdIssues[0]?.body ?? ''
  // Matched without the markdown emphasis, which sits between the words.
  const occurrences = (body.match(/I read this as a/g) ?? []).length
  assert.equal(occurrences, 1, 'the reading must appear exactly once')
})

await ok('a refused submission creates no issue on the OAuth path', async () => {
  reset()
  modelReply = DUPLICATE
  await assert.rejects(() => submitAsUser({ text: 'Datalog', code: 'code' }), BadRequest)
  assert.equal(createdIssues.length, 0, 'a duplicate never reaches the tracker')
})

console.log('protection: honeypot')

await ok('a filled honeypot is recognised as a bot', async () => {
  const { looksLikeBot } = await import('./service.js')
  assert.equal(looksLikeBot({ website: 'http://spam.example' }), true)
  assert.equal(looksLikeBot({ websiteConfirm: 'x' }), true)
})

await ok('an untouched honeypot is not a bot', async () => {
  const { looksLikeBot } = await import('./service.js')
  assert.equal(looksLikeBot({ website: '' }), false)
  assert.equal(looksLikeBot({ website: '   ' }), false, 'whitespace is not a fill')
  assert.equal(looksLikeBot({}), false, 'absent field is not a fill')
})

globalThis.fetch = realFetch

console.log(`\n${passed} assertion(s) passed`)

/** Narrow an unknown `catch` binding to a printable message. */
function message(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
