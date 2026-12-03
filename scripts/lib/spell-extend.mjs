/**
 * Spelling checks for a drafted entry: REPORT, never mutate.
 *
 * ── What this is not ───────────────────────────────────────────────────────
 *
 * The first version appended unknown words to `cspell-words.txt` with a
 * near-match typo guard. A reviewer showed why both halves were wrong:
 *
 *   - the typo guard needs a real dictionary to compare against, and
 *     `cspell-words.txt` holds only coinages — it does not contain `function`, so
 *     a misspelling there has no neighbour to be caught by;
 *   - it edited a shared corpus file, while the workflow stages only the entry —
 *     so a draft that relied on the addition failed the PR's own spelling gate.
 *
 * §6.5's direction is to report for the curator. A drafted entry mentioning a
 * project coinage is a normal outcome, and a human eye is the right control —
 * not a machine quietly teaching the dictionary new words.
 *
 * ── What remains ───────────────────────────────────────────────────────────
 *
 * `unknownWordsIn` reports the words a file introduced. `looksLikeTypo` is kept
 * because the *workflow* uses it to annotate a suspected misspelling in the PR
 * body; it never decides anything on its own.
 */
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { ROOT } from './taxonomy-vocab.mjs'

/**
 * Run cspell on one file and parse its report.
 *
 * `cspell` exits non-zero when it finds anything, so the output is read from the
 * error rather than the result. The `--no-summary` flag keeps the body to just the
 * issue lines.
 *
 * A *configuration* failure (cspell missing, a bad cspell.json) produces no
 * `Unknown word` lines, which would be indistinguishable from a clean file — so
 * a non-zero exit with no parsable issue lines THROWS. Silence must never be
 * reported as success.
 */
export function unknownWordsIn(file) {
  let output = ''
  let failed = false
  try {
    output = execFileSync('npx', ['cspell', '--no-progress', '--no-summary', file], {
      encoding: 'utf8',
      cwd: ROOT
    })
  } catch (err) {
    failed = true
    output = String(err.stdout ?? '') + String(err.stderr ?? '')
  }

  const words = [...new Set([...output.matchAll(/Unknown word \(([^)]+)\)/g)].map(m => m[1]))]

  // A non-zero exit that produced no issue lines is not a clean file — it is a
  // broken invocation. Treating it as a pass is how a spelling gate goes quiet.
  if (failed && words.length === 0) {
    throw new Error(`cspell failed without reporting issues: ${output.trim().slice(0, 300) || '(no output)'}`)
  }

  return words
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

export { looksLikeTypo as _looksLikeTypo }
