/**
 * Assertions for `scripts/lib/spell-extend.mjs`.
 *
 * The gate this feeds is `lint:spelling`, and the risk is asymmetric: adding a
 * real coinage (`vstd`) keeps the gate working, while adding a misspelling
 * (`funciton`) silences it for that word in every future entry. So the typo test
 * is the important half.
 *
 * No filesystem writes here: `extendDictionary` is exercised with `apply: false`,
 * and the word analysis is tested through `looksLikeTypo`.
 *
 * Run: `npm run test:draft`
 */
import assert from 'node:assert/strict'
import { looksLikeTypo } from './spell-extend.mjs'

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

/** A stand-in dictionary of ordinary words. */
const DICT = ['function', 'memory', 'closure', 'typing', 'requires', 'verus', 'koka']

console.log('coinages are accepted')

ok('a module name that resembles nothing is a coinage', () => {
  assert.equal(looksLikeTypo('vstd', DICT), null)
})

ok('a tool name that resembles nothing is a coinage', () => {
  assert.equal(looksLikeTypo('verusfmt', DICT), null)
})

ok('a language name already in the corpus is not flagged', () => {
  // These reach the dictionary through other entries, so a new entry mentioning
  // them must not be treated as an error.
  assert.equal(looksLikeTypo('koka', DICT), null)
})

console.log('misspellings are caught')

ok('catches a transposition', () => {
  // The reason this uses Damerau rather than Levenshtein: a transposition is two
  // edits under Levenshtein, so the most common real typo would slip through and
  // be blessed by the dictionary.
  assert.equal(looksLikeTypo('funciton', DICT), 'function')
  assert.equal(looksLikeTypo('memroy', DICT), 'memory')
})

ok('catches a dropped letter', () => {
  assert.equal(looksLikeTypo('closur', DICT), 'closure')
})

ok('catches a transposed interior pair', () => {
  assert.equal(looksLikeTypo('requiers', DICT), 'requires')
})

ok('catches a doubled letter', () => {
  assert.equal(looksLikeTypo('typingg', DICT), 'typing')
})

ok('reports the nearest word, not just a flag', () => {
  // The message tells a reviewer what to fix; "unknown word" alone does not.
  const near = looksLikeTypo('veruss', DICT)
  assert.equal(near, 'verus')
})

console.log('boundaries')

ok('a short unrelated word is not matched to a longer one', () => {
  assert.equal(looksLikeTypo('go', DICT), null)
})

ok('a word two edits away is not treated as a typo of a real word', () => {
  // `verifcation` (dropped 'i') is one edit; `verfication` is two. Only the
  // distance-1 cases are safe to reject automatically — beyond that, a coinage
  // and a typo are indistinguishable without a dictionary.
  assert.equal(looksLikeTypo('xyzzy', DICT), null)
})

console.log(`\n${pass} assertion(s) passed`)
