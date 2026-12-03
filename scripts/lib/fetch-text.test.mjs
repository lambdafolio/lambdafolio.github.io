/**
 * Assertions for `scripts/lib/fetch-text.mjs` — the extraction half of the
 * pipeline.
 *
 * These exist because the first version used regexes and was wrong in ways that
 * corrupted the *evidence*: a fact's quote is verified against this text, so an
 * extraction bug does not look like a parsing bug — it looks like the model
 * invented a fact, and the fact is silently dropped. Each case below is one of
 * those failure modes.
 *
 * No network: `htmlToText` is pure, and `fetchText`'s HTTP behaviour is covered by
 * the live `--check` run rather than here.
 *
 * Run: `npm run test:draft`
 */
import assert from 'node:assert/strict'
import { htmlToText } from './fetch-text.mjs'
import { renderTour } from './draft-pipeline.mjs'

let pass = 0
function ok(name, fn) {
  try {
    fn()
    pass++
    console.log(`  ok    ${name}`)
  } catch (err) {
    console.error(`  FAIL  ${name}`)
    console.error(`        ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}

console.log('htmlToText: entities')

ok('decodes numeric entities the way a browser does', () => {
  // The regex version decoded five named entities and left `&#8217;` intact, so a
  // quote copied from the rendered page failed verification against text that
  // still held the escape. A real parser decodes everything.
  const out = htmlToText('<p>Koka&#8217;s types are &#8220;effect&#8221; based&#8212;really.</p>')
  assert.equal(out, 'Koka’s types are “effect” based—really.')
})

ok('decodes named entities beyond the common five', () => {
  assert.equal(htmlToText('<p>a &nbsp; b &mdash; c &hellip;</p>'), 'a b — c …')
})

console.log('htmlToText: structure')

ok('keeps inline elements welded to their neighbours', () => {
  // Joining text nodes with a space produced "fast ." and would have produced
  // "a b" for `<p>a<code>b</code>c</p>`, corrupting every quoted code term.
  assert.equal(htmlToText('<p>Koka is <b>functional</b> and <i>fast</i>.</p>'), 'Koka is functional and fast.')
  assert.equal(htmlToText('<p>The <code>requires</code> clause.</p>'), 'The requires clause.')
})

ok('separates block elements into lines', () => {
  const out = htmlToText('<p>First sentence.</p><p>Second sentence.</p>')
  assert.deepEqual(out.split('\n'), ['First sentence.', 'Second sentence.'])
})

ok('recovers paragraphs that were never closed', () => {
  // The regex matched `</p>` only, so an unclosed paragraph welded two sentences
  // into one line — which then reads as a single, different claim.
  const out = htmlToText('<p>First sentence.<p>Second sentence.')
  assert.deepEqual(out.split('\n'), ['First sentence.', 'Second sentence.'])
})

console.log('htmlToText: chrome removal')

ok('removes script, style and comments', () => {
  const out = htmlToText('<p>Keep.</p><script>evil()</script><style>p{}</style><!-- note -->')
  assert.equal(out, 'Keep.')
})

ok('removes navigation and footer before the model can quote them', () => {
  // Measured on a real mdBook page: without this the first extracted lines were
  // "Keyboard shortcuts / Press ← or → to navigate" — chrome in the model's
  // context, displacing text it could have cited.
  const out = htmlToText('<nav><a>Home</a></nav><main><p>Actual content.</p></main><footer>©</footer>')
  assert.equal(out, 'Actual content.')
})

ok('prefers <main> over the surrounding document', () => {
  const out = htmlToText('<body><div>Sidebar text.</div><main><p>Real prose.</p></main></div></body>')
  assert.equal(out, 'Real prose.')
})

ok('prefers <article> when there is no <main>', () => {
  const out = htmlToText('<div>Chrome.</div><article><h1>T</h1><p>Body.</p></article>')
  assert.match(out, /Body\./)
  assert.doesNotMatch(out, /Chrome\./)
})

console.log('htmlToText: robustness')

ok('survives an attribute ending in a slash', () => {
  assert.equal(htmlToText('<a href="http://x/">Link</a> tail'), 'Link tail')
})

ok('returns empty for whitespace-only markup', () => {
  assert.equal(htmlToText('<div>   </div><p>  </p>'), '')
})

ok('does not throw on malformed markup', () => {
  assert.doesNotThrow(() => htmlToText('<p><div><span></p></div>'))
})

console.log('renderTour: line budget')

ok('trims to the 45-line ceiling by shortening the largest block', () => {
  // `lint-body` warns past 45 tour lines. Enforcing it here rather than asking the
  // prompt keeps a drafted entry clean by construction.
  const long = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
  const tour = renderTour([
    { slot: 'primitives', language: 'x', code: long },
    { slot: 'idioms', language: 'x', code: long },
    { slot: 'abstractions', language: 'x', code: long }
  ])
  const codeLines = tour.split('\n').filter(l => l && !l.startsWith('```') && !l.startsWith('::')).length
  assert.ok(codeLines <= 45, `expected ≤ 45 code lines, got ${codeLines}`)
})

ok('leaves a short tour untouched', () => {
  const tour = renderTour([{ slot: 'idioms', language: 'x', code: 'a\nb\nc\nd\ne' }])
  assert.match(tour, /a\nb\nc\nd\ne/)
})

console.log(`\n${pass} assertion(s) passed`)
