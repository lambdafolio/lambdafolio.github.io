/**
 * Assertions for the drafting pipeline (scripts/lib/draft-pipeline.mjs).
 *
 * Two properties matter, and both are safety rules rather than style:
 *
 *   1. **A fact without a verifiable quote is dropped.** This is the mechanical
 *      form of "prefer not to state, never invent". If it regresses, the pipeline
 *      silently starts writing entries from model memory — which is precisely the
 *      failure mode the plan is built to avoid, and it would read as authoritative.
 *
 *   2. **Vocabulary is validated, never coerced.** A near-miss paradigm value
 *      discarded is a missing chip; one coerced is a wrong chip in every derived
 *      view.
 *
 * Everything here is pure — no network, no model. The fetcher and the model are
 * seams, so they are stubbed exactly as `check-service.mjs` stubs its fetch.
 *
 * Run: `npm run test:draft`
 */
import assert from 'node:assert/strict'
import {
  quoteIsInSources, extractFacts, renderTour, renderBody,
  trimToCap, dropUnwitnessedFeatures, parseModelJson
} from './draft-pipeline.mjs'

let pass = 0
async function ok(name, fn) {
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

/** A fetched source, in the shape `fetchText` returns. */
const SOURCE = {
  ok: true,
  url: 'https://example.org/koka',
  finalUrl: 'https://example.org/koka',
  // One sentence per fact the tests below assert, so a quote that verifies is
  // also a quote that supports its value. The two properties are separate checks
  // and both are exercised.
  text: [
    'Koka is a functional language with effect types.',
    'Koka is statically typed and infers effects.',
    'It performs Perceus reference counting and compiles to C.',
    'Released in 2012 by Daan Leijen.'
  ].join(' '),
  truncated: false
}

console.log('quote verification')

await ok('accepts a quote that appears in the source', () => {
  assert.equal(quoteIsInSources('Koka is a functional language with effect types', [SOURCE.text]), true)
})

await ok('rejects an invented quote about the same subject', () => {
  // The sentence is plausible and true of Koka, but it is not in the source. This
  // is the case the check exists for: a model completing a fact from memory.
  assert.equal(quoteIsInSources('Koka is implemented in Haskell and has a JIT', [SOURCE.text]), false)
})

await ok('normalises typography before comparing', () => {
  // HTML-to-text conversion rewrites quotes and dashes; that changes bytes, not
  // meaning, so a faithful quote must still verify.
  const text = 'Koka\u2019s type system is \u201ceffect\u201d based\u2014really.'
  assert.equal(quoteIsInSources("Koka's type system is", [text]), true)
})

await ok('refuses a quote too short to be evidence', () => {
  assert.equal(quoteIsInSources('Koka', [SOURCE.text]), false)
})

await ok('checks every source, not just the first', () => {
  const other = { ...SOURCE, text: 'Verus verifies Rust code using SMT solvers.' }
  assert.equal(quoteIsInSources('verifies Rust code using SMT solvers', [SOURCE.text, other.text]), true)
})

console.log('fact extraction')

/** A stub model that returns whatever facts the test dictates. */
const modelReturning = facts => async () => ({ facts })

await ok('keeps a fact whose quote states the value', async () => {
  const { facts } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      { field: 'typing', value: 'static', quote: 'Koka is statically typed' }
    ])
  })
  assert.equal(facts.typing, 'static')
})

await ok('drops a fact whose quote only MENTIONS the language', async () => {
  // The reviewer's objection, and the reason this rule exists: "Koka is a
  // functional language" is a real sentence and proves nothing about typing. The
  // first version accepted it, and this repo's own test enshrined that.
  const { facts, dropped } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      { field: 'typing', value: 'static', quote: 'Koka is a functional language' }
    ])
  })
  assert.equal(facts.typing, undefined, 'a quote must support the value, not just exist')
  assert.equal(dropped[0]?.reason, 'quote-does-not-support-value')
})

await ok('drops a fact whose quote is invented', async () => {
  const { facts, dropped } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      { field: 'typing', value: 'static', quote: 'Koka is a statically typed language with a JIT' }
    ])
  })
  assert.equal(facts.typing, undefined, 'an unverified fact must not survive')
  assert.equal(dropped[0]?.reason, 'quote-not-in-source')
})

await ok('accepts a synonym the source actually uses', async () => {
  // A source rarely writes the vocabulary value verbatim: it says "reference
  // counting", not "arc". Requiring the literal token would reject most real facts.
  const { facts } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      { field: 'memory', value: 'arc', quote: 'It performs Perceus reference counting and compiles to C' }
    ])
  })
  assert.deepEqual(facts.memory, ['arc'])
})

await ok('drops an out-of-vocabulary value rather than coercing it', async () => {
  const { facts, dropped } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      // `strong-ish` is neither supported by the quote nor in the vocabulary. The
      // support check runs first, so that is the reported reason — the order
      // matters: "no evidence" is a stronger objection than "wrong spelling".
      { field: 'typing', value: 'static-ish', quote: 'Koka is statically typed' }
    ])
  })
  assert.equal(facts.typing, undefined)
})

await ok('keeps the supported terms and drops only the unsupported one', async () => {
  const { facts } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      { field: 'paradigms', value: ['functional', 'effectful-ish'], quote: 'Koka is a functional language' }
    ])
  })
  assert.deepEqual(facts.paradigms, ['functional'])
})

await ok('rejects an implausible year', async () => {
  const { facts } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      { field: 'year', value: 12, quote: 'Released in 2012 by Daan Leijen' }
    ])
  })
  assert.equal(facts.year, undefined)
})

await ok('accepts a plausible year as a number', async () => {
  const { facts } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      { field: 'year', value: '2012', quote: 'Released in 2012 by Daan Leijen' }
    ])
  })
  assert.equal(facts.year, 2012)
  assert.equal(typeof facts.year, 'number', 'year must be a number, not a string')
})

await ok('merges list facts and takes the first supported scalar', async () => {
  const { facts } = await extractFacts({
    name: 'Koka',
    sources: [SOURCE],
    call: modelReturning([
      { field: 'paradigms', value: ['functional'], quote: 'Koka is a functional language' },
      { field: 'paradigms', value: ['effect'], quote: 'with effect types' },
      { field: 'typing', value: 'static', quote: 'Koka is statically typed' },
      { field: 'typing', value: 'dynamic', quote: 'compiles to C' }
    ])
  })
  assert.deepEqual(facts.paradigms?.sort(), ['effect', 'functional'])
  assert.equal(facts.typing, 'static', 'the first SUPPORTED scalar wins')
})

await ok('drafts nothing when no source was readable', async () => {
  // Silently drafting from an empty corpus would be drafting from memory.
  const { facts } = await extractFacts({
    name: 'Koka',
    sources: [{ ok: false, url: 'x', reason: 'timeout', definitive: false }],
    call: modelReturning([{ field: 'typing', value: 'static', quote: 'anything' }])
  })
  assert.deepEqual(facts, {})
})

console.log('prose assembly')

await ok('renders a code group with plural slot tags', () => {
  const tour = renderTour([
    { slot: 'idioms', language: 'koka', code: 'fun f() 1' },
    { slot: 'primitives', language: 'koka', code: 'val n = 42' }
  ])
  assert.match(tour, /```koka \[idioms\]/)
  assert.match(tour, /```koka \[primitives\]/)
  assert.match(tour, /^::code-group/)
})

await ok('corrects a singular slot tag to its plural form', () => {
  // The body lint errors on `primitive:`; the block is useful, the label was not.
  const tour = renderTour([{ slot: 'primitive', language: 'x', code: 'n = 1' }])
  assert.match(tour, /\[primitives\]/)
})

await ok('omits the Code section entirely when there is no tour', () => {
  const body = renderBody({ overview: 'A language.', traits: ['One claim.'] })
  assert.doesNotMatch(body, /## Code/)
  assert.match(body, /## Overview/)
})

await ok('always emits a caption after the code', () => {
  // The lint warns on an uncaptioned tour, and a warning on every drafted entry
  // teaches reviewers to ignore warnings.
  const body = renderBody({
    overview: 'A language.',
    tour: [{ slot: 'abstractions', language: 'x', code: 'f x = x' }]
  })
  assert.match(body, /::note/)
})

await ok('orders sections as the contract requires', () => {
  const body = renderBody({
    overview: 'O.',
    tour: [{ slot: 'abstractions', language: 'x', code: 'f x = x' }],
    caption: 'Notice this.',
    traits: ['T.'],
    status: 'S.'
  })
  const order = [...body.matchAll(/^## ([^\n]+)$/gm)].map(m => m[1].trim())
  assert.deepEqual(order, ['Overview', 'Code', 'Distinctive traits', 'Status'])
})

console.log('lint-shape guards')

await ok('trims an over-long section at a sentence boundary', () => {
  const long = `${'word '.repeat(50)}. ${'more '.repeat(30)}.`
  const trimmed = trimToCap(long, 60)
  assert.ok(trimmed.split(/\s+/).length <= 60)
  assert.ok(trimmed.endsWith('.'), 'must not cut mid-sentence')
})

await ok('leaves a section under the cap untouched', () => {
  assert.equal(trimToCap('Short and fine.', 40), 'Short and fine.')
})

await ok('drops a feature the prose never mentions', () => {
  // A tag is a claim; an unwitnessed one is a claim the entry does not keep.
  const kept = dropUnwitnessedFeatures(['closures', 'pattern-matching'], 'This language has pattern-matching.')
  assert.deepEqual(kept, ['pattern-matching'])
})

await ok('keeps a feature witnessed by a distinctive segment', () => {
  // The lint accepts "first-class-functions" when the prose says "functions";
  // this must agree, or it drops tags the lint would accept.
  const kept = dropUnwitnessedFeatures(['first-class-functions'], 'Functions are values here.')
  assert.deepEqual(kept, ['first-class-functions'])
})

console.log('model reply parsing')

await ok('unwraps a ```json fence', () => {
  // Measured: a whole draft failed with "non-JSON content: ```json". The prompt
  // asks for code blocks, so the model fences its *reply* too.
  assert.deepEqual(parseModelJson('```json\n{"a":1}\n```'), { a: 1 })
})

await ok('unwraps a fence with no language tag', () => {
  assert.deepEqual(parseModelJson('```\n{"a":1}\n```'), { a: 1 })
})

await ok('tolerates a sentence before the JSON', () => {
  assert.deepEqual(parseModelJson('Here is the JSON:\n{"a":1}'), { a: 1 })
})

await ok('tolerates trailing prose after a fence', () => {
  assert.deepEqual(parseModelJson('```json\n{"a":1}\n```\nHope that helps!'), { a: 1 })
})

await ok('still rejects a reply with no JSON at all', () => {
  // Unwrapping an envelope is not the same as accepting anything: a refusal with
  // no payload is a real failure and must stay one.
  assert.throws(() => parseModelJson('I cannot do that.'), /non-JSON/)
})

console.log(`\n${pass} assertion(s) passed`)
