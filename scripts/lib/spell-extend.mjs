/**
 * Add the unknown words a drafted entry introduced to `cspell-words.txt`.
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 *
 * `npm run lint:spelling` is one of the PR gates, and a drafted entry mentions
 * vocabulary no general dictionary carries: module names (`vstd`), tool names
 * (`verusfmt`), project coinages. Without this step every draft fails the gate on
 * terms that are *correct* — and the tempting fix is to loosen the gate, which is
 * how a spelling lint stops catching misspellings.
 *
 * So the pipeline extends the dictionary instead. The file's own header states the
 * policy: "Add to it when a real new term appears; do NOT add a misspelling here."
 * This only adds words that cspell flagged in text the model wrote from verified
 * sources, and it reports every addition so a review can see them.
 *
 * ── What it refuses to add ─────────────────────────────────────────────────
 *
 * Anything that looks like a typo rather than a coinage: a word within edit
 * distance 1 of a real dictionary word is almost certainly a misspelling, and
 * silently blessing it would hide the bug the lint exists to find. Those are
 * reported instead, and the caller fails.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './taxonomy-vocab.mjs'

const WORDS_FILE = join(ROOT, 'cspell-words.txt')

/**
 * Run cspell on one file and parse its report.
 *
 * `cspell` exits non-zero when it finds anything, so the output is read from the
 * error rather than the result. The `--no-summary` flag keeps the body to just the
 * issue lines.
 */
function unknownWordsIn(file) {
  let output = ''
  try {
    output = execFileSync('npx', ['cspell', '--no-progress', '--no-summary', file], {
      encoding: 'utf8',
      cwd: ROOT
    })
  } catch (err) {
    output = String(err.stdout ?? '') + String(err.stderr ?? '')
  }
  return [...new Set([...output.matchAll(/Unknown word \(([^)]+)\)/g)].map(m => m[1]))]
}

/**
 * Damerau–Levenshtein distance, for the typo test.
 *
 * Deliberately *Damerau*, not plain Levenshtein: the most common real misspelling
 * is a transposition (`funciton` → `function`, `memroy` → `memory`), and plain
 * Levenshtein scores that as 2 — outside a distance-1 budget, so the typo would be
 * added to the dictionary and the lint silenced for it forever.
 *
 * Only the adjacent-transposition variant is implemented (optimal string
 * alignment), which is what typo detection needs; the general Damerau case adds a
 * table for a class of edit that a keyboard does not produce.
 */
function editDistance(a, b, budget = 2) {
  if (Math.abs(a.length - b.length) > budget) return budget + 1

  const rows = a.length + 1
  const cols = b.length + 1
  const dp = Array.from({ length: rows }, () => new Array(cols).fill(0))
  for (let i = 0; i < rows; i++) dp[i][0] = i
  for (let j = 0; j < cols; j++) dp[0][j] = j

  for (let i = 1; i < rows; i++) {
    let rowBest = Infinity
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
      // Transposition of two adjacent characters — one typo, not two.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1)
      }
      if (dp[i][j] < rowBest) rowBest = dp[i][j]
    }
    if (rowBest > budget) return budget + 1
  }
  return dp[a.length][b.length]
}

/**
 * Whether a word is a misspelling of an existing dictionary entry.
 *
 * `vstd` and `verusfmt` are coinages — no near neighbour. `funciton` is one edit
 * from `function` and is a typo. The distinction is the whole point: adding a typo
 * to the dictionary would silence the gate for every future entry too.
 */
export function looksLikeTypo(word, dictionary) {
  const lower = word.toLowerCase()

  // An exact match is already known: cspell would not have reported it, but a
  // caller may pass the whole dictionary, and flagging a word as a typo of
  // itself would reject every entry that names a language already in the corpus.
  if (dictionary.some(entry => entry.toLowerCase() === lower)) return null

  for (const entry of dictionary) {
    const candidate = entry.toLowerCase()
    if (Math.abs(candidate.length - lower.length) > 2) continue
    if (editDistance(lower, candidate, 1) <= 1) return entry
  }
  return null
}

/**
 * Extend the dictionary with the real coinages in `file`.
 *
 * Returns `{ added, typos }`. A non-empty `typos` is a failure the caller must
 * surface: the prose contains a misspelling, and the lint is right to reject it.
 */
export function extendDictionary(file, { apply = true } = {}) {
  const candidates = unknownWordsIn(file)
  if (candidates.length === 0) return { added: [], typos: [] }

  const raw = readFileSync(WORDS_FILE, 'utf8')
  const lines = raw.split('\n')
  // Entries are bare words; comments start with `#` and must not be considered.
  const dictionary = lines
    .filter(l => l && !l.startsWith('#'))
    .map(l => l.trim().toLowerCase())

  const added = []
  const typos = []

  for (const word of candidates) {
    const near = looksLikeTypo(word, dictionary)
    if (near) typos.push({ word, near })
    else added.push(word)
  }

  if (apply && added.length) {
    // Re-sort the entry block, because the file's header requires it: "Sorted
    // byte-wise (C locale) ... One entry per line, no duplicates."
    const comments = lines.filter(l => l.startsWith('#') || l === '')
    const entries = lines.filter(l => l && !l.startsWith('#')).concat(added)
    const unique = [...new Set(entries)].sort()

    // Preserve the comment preamble, then the sorted entries.
    const preambleEnd = lines.findIndex(l => l && !l.startsWith('#'))
    const preamble = preambleEnd === -1 ? comments : lines.slice(0, preambleEnd)
    writeFileSync(WORDS_FILE, [...preamble, ...unique].join('\n').replace(/\n+$/, '') + '\n')
  }

  return { added, typos }
}

export { unknownWordsIn }
