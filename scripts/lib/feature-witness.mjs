/**
 * The feature-witness rule, shared by the body lint and the drafting pipeline.
 *
 * ── Why this is a module ───────────────────────────────────────────────────
 *
 * `lint-body.mjs` warns when a frontmatter `features` tag is never mentioned in
 * the prose, because a tag is a claim the entry has to keep. The drafting pipeline
 * needs the *same* judgement: it withdraws unwitnessed tags rather than shipping a
 * claim the prose does not support.
 *
 * Its first version reimplemented the test and disagreed with the lint — it
 * dropped `regex` for prose saying "regular expressions", which the lint explicitly
 * accepts. Two copies of a rule drift, and this one drifts in the direction that
 * silently deletes correct data. So the rule lives here and both callers import it.
 *
 * `lint-body.mjs` cannot export it directly: that script *runs* its lint at import
 * time, so importing it from the pipeline would lint the corpus as a side effect.
 */

/** Synonyms the lint accepts as evidence for a feature tag. */
export const FEATURE_SYNONYMS = {
  'regex': ['regular expression', 'regular-expression'],
  'pattern-matching': ['match', 'matching', 'destructuring'],
  'first-class-functions': ['first-class', 'first class', 'function value', 'higher-order'],
  'closures': ['closure', 'captured', 'capture'],
  'prototypes': ['prototype', 'delegation'],
  'modules': ['module', 'import', 'namespace'],
  'macros': ['macro'],
  'reflection': ['reflect'],
  'lazy-evaluation': ['lazy', 'thunk'],
  'dependent-types': ['dependent type', 'dependent-type']
}

/** Naive stemmer, matching the lint's: plural endings only. */
export const stem = word => word.toLowerCase().replace(/(ies)$/, 'y').replace(/(es|s)$/, '')

/**
 * Whether the prose names `feature`.
 *
 * Order matters: the whole tag, then the spaced form, then a known synonym, then
 * any distinctive segment. That last rule is why `first-class-functions` counts as
 * witnessed by "functions".
 */
export function featureWitnessed(feature, prose) {
  const hay = String(prose).toLowerCase().replace(/[`*_]/g, '')
  const phrase = feature.replace(/-/g, ' ')
  if (hay.includes(feature) || hay.includes(phrase)) return true
  for (const syn of FEATURE_SYNONYMS[feature] ?? []) {
    if (hay.includes(syn)) return true
  }
  return feature.split('-').some((part) => {
    const s = stem(part)
    return s.length >= 4 && new RegExp(`\\b${s}`).test(hay)
  })
}
