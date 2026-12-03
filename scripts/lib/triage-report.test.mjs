/**
 * Assertions for scripts/triage-report.mjs and scripts/confirm-submission.mjs.
 *
 * The other test file pins the *checks* (is this vocabulary value legal, is this
 * entry a duplicate). This one pins the *contract*: what state a given proposal
 * produces, what labels travel with it, and what a reply means. That is the seam
 * between the workflow and the scripts, and it is where two of the review's
 * blocking findings lived — a clean parse was being labelled `queued`, and
 * `confirm-needed` was searched for by the expiry job but never applied.
 *
 * Run with `npm run test:triage`.
 */
import assert from 'node:assert/strict'
import { buildReport } from '../triage-report.mjs'
import { classifyReply, composeReparseText } from '../confirm-submission.mjs'
import { loadCorpus } from './triage-checks.mjs'

let pass = 0
function it(name, fn) {
  try {
    fn()
    pass++
    console.log(`  ok    ${name}`)
  } catch (err) {
    console.error(`  FAIL  ${name}`)
    console.error(`        ${err.message}`)
    process.exitCode = 1
  }
}

const corpus = loadCorpus()

/** A real entry with a known scalar, and one with a known list. */
const SCALAR_ENTRY = 'languages/typescript'
const SCALAR_VALUE = 'static'
const LIST_ENTRY = 'languages/agentscript'
const LIST_VALUE = ['agent-based']

const PRIMARY = 'https://www.typescriptlang.org/docs/'

console.log('report contract: state')

it('a clean correction parks at confirm-needed, never queued', () => {
  const r = buildReport({
    kind: 'correction', entry: SCALAR_ENTRY, field: 'typing',
    proposed: 'gradual', sources: [PRIMARY]
  })
  // The single most important assertion in this file: `queued` means a human
  // agreed with the echo, and no human has yet.
  assert.equal(r.verdict, 'queued')
  assert.equal(r.state, 'confirm-needed')
  assert.deepEqual(r.labels, ['confirm-needed', 'has-primary-source'])
})

it('a lead-only request still parks at confirm-needed with the cost label', () => {
  const r = buildReport({
    kind: 'correction', entry: SCALAR_ENTRY, field: 'typing',
    proposed: 'gradual', sources: ['https://en.wikipedia.org/wiki/TypeScript']
  })
  assert.equal(r.state, 'confirm-needed')
  assert.deepEqual(r.labels, ['confirm-needed', 'leads-only'])
})

it('a duplicate never reaches confirm-needed', () => {
  const r = buildReport({ kind: 'new-entry', name: 'C++', sources: ['https://isocpp.org'] })
  assert.equal(r.state, 'duplicate')
  assert.deepEqual(r.labels, ['duplicate'])
})

// The four open suggestion issues (#58/#60/#61) were all "this row is thin".
// That request has no field and no value, so it could not be a correction, and
// naming an existing language made it a duplicate — the intake replied "use the
// correction form", which would have failed the same way. `enrich` is the intent
// those issues actually needed.
it('an expansion of a thin row is queueable, not a duplicate', () => {
  const r = buildReport({
    kind: 'enrich', entry: 'languages/koka',
    sources: ['https://github.com/koka-lang/koka']
  })
  assert.equal(r.verdict, 'queued')
  assert.equal(r.state, 'confirm-needed')
  assert.ok(r.labels.includes('enrich'), 'the queue consumer needs the route label')
  assert.ok(r.labels.includes('has-primary-source'))
  assert.ok(!r.labels.includes('duplicate'))
})

it('a pre-confirmed submission is queued, and does not ask to be confirmed again', () => {
  // The site form confirms *before* the issue exists, so its echo must not open
  // with "Is that right?" or close by asking for a "yes" — that asked the author
  // to confirm what they had just confirmed, once in the body and once in a
  // duplicate comment.
  const r = buildReport({
    kind: 'enrich', entry: 'languages/vyper',
    sources: ['https://vyperlang.org/']
  }, { confirmed: true })

  assert.equal(r.state, 'queued')
  assert.doesNotMatch(r.comment, /Is that right\?/)
  assert.doesNotMatch(r.comment, /Reply \*\*yes\*\*/)
  assert.match(r.comment, /Queued/)
})

it('a pre-confirmed submission that would be refused is still refused', () => {
  // Confirming a duplicate does not make it queueable; `confirmed` only changes
  // how a *well-formed* request is labelled.
  const r = buildReport({ kind: 'new-entry', name: 'C++', sources: ['https://isocpp.org'] }, { confirmed: true })
  assert.equal(r.state, 'duplicate')
})

it('the reading is not repeated as both a quote and a check', () => {
  // `checkEnrich` used to emit the rationale as a `note` finding, so the echo
  // showed the same sentence as a block quote and again in **Checks**.
  const r = buildReport({
    kind: 'enrich', entry: 'languages/koka',
    sources: ['https://github.com/koka-lang/koka'],
    rationale: 'The submission asks to expand Koka.'
  })
  const occurrences = (r.comment.match(/The submission asks to expand Koka\./g) ?? []).length
  assert.equal(occurrences, 0, 'the rationale belongs in the quote only, or nowhere')
})

it('an expansion echo names the row it would grow', () => {
  const r = buildReport({
    kind: 'enrich', entry: 'languages/koka',
    sources: ['https://github.com/koka-lang/koka']
  })
  assert.match(r.comment, /\*\*expand\*\*/)
  assert.match(r.comment, /\/languages\/koka/)
  assert.match(r.comment, /is currently a stub/)
})

it('an expansion with no source still queues, with the gap reported', () => {
  const r = buildReport({ kind: 'enrich', entry: 'languages/koka' })
  assert.equal(r.state, 'confirm-needed')
  assert.ok(r.findings.some(f => f.code === 'no-source'))
})

it('an expansion of an unknown row is needs-info', () => {
  const r = buildReport({ kind: 'enrich', entry: 'languages/zzqx-absent' })
  assert.equal(r.state, 'needs-info')
  assert.match(r.comment, /nothing to expand/i)
})

// The pencils on the paradigm/feature/family/generation pages used to arrive as
// `needs-info` because `resolveEntry` refused anything but `languages/…`.
it('a correction to a non-language row resolves', () => {
  const r = buildReport({
    kind: 'correction', entry: 'paradigms/object-oriented', field: 'year',
    proposed: 1967, sources: [PRIMARY]
  })
  assert.equal(r.state, 'confirm-needed')
  assert.match(r.comment, /\/paradigms\/object-oriented/)
})

it('an expansion with no source reports it once, not twice', () => {
  // `checkEnrich` used to push its own `no-source` and then `checkSources` pushed
  // another, so one echo listed the same problem twice.
  const r = buildReport({ kind: 'enrich', entry: 'languages/koka' })
  const noSource = r.findings.filter(f => f.code === 'no-source')
  assert.equal(noSource.length, 1)
})

it('an unresolved expansion still reads as an expansion', () => {
  // Falling through to the new-entry sentence put "I read this as a request for
  // a new entry" directly above "No entry matches …", which contradicts itself.
  const r = buildReport({ kind: 'enrich', entry: 'languages/zzqx-absent' })
  assert.match(r.comment, /\*\*expand an existing entry\*\*/)
  assert.doesNotMatch(r.comment, /request for a \*\*new entry\*\*/)
})

it('an expansion of a non-language row resolves', () => {
  const r = buildReport({
    kind: 'enrich', entry: 'features/closures',
    sources: ['https://wiki.c2.com/?ClosuresAndObjectsAreEquivalent']
  })
  assert.equal(r.state, 'confirm-needed')
  assert.ok(r.labels.includes('enrich'))
})

it('an out-of-vocabulary value needs a curator', () => {
  const r = buildReport({
    kind: 'correction', entry: SCALAR_ENTRY, field: 'typing',
    proposed: 'telepathic', sources: [PRIMARY]
  })
  assert.equal(r.state, 'needs-curator')
  assert.deepEqual(r.labels, ['needs-curator'])
})

it('an unmatched entry is needs-info', () => {
  const r = buildReport({
    kind: 'correction', entry: 'languages/zzqx-absent', field: 'typing',
    proposed: 'static', sources: [PRIMARY]
  })
  assert.equal(r.state, 'needs-info')
})

it('an unclear submission is needs-info and says so', () => {
  const r = buildReport({ kind: 'unclear' })
  assert.equal(r.state, 'needs-info')
  assert.match(r.comment, /could not tell what this is asking for/i)
})

it('every report has a state', () => {
  const proposals = [
    { kind: 'unclear' },
    { kind: 'correction', entry: 'languages/nope', field: 'typing', proposed: 'x' },
    { kind: 'correction', entry: SCALAR_ENTRY, field: 'typing', proposed: 'gradual', sources: [PRIMARY] },
    { kind: 'new-entry', name: 'Zzqx Fresh', sources: ['https://example.org'] },
    { kind: 'new-entry', name: 'C++', sources: ['https://isocpp.org'] }
  ]
  for (const p of proposals) {
    const r = buildReport(p)
    assert.ok(typeof r.state === 'string' && r.state.length > 0, `missing state for ${JSON.stringify(p.kind)}`)
  }
})

console.log('report contract: baseline')

it('a correction records what the entry currently says', () => {
  const r = buildReport({
    kind: 'correction', entry: SCALAR_ENTRY, field: 'typing',
    proposed: 'gradual', sources: [PRIMARY]
  })
  assert.deepEqual(r.baseline, { field: 'typing', value: SCALAR_VALUE })
})

it('an absent field records null, so a first write is not mistaken for a no-op', () => {
  const r = buildReport({
    kind: 'correction', entry: 'languages/cplusplus', field: 'memory',
    proposed: ['gc'], sources: ['https://en.cppreference.com/w/cpp']
  })
  assert.deepEqual(r.baseline, { field: 'memory', value: null })
})

it('a list baseline round-trips', () => {
  const r = buildReport({
    kind: 'correction', entry: LIST_ENTRY, field: 'paradigms',
    proposed: ['agent-based', 'imperative'], sources: ['https://example.org']
  })
  assert.deepEqual(r.baseline, { field: 'paradigms', value: LIST_VALUE })
})

console.log('report contract: no-op')

it('proposing the value already present is reported as a no-op', () => {
  const r = buildReport({
    kind: 'correction', entry: SCALAR_ENTRY, field: 'typing',
    proposed: SCALAR_VALUE, sources: [PRIMARY]
  })
  assert.ok(r.findings.some(f => f.code === 'no-op'))
})

it('proposing a different value is not a no-op', () => {
  const r = buildReport({
    kind: 'correction', entry: SCALAR_ENTRY, field: 'typing',
    proposed: 'gradual', sources: [PRIMARY]
  })
  assert.ok(!r.findings.some(f => f.code === 'no-op'))
})

console.log('workflow gate contract')

it('the triage job runs for a comment on a queued issue', async () => {
  // This is the bug the gate had: the job required `suggestion` and excluded
  // `queued`, but a function-created issue has neither — so every reply was
  // skipped, including the author check that makes confirmation mean anything.
  //
  // The gate is YAML, so it cannot be executed here; what this asserts is that it
  // admits the *comment* branch at all, which is the property that regressed.
  const fs = await import('node:fs')
  const triage = fs.readFileSync(new URL('../../.github/workflows/triage.yml', import.meta.url), 'utf8')
  const gate = triage.match(/\n    if: \|\n([\s\S]*?)\n    runs-on/)?.[1] ?? ''

  assert.match(gate, /issue_comment/, 'a comment on a queued issue must reach the job')
  assert.match(gate, /'queued'/, 'the comment branch is gated on queued')
  assert.match(gate, /'suggestion'/, 'the issues branch is still gated on suggestion')
})

it('the triage job also runs for a comment on a suggestion issue', async () => {
  // The complementary half, and the one a later edit broke: a plain "yes" on a
  // template-created issue (`suggestion`, not yet `queued`) is how a submission
  // is confirmed. Gating comments on `queued` alone silently killed that path.
  //
  // The comment clause is sliced between two unambiguous markers — the
  // `'issue_comment'` test and the `issues` clause that always follows it — rather
  // than by matching up to the first `)`. That regex stopped at the close of the
  // first `contains(...)` call and so never saw the second label, which made the
  // assertion fail in CI while the gate itself was correct.
  const fs = await import('node:fs')
  const triage = fs.readFileSync(new URL('../../.github/workflows/triage.yml', import.meta.url), 'utf8')
  const gate = triage.match(/\n    if: \|\n([\s\S]*?)\n    runs-on/)?.[1] ?? ''

  const from = gate.indexOf("'issue_comment'")
  const to = gate.indexOf("github.event_name == 'issues'")
  assert.ok(from >= 0 && to > from, 'the gate must have a comment clause followed by an issues clause')
  const commentClause = gate.slice(from, to)

  assert.ok(
    commentClause.includes("'suggestion'"),
    'a comment on a suggestion issue must reach the job'
  )
  assert.ok(
    commentClause.includes("'queued'"),
    'and so must a comment on a queued one'
  )
  assert.match(commentClause, /\|\|/, 'the two are alternatives, not both required')
})

it('the parse step is still restricted to issue events and reparses', async () => {
  // Widening the job gate must not turn a bare "yes" into a second parse: the
  // parse step's own guard is what prevents that, so it has to survive.
  const fs = await import('node:fs')
  const triage = fs.readFileSync(new URL('../../.github/workflows/triage.yml', import.meta.url), 'utf8')
  const parse = triage.match(/- name: Parse submission[\s\S]*?if: \|\n([\s\S]*?)\n        env:/)?.[1] ?? ''

  assert.match(parse, /github\.event_name == 'issues'/)
  assert.match(parse, /steps\.reply\.outputs\.action == 'reparse'/)
})

it('parse-dependent steps require a successful parse, not merely "not skipped"', async () => {
  // A skipped parse writes NOTHING to its `skip` output, so `!= 'true'` is
  // satisfied by an empty string. Both steps then ran with no `proposal.json` on
  // disk and failed. Now that a plain "yes" reaches this job (a confirm, which
  // does not parse), that would have broken every confirmation.
  const fs = await import('node:fs')
  const triage = fs.readFileSync(new URL('../../.github/workflows/triage.yml', import.meta.url), 'utf8')

  for (const step of ['Check proposal', 'Echo back and label']) {
    const guard = triage.match(new RegExp(`- name: ${step}[\\s\\S]*?\\n        if: (.*)`))?.[1] ?? ''
    assert.equal(guard.trim(), "steps.parse.outputs.skip == 'false'", `${step} must require a real parse`)
  }
})

it('confirmation only promotes an issue that is actually awaiting one', async () => {
  // The widened gate admits the author's "yes" on any `suggestion` issue,
  // including ones triage judged non-actionable (`duplicate`, `needs-curator`,
  // `needs-info`). The confirm step must refuse to queue those rather than
  // stripping the state label and pretending they were ready.
  const fs = await import('node:fs')
  const triage = fs.readFileSync(new URL('../../.github/workflows/triage.yml', import.meta.url), 'utf8')
  const confirm = triage.match(/- name: Queue on confirmation[\s\S]*?addLabels/)?.[0] ?? ''

  assert.match(confirm, /names\.includes\('confirm-needed'\)/, 'confirmation must require confirm-needed')
  assert.doesNotMatch(
    confirm,
    /removeLabel\(\{[^}]*name: 'needs-info'/,
    'needs-info must not be silently stripped on the way to queued'
  )
})

console.log('reply classification')

it('accepts plain affirmatives', () => {
  for (const reply of ['yes', 'Yes', 'YES!', 'yep', 'correct', 'right', 'lgtm', 'yes thanks']) {
    assert.equal(classifyReply(reply).action, 'confirm', `"${reply}" should confirm`)
  }
})

it('treats a correction as a reparse even when it opens affirmatively', () => {
  // The trap: "yes but ..." carries a correction and must not confirm.
  for (const reply of ['no', 'no, it is the memory field', 'yes but it is Rust', 'wrong', 'it should be gradual']) {
    assert.equal(classifyReply(reply).action, 'reparse', `"${reply}" should reparse`)
  }
})

it('ignores an empty reply', () => {
  for (const reply of ['', '   ', '\n\n']) {
    assert.equal(classifyReply(reply).action, 'ignore', `"${reply}" should be ignored`)
  }
})

it('ignores a reply that is only quoted echo text', () => {
  // Replying *to* the bot's comment quotes it; that is not a reply.
  assert.equal(classifyReply('> I read this as a correction\n').action, 'ignore')
})

it('a quoted echo plus a bare yes still confirms', () => {
  assert.equal(classifyReply('> I read this as a correction\nyes').action, 'confirm')
})

it('composes the original plus the clarification', () => {
  const text = composeReparseText('c++ has no gc', 'actually it is the typing field')
  assert.match(text, /c\+\+ has no gc/)
  assert.match(text, /typing field/)
  // The original must come first: it may carry a URL the reply does not repeat.
  assert.ok(text.indexOf('c++ has no gc') < text.indexOf('typing field'))
})

console.log('workflow label contract')

it('every state label the expiry job searches for is one triage can apply', async () => {
  // `confirm-needed` was searched for by expire.yml while nothing ever applied it,
  // so half the expiry rule was unreachable. This assertion is what would have
  // caught that: the producer and the consumer must agree on the vocabulary.
  const fs = await import('node:fs')
  const expire = fs.readFileSync(
    new URL('../../.github/workflows/expire.yml', import.meta.url), 'utf8'
  )
  const triage = fs.readFileSync(
    new URL('../../.github/workflows/triage.yml', import.meta.url), 'utf8'
  )
  const labels = fs.readFileSync(
    new URL('../../.github/workflows/labels.yml', import.meta.url), 'utf8'
  )

  const searched = [...expire.matchAll(/'([a-z-]+)'/g)]
    .map(m => m[1])
    .filter(n => /^(confirm-needed|needs-info|queued|needs-curator|expired|stale)$/.test(n))

  for (const label of new Set(searched)) {
    if (label === 'expired' || label === 'stale') continue // produced by expire itself
    assert.ok(
      triage.includes(`'${label}'`),
      `expire.yml searches for "${label}" but triage.yml never applies it`
    )
    assert.ok(
      labels.includes(`'${label}'`),
      `"${label}" is not provisioned by labels.yml, so GitHub would drop it silently`
    )
  }
})

it('every label triage applies is provisioned by labels.yml', async () => {
  const fs = await import('node:fs')
  const triage = fs.readFileSync(new URL('../../.github/workflows/triage.yml', import.meta.url), 'utf8')
  const labels = fs.readFileSync(new URL('../../.github/workflows/labels.yml', import.meta.url), 'utf8')

  // Labels triage applies: the `owned` list plus the verdict labels.
  const owned = triage.match(/const owned = \[([\s\S]*?)\]/)?.[1] ?? ''
  const applied = [...owned.matchAll(/'([a-z-]+)'/g)].map(m => m[1])
  applied.push('queued', 'suggestion', 'confirm-needed')

  for (const label of new Set(applied)) {
    assert.ok(labels.includes(`'${label}'`), `"${label}" would be dropped — add it to labels.yml`)
  }
})

console.log(`\n${pass} assertion(s) passed`)
