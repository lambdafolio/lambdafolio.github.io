/**
 * Fetch a list of URLs through the public-destination policy and save the text.
 *
 * This is the `research` job in `.github/workflows/draft-entry.yml`: it is the only
 * code in the pipeline that connects to a submitter-controlled host, and it runs in
 * a job with `contents: read` and no decrypted secrets.
 *
 * Splitting fetch from draft is deliberate. `fetchText` validates the first hop and
 * every redirect, but Node's `fetch` resolves DNS itself, so a rebinding window
 * remains between our check and its connection. Isolation is what makes that
 * window uninteresting: the job that could be tricked has nothing worth taking.
 *
 * Usage:
 *   node scripts/lib/fetch-sources.mjs --in urls.txt --out sources.json
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fetchText } from './fetch-text.mjs'

function args(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--in') out.input = argv[++i]
    else if (argv[i] === '--out') out.output = argv[++i]
  }
  return out
}

async function main() {
  const options = args(process.argv.slice(2))
  if (!options.input || !options.output) {
    console.error('usage: node scripts/lib/fetch-sources.mjs --in <urls.txt> --out <sources.json>')
    process.exit(2)
  }

  const urls = readFileSync(options.input, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    // Deduplicate before the cap so five repeats of one URL do not crowd out the
    // others.
    .filter((u, i, all) => all.indexOf(u) === i)

  if (urls.length === 0) {
    console.error('no URLs to fetch')
    process.exit(3)
  }

  const results = []
  for (const url of urls) {
    const outcome = await fetchText(url)
    if (outcome.ok) {
      console.error(`  ✓ ${url} — ${outcome.text.length} chars${outcome.truncated ? ' (truncated)' : ''}`)
    } else {
      console.error(`  ✗ ${url} — ${outcome.reason}${outcome.definitive ? '' : ' (inconclusive)'}`)
    }
    results.push(outcome)
  }

  writeFileSync(options.output, JSON.stringify(results, null, 2))

  const readable = results.filter(r => r.ok).length
  if (readable === 0) {
    console.error('no source could be read')
    process.exit(4)
  }
  console.error(`readable: ${readable}/${results.length}`)
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  main().catch((err) => {
    console.error(`fetch failed: ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  })
}
