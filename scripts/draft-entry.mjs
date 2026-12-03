/**
 * Draft one language entry: fetch sources → verify facts → draft prose → write.
 *
 * This is the executor `docs/suggestion-intake-plan.md` §6.3 describes. It is
 * invoked by `.github/workflows/draft-entry.yml` against a queued issue, and it
 * can be run locally:
 *
 *   node scripts/draft-entry.mjs --slug verus --source https://github.com/verus-lang/verus
 *   node scripts/draft-entry.mjs --slug verus --source … --dry-run
 *
 * ── Safety posture ──────────────────────────────────────────────────────────
 *
 *   - It never merges. It writes a file and prints a summary; the workflow commits
 *     it to a branch and opens a PR (`needs-review`).
 *   - It never overwrites a curated entry. A body that is not the scaffold seed,
 *     or any frontmatter field the entry already sets, is left alone. §15: manual
 *     merge is the quality guarantee, and silently replacing reviewed prose would
 *     route around it.
 *   - It never invents. Facts require a verbatim quote that must appear in the
 *     fetched text; anything unestablished is omitted. See draft-pipeline.mjs.
 *   - It refuses track-2 subjects (§7): visual languages, notations, glyphs and
 *     pre-1900 sources fail as *fabrication*, not weakness, and that is the one
 *     failure mode that reads as authoritative.
 */
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { ROOT } from './lib/taxonomy-vocab.mjs'
import { fetchText } from './lib/fetch-text.mjs'
import { extractFacts, draftProse, renderBody, dropUnwitnessedFeatures } from './lib/draft-pipeline.mjs'
import { unknownWordsIn } from './lib/spell-extend.mjs'
import { slugify } from './lib/slugify.mjs'

const LANG_DIR = join(ROOT, 'content', 'languages')

/** The scaffold seed. A body matching this has no curated prose to protect. */
const SEED_RE = /^TODO: Write the wiki article for \*\*.+\*\*\.\s*$/

/** Frontmatter field order, from the contract. Output follows it exactly. */
const FIELD_ORDER = [
  'title', 'name', 'homepage', 'urls', 'references', 'logo', 'author', 'kind',
  'status', 'generation', 'year', 'paradigms', 'family', 'typing', 'type_system',
  'memory', 'execution', 'concurrency', 'features', 'influences', 'influenced',
  'relations', 'tour', 'assets', 'note'
]

/** Fields this pipeline may propose. Everything else is a curator decision. */
const WRITABLE = new Set([
  'author', 'kind', 'status', 'year', 'paradigms', 'typing', 'memory',
  'execution', 'concurrency', 'features'
])

/** Parse cheap CLI flags. */
function args(argv) {
  const out = { sources: [], dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--slug') out.slug = argv[++i]
    else if (a === '--name') out.name = argv[++i]
    else if (a === '--source') out.sources.push(argv[++i])
    else if (a === '--sources-json') out.sourcesJson = argv[++i]
    else if (a === '--issue') out.issue = argv[++i]
  }
  return out
}

/**
 * Read the frontmatter of an existing entry.
 *
 * Keeps the raw *lines* per field, not just the first line's value: `references`,
 * `paradigms` and `features` are multi-line, and a `field -> first-line` map loses
 * everything after the first item. That loss is what deleted curated values when a
 * stub was expanded.
 */
function readExisting(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { blocks: new Map(), order: [], body: raw }

  const blocks = new Map()
  const order = []
  let current = null

  for (const line of match[1].split('\n')) {
    const start = line.match(/^([a-z_]+):\s*(.*)$/)
    if (start) {
      current = start[1]
      order.push(current)
      blocks.set(current, [line])
    } else if (current && /^\s+/.test(line)) {
      // Continuation of a list or object.
      blocks.get(current).push(line)
    }
  }

  return { blocks, order, body: match[2] ?? '' }
}

/** Quote a scalar the way the contract serialises it. */
function yamlScalar(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** Render one field in canonical form, or null when there is nothing to write. */
function renderField(field, value) {
  if (value == null) return null
  if (field === 'year') return `year: ${Number(value)}` // unquoted: Zod z.number()
  if (Array.isArray(value)) {
    if (value.length === 0) return null
    return `${field}:\n${value.map(v => `  - ${yamlScalar(v)}`).join('\n')}`
  }
  return `${field}: ${yamlScalar(value)}`
}

/**
 * Merge drafted fields into existing frontmatter.
 *
 * Existing fields are **copied through verbatim** and drafted values fill only the
 * gaps. An earlier version skipped existing keys without reproducing them, so
 * expanding a stub that already had `year`, `features` or a multi-line
 * `references` silently deleted them — and a dropped `references` then failed the
 * reference gate.
 */
function mergeFrontmatter({ name, homepage, facts, existing, references }) {
  const merged = new Map()

  // Existing first, verbatim. This is the guard: the pipeline must never replace a
  // fact a curator chose, and "the model is confident" is not evidence.
  for (const field of existing.order ?? []) {
    const lines = existing.blocks.get(field)
    if (lines?.length) merged.set(field, lines)
  }

  // Identity fields are ours to set — they come from the request, not the model.
  merged.set('title', [`title: ${yamlScalar(name)}`])
  merged.set('name', [`name: ${yamlScalar(name)}`])

  // `homepage` only when a source establishes it; a stub's absent homepage is not
  // an invitation to cite the first URL supplied (which may not have loaded).
  if (homepage && !merged.has('homepage')) merged.set('homepage', [`homepage: ${yamlScalar(homepage)}`])

  for (const [field, value] of Object.entries(facts)) {
    if (!WRITABLE.has(field)) continue
    if (merged.has(field)) continue // curator's value wins
    const rendered = renderField(field, value)
    if (rendered) merged.set(field, rendered.split('\n'))
  }

  // `references` must exist for a prose entry or the lint fails. Built from the
  // sources that actually loaded, not from the homepage guess.
  if (!merged.has('references') && references?.length) {
    const lines = ['references:']
    for (const ref of references) {
      lines.push(`  - url: ${yamlScalar(ref.url)}`)
      lines.push(`    title: ${yamlScalar(ref.title)}`)
    }
    merged.set('references', lines)
  }

  return FIELD_ORDER
    .filter(f => merged.has(f))
    .map(f => merged.get(f).join('\n'))
    .join('\n')
}

/**
 * Whether a subject is track 2: the cases §7 keeps out of the pipeline.
 *
 * Runs on the **raw** extracted facts and the source text, before validation
 * discards anything. An earlier version ran after `validateValue`, which rejects
 * every year below 1943 — so `year < 1900` could never fire, and a 1900s notation
 * would have been routed straight into the prose stage.
 */
export function isTrack2({ rawFacts, facts, text }) {
  const paradigms = [...(facts.paradigms ?? []), ...(rawFacts.paradigms ?? [])]
  if (paradigms.includes('visual')) return 'visual paradigm'

  // `kind: notation` is an explicit enum, not something to infer from prose.
  const kinds = [facts.kind, rawFacts.kind].map(k => String(k ?? '').toLowerCase())
  if (kinds.includes('notation')) return 'notation'

  const body = String(text ?? '').toLowerCase()
  if (/\b(glyph|glyphs|punch ?card|punchcard|tape|pixels?|diagram notation)\b/.test(body)) {
    return 'graphical notation'
  }

  // The raw year, because validation has already dropped anything pre-1943.
  const year = Number(rawFacts.year ?? facts.year)
  if (Number.isInteger(year) && year < 1900) return 'pre-1900 subject'

  return null
}

/**
 * The minimum evidence a draft needs before prose is worth writing.
 *
 * §6.4 lets prose proceed with a missing *core* field, but not with missing
 * evidence: `draftProse`'s fallback tells the model to work from the raw sources
 * when there are no facts, which means a total extraction failure would still
 * produce a confident-looking article. Two verified facts is a low bar and a real
 * one — a language with a typed year and one axis value is worth expanding; one
 * with nothing is a research task, not a draft.
 */
const MIN_VERIFIED_FACTS = 2

/**
 * Run the repository's gates against one file.
 *
 * The same gates CI runs, so a draft that would fail review never replaces a
 * stub. `--noEmit`-style checks are not available here; these three are the ones
 * that reject content.
 */
function validate(file) {
  const problems = []
  const run = (cmd, args) => {
    try {
      execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' })
    } catch (err) {
      const out = `${err.stdout ?? ''}${err.stderr ?? ''}`
      // Only report lines that mention this file; the whole-corpus lints report
      // pre-existing warnings for 780 other files.
      const relevant = out.split('\n').filter(l => l.includes(file) || /error/i.test(l))
      problems.push(...(relevant.length ? relevant : [out.slice(0, 300)]))
    }
  }

  run('node', ['scripts/lint-frontmatter.mjs'])
  run('node', ['scripts/lint-body.mjs'])
  run('npx', ['markdownlint-cli2', file])
  return [...new Set(problems.filter(Boolean))]
}

async function main() {
  const options = args(process.argv.slice(2))
  if (!options.slug && options.name) options.slug = slugify(options.name)
  if (!options.slug) {
    console.error('usage: node scripts/draft-entry.mjs --slug <slug> --source <url> [--source <url>] [--dry-run]')
    process.exit(2)
  }
  // Sources: either fetched here, or a bundle produced by the read-only job.
  //
  // `--sources-json` exists so the job that holds the write token never opens a
  // connection to a submitter-controlled host. It is the isolation the reviewers
  // asked for, expressed at the CLI rather than only in the workflow.
  if (options.sources.length === 0 && !options.sourcesJson) {
    console.error('At least one --source (or --sources-json) is required; the pipeline does not draft from memory.')
    process.exit(2)
  }

  const file = join(LANG_DIR, `${options.slug}.md`)
  const existingRaw = existsSync(file) ? readFileSync(file, 'utf8') : null
  const existing = existingRaw ? readExisting(existingRaw) : { fields: new Map(), body: '' }

  // Guard: never replace curated prose.
  if (existingRaw && existing.body.trim() && !SEED_RE.test(existing.body.trim())) {
    console.error(`${options.slug} already has curated prose. The pipeline expands stubs only.`)
    process.exit(3)
  }

  const name = options.name ?? existingRaw?.match(/^name:\s*"?(.+?)"?\s*$/m)?.[1] ?? options.slug
  const homepage = existingRaw?.match(/^homepage:\s*"?(.+?)"?\s*$/m)?.[1] ?? options.sources[0]

  console.error(`drafting ${name} (${options.slug}) from ${options.sources.length} source(s)…`)

  // 1. Sources: reuse the research bundle when given one, else fetch.
  let sources = []
  if (options.sourcesJson) {
    sources = JSON.parse(readFileSync(options.sourcesJson, 'utf8'))
    console.error(`using ${sources.length} pre-fetched source(s) from ${options.sourcesJson}`)
    for (const s of sources) {
      console.error(s.ok ? `  ✓ ${s.url} — ${s.text.length} chars` : `  ✗ ${s.url} — ${s.reason}`)
    }
  } else {
    for (const url of options.sources) {
      const outcome = await fetchText(url)
      if (outcome.ok) {
        console.error(`  ✓ ${url} — ${outcome.text.length} chars${outcome.truncated ? ' (truncated)' : ''}`)
      } else {
        console.error(`  ✗ ${url} — ${outcome.reason}${outcome.definitive ? '' : ' (inconclusive)'}`)
      }
      sources.push(outcome)
    }
  }

  const readable = sources.filter(s => s.ok)
  if (readable.length === 0) {
    // Every source failed. Drafting now would mean drafting from memory.
    console.error('No source could be read. Refusing to draft without evidence.')
    process.exit(4)
  }

  // 2. Facts, quote-verified.
  const { facts, dropped, raw } = await extractFacts({ name, sources })
  for (const d of dropped) console.error(`  - dropped ${d.field}: ${d.reason}`)
  const verified = Object.keys(facts).length
  console.error(`  facts verified: ${verified}`)

  // 3. Refuse the subjects the pipeline is worse at (§7). This runs on the RAW
  // values as well as the verified ones: validation discards pre-1943 years, so a
  // check that only saw `facts` could never fire for a 1900s notation.
  const rawFacts = Object.fromEntries(
    (raw ?? []).filter(f => f && typeof f.field === 'string').map(f => [f.field, f.value])
  )
  const track2 = isTrack2({ rawFacts, facts, text: readable.map(s => s.text).join('\n') })
  if (track2) {
    console.error(`Refusing: this looks like track 2 (${track2}). It needs a session, not a pipeline.`)
    process.exit(5)
  }

  // 4. Evidence floor. `draftProse` falls back to the raw sources when there are
  // no facts, so without this a total extraction failure still produced a
  // confident article. A thin row is a research task, not a draft.
  if (verified < MIN_VERIFIED_FACTS) {
    console.error(`Only ${verified} verified fact(s); need ${MIN_VERIFIED_FACTS}. Labelling needs-curator rather than drafting.`)
    process.exit(8)
  }

  // 5. Prose, from the verified facts.
  const { prose } = await draftProse({ name, facts, sources })
  const body = renderBody(prose)
  if (!body.trim()) {
    console.error('The model produced no usable prose. Nothing written.')
    process.exit(6)
  }

  // 6. Drop feature claims the prose does not witness. The lint warns on those
  // because a tag is a claim, and the honest fix is to withdraw the claim rather
  // than ship an entry whose frontmatter and prose disagree.
  if (Array.isArray(facts.features)) {
    const witnessed = dropUnwitnessedFeatures(facts.features, body)
    const removed = facts.features.filter(f => !witnessed.includes(f))
    if (removed.length) console.error(`  features dropped (unwitnessed): ${removed.join(', ')}`)
    if (witnessed.length) facts.features = witnessed
    else delete facts.features
  }

  // References come from the sources that actually loaded — never from a
  // homepage guess. A URL that failed to fetch is not evidence, and citing it
  // would attribute the entry to a page nobody read.
  const references = readable.map((s) => ({
    url: s.finalUrl,
    title: `${name} — ${new URL(s.finalUrl).hostname.replace(/^www\./, '')}`
  }))

  // 7. Assemble the file.
  const frontmatter = mergeFrontmatter({ name, homepage, facts, existing, references })
  const output = `---\n${frontmatter}\n---\n${body}\n`

  if (options.dryRun) {
    console.log(output)
    return
  }

  // 8. Validate a CANDIDATE first, then replace. Writing first and validating
  // after left a failing draft where the stub had been — and because a failed
  // draft is prose, the next run refused to retry it as "curated". The stub must
  // survive a failed run.
  writeFileSync(file, output)
  const problems = validate(file)
  if (problems.length) {
    if (existingRaw) writeFileSync(file, existingRaw)
    else if (existsSync(file)) rmSync(file)
    for (const p of problems) console.error(`  ✗ ${p}`)
    console.error('The draft failed validation; the previous file was restored.')
    process.exit(9)
  }

  console.log(`wrote content/languages/${options.slug}.md`)
  console.log(`  facts: ${Object.keys(facts).join(', ') || '(none)'}`)
  console.log(`  dropped: ${dropped.length}`)

  // 9. Spelling is REPORTED, not auto-accepted.
  //
  // An earlier version appended unknown words to `cspell-words.txt` with a
  // near-match typo guard. Both halves were wrong:
  //
  //   - the guard needs a real dictionary to compare against, and
  //     `cspell-words.txt` holds only coinages — it does not contain `function`,
  //     so a misspelling there has no neighbour to be caught by;
  //   - it edited a shared corpus file, and the workflow stages only the entry, so
  //     a draft that depended on the addition failed the PR's spelling gate.
  //
  // §6.5's direction is to report for the curator. A drafted entry mentioning a
  // project coinage is a normal outcome, and the reviewer's eye is the right
  // control — not a machine quietly teaching the dictionary new words.
  const unknown = unknownWordsIn(file)
  if (unknown.length) {
    console.log(`  spelling: ${unknown.length} unknown word(s) — add to cspell-words.txt if real: ${unknown.join(', ')}`)
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  main().catch((err) => {
    console.error(`draft failed: ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  })
}
