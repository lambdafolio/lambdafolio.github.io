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
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './lib/taxonomy-vocab.mjs'
import { fetchText } from './lib/fetch-text.mjs'
import { extractFacts, draftProse, renderBody, dropUnwitnessedFeatures } from './lib/draft-pipeline.mjs'
import { extendDictionary } from './lib/spell-extend.mjs'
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
    else if (a === '--issue') out.issue = argv[++i]
  }
  return out
}

/** Read the frontmatter of an existing entry, as `field -> raw line`. */
function readExisting(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { fields: new Map(), body: raw }
  const fields = new Map()
  for (const line of match[1].split('\n')) {
    const m = line.match(/^([a-z_]+):\s*(.*)$/)
    if (m) fields.set(m[1], m[2])
  }
  return { fields, body: match[2] ?? '' }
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
 * Existing values win. That is the whole guard: a pipeline run must not silently
 * replace a fact a curator chose, and "the model is confident" is not evidence.
 */
function mergeFrontmatter({ name, slug, homepage, facts, existing }) {
  const merged = new Map()

  // Identity fields are always ours to set: they come from the request, not the
  // model. Each map value is a complete `key: value` line — storing the bare
  // scalar here produced a frontmatter block with three unlabelled strings, which
  // the linter read as an invalid document rather than as `title`/`name`.
  merged.set('title', `title: ${yamlScalar(name)}`)
  merged.set('name', `name: ${yamlScalar(name)}`)
  if (homepage) merged.set('homepage', `homepage: ${yamlScalar(homepage)}`)

  for (const [field, value] of Object.entries(facts)) {
    if (!WRITABLE.has(field)) continue
    if (existing.fields.has(field)) continue // curator's value wins
    const rendered = renderField(field, value)
    if (rendered) merged.set(field, rendered)
  }

  // `references` must exist for a prose entry (the lint fails otherwise), and the
  // homepage counts as one when it is the official site.
  if (homepage && !existing.fields.has('references')) {
    merged.set('references', `references:\n  - url: ${yamlScalar(homepage)}\n    title: ${yamlScalar(`${name} — official site`)}`)
  }

  return FIELD_ORDER
    .filter(f => merged.has(f))
    .map(f => merged.get(f))
    .join('\n')
}

/**
 * Whether a subject is track 2: the cases §7 keeps out of the pipeline.
 *
 * The check is deliberately blunt — it errs toward refusing, because a false
 * refusal costs a session, and a false acceptance risks a fabricated entry.
 */
export function isTrack2({ facts, text }) {
  const paradigms = facts.paradigms ?? []
  if (paradigms.includes('visual')) return 'visual paradigm'

  const body = String(text ?? '').toLowerCase()
  if (/\b(glyph|glyphs|punch ?card|tape|pixels?|diagram notation)\b/.test(body)) return 'graphical notation'

  const year = Number(facts.year)
  if (Number.isInteger(year) && year < 1900) return 'pre-1900 subject'

  return null
}

async function main() {
  const options = args(process.argv.slice(2))
  if (!options.slug && options.name) options.slug = slugify(options.name)
  if (!options.slug) {
    console.error('usage: node scripts/draft-entry.mjs --slug <slug> --source <url> [--source <url>] [--dry-run]')
    process.exit(2)
  }
  if (options.sources.length === 0) {
    console.error('At least one --source is required; the pipeline does not draft from memory.')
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

  // 1. Fetch once; both stages read the same text (§6.4).
  const sources = []
  for (const url of options.sources) {
    const outcome = await fetchText(url)
    if (outcome.ok) {
      console.error(`  ✓ ${url} — ${outcome.text.length} chars${outcome.truncated ? ' (truncated)' : ''}`)
    } else {
      console.error(`  ✗ ${url} — ${outcome.reason}${outcome.definitive ? '' : ' (inconclusive)'}`)
    }
    sources.push(outcome)
  }

  const readable = sources.filter(s => s.ok)
  if (readable.length === 0) {
    // Every source failed. Drafting now would mean drafting from memory.
    console.error('No source could be read. Refusing to draft without evidence.')
    process.exit(4)
  }

  // 2. Facts, quote-verified.
  const { facts, dropped } = await extractFacts({ name, sources })
  for (const d of dropped) console.error(`  - dropped ${d.field}: ${d.reason}`)
  const verified = Object.keys(facts).length
  console.error(`  facts verified: ${verified}`)

  // 3. Refuse the subjects the pipeline is worse at (§7).
  const track2 = isTrack2({ facts, text: readable.map(s => s.text).join('\n') })
  if (track2) {
    console.error(`Refusing: this looks like track 2 (${track2}). It needs a session, not a pipeline.`)
    process.exit(5)
  }

  // 4. Prose, from the verified facts.
  const { prose } = await draftProse({ name, facts, sources })
  const body = renderBody(prose)
  if (!body.trim()) {
    console.error('The model produced no usable prose. Nothing written.')
    process.exit(6)
  }

  // 5. Drop feature claims the prose does not witness. The lint warns on those
  // because a tag is a claim, and the honest fix is to withdraw the claim rather
  // than ship an entry whose frontmatter and prose disagree.
  if (Array.isArray(facts.features)) {
    const witnessed = dropUnwitnessedFeatures(facts.features, body)
    const removed = facts.features.filter(f => !witnessed.includes(f))
    if (removed.length) console.error(`  features dropped (unwitnessed): ${removed.join(', ')}`)
    if (witnessed.length) facts.features = witnessed
    else delete facts.features
  }

  // 5. Assemble the file.
  const frontmatter = mergeFrontmatter({ name, slug: options.slug, homepage, facts, existing })
  const output = `---\n${frontmatter}\n---\n${body}\n`

  if (options.dryRun) {
    console.log(output)
    return
  }

  writeFileSync(file, output)
  console.log(`wrote content/languages/${options.slug}.md`)
  console.log(`  facts: ${Object.keys(facts).join(', ') || '(none)'}`)
  console.log(`  dropped: ${dropped.length}`)

  // 6. Spelling. A drafted entry introduces project vocabulary (`vstd`,
  // `verusfmt`) that no general dictionary carries, and `lint:spelling` is a PR
  // gate — so the dictionary is extended rather than the gate loosened. A word
  // within one edit of a real one is treated as a typo and fails the run: adding
  // it would silence the lint for every future entry too.
  const spelling = extendDictionary(file)
  if (spelling.added.length) console.log(`  spelling: added ${spelling.added.join(', ')}`)
  if (spelling.typos.length) {
    for (const t of spelling.typos) {
      console.error(`  ✗ likely typo: "${t.word}" (did you mean "${t.near}"?)`)
    }
    console.error('The draft contains a misspelling. Fix the prose; the dictionary is not the place for it.')
    process.exit(7)
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  main().catch((err) => {
    console.error(`draft failed: ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  })
}
