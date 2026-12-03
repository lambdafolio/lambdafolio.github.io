/**
 * Turn a parsed proposal into a verdict, a comment, and a label set.
 *
 * This is the deterministic half of triage (plan §5.2 step 1). It reads the JSON
 * that `scripts/parse-submission.mjs` wrote, re-runs every check against the real
 * corpus, and emits a single JSON object the workflow can consume:
 *
 *   { verdict, labels[], comment, findings[] }
 *
 * Everything here is testable in isolation — no network, no model, no GitHub —
 * which is the point: the rule that decides whether a stranger's request becomes
 * a row should be readable and runnable from a shell.
 *
 * Usage:
 *   node scripts/triage-report.mjs --proposal proposal.json --out verdict.json
 *   node scripts/triage-report.mjs --proposal proposal.json      # prints
 */
import { readFileSync, writeFileSync } from 'node:fs'
import {
  checkCorrection, checkNewEntry, checkEnrich, verdictFor, loadCorpus, resolveEntry
} from './lib/triage-checks.mjs'
import { needsSlugOverride } from './lib/slugify.mjs'

/**
 * Labels for a verdict.
 *
 * Two kinds, deliberately separated:
 *   - state: exactly one of confirm-needed / needs-info / needs-curator /
 *     duplicate / declined. This is what the intake skill dispatches on.
 *   - provenance: leads-only / has-primary-source, plus slug-override-needed.
 *     These describe *cost*, not state — a lead is still workable.
 *
 * NOTE ON `confirm-needed`. A clean check does NOT yield `queued`: the one-box
 * intake traded required fields for a confirmation round-trip, so a parse that
 * passes every check still waits for the submitter to say "yes". The bot's echo
 * is a proposal, and `queued` means a human agreed with it. That distinction is
 * the whole safety argument for accepting a bare name as a submission.
 *
 * Provenance labels are attached only to `confirm-needed`. On a duplicate or a
 * needs-curator row they read as "this is actionable, just expensive", which is
 * the opposite of the state label sitting next to them.
 */
function labelsFor(verdict, findings, extra = []) {
  const labels = [verdict]
  // `digest` applies to every state, unlike the cost labels: a request built on
  // an index needs disambiguation whatever else is wrong with it, and the label
  // is what tells the curator "this one is a list, not a source".
  if (findings.some(f => f.code === 'digest')) labels.push('digest')
  if (verdict === 'confirm-needed') {
    for (const code of ['leads-only', 'has-primary-source']) {
      if (findings.some(f => f.code === code)) labels.push(code)
    }
  }
  // `enrich` is a route, not a state: it tells the intake skill to expand an
  // existing row instead of creating one. It rides alongside whichever state
  // label applies, so `queued` still means "a human agreed".
  if (findings.some(f => f.code === 'stub-row' || f.code === 'has-article')) {
    labels.push('enrich')
  }
  labels.push(...extra)
  return [...new Set(labels)]
}

/**
 * Map a deterministic verdict to an intake state.
 *
 * `verdictFor` answers "is this proposal well-formed", which is not the same
 * question as "may it be worked on". A well-formed proposal is `confirm-needed`
 * until the submitter agrees with the echo; only the confirmation reply
 * promotes it to `queued` (see scripts/confirm-submission.mjs).
 *
 * A proposal that arrives **already confirmed** skips that wait: the site form
 * asked the visitor first, before the issue existed. Passing `confirmed` here is
 * what lets the echo say "this is queued" instead of asking for a reply that has
 * already happened.
 */
function stateFor(verdict, confirmed) {
  if (verdict !== 'queued') return verdict
  return confirmed ? 'queued' : 'confirm-needed'
}

/**
 * Build the verdict, labels and comment for one proposal.
 *
 * `options.confirmed` marks a submission whose author agreed with the reading
 * *before* the issue existed — the OAuth path in `api/src/service.ts`. It is off
 * by default so the issue-template path, where the echo is the first thing the
 * submitter sees, keeps asking for a confirmation it genuinely needs.
 */
function buildReport(proposal, options = {}) {
  const confirmed = options.confirmed === true
  const corpus = loadCorpus()

  // `declined` is reserved for "this is not a language". It is a curator
  // judgement, not something a parser or a checklist can reach — so it is never
  // produced here. The workflow labels it by hand, or the skill does.
  if (proposal.kind === 'unclear') {
    return {
      verdict: 'needs-info',
      state: 'needs-info',
      labels: ['needs-info'],
      findings: [],
      comment: [
        "I could not tell what this is asking for, so I have not guessed.",
        '',
        'Any of these works:',
        '- a language name — `Kitten`',
        '- a link to its site or specification — `https://kittenlang.org`',
        '- a correction naming the field — `c++ has no gc`',
        '',
        'Reply with one of those and I will re-read it.'
      ].join('\n')
    }
  }

  if (proposal.kind === 'correction') {
    const resolved = proposal.entry ? resolveEntry(corpus, proposal.entry) : null
    if (!resolved) {
      return {
        verdict: 'needs-info',
        state: 'needs-info',
        labels: ['needs-info'],
        findings: [],
        comment: [
          'I read this as a correction, but I could not match it to an entry.',
          '',
          proposal.entry
            ? `\`${proposal.entry}\` is not a row I can find.`
            : 'I could not find which language you mean.',
          '',
          'Name the language as it appears on the site and I will try again — or, if it is not here yet, describe it as a new entry.'
        ].join('\n')
      }
    }

    const { findings, currentValue } = checkCorrection({
      entry: proposal.entry,
      field: proposal.field,
      proposed: proposal.proposed,
      sources: proposal.sources
    })

    // A `#` in a proposed *name* has no generic slug rule, so adding the override
    // is a schema decision — label it rather than deriving something wrong.
    const slugWarning = proposal.field === 'name' && typeof proposal.proposed === 'string'
      ? needsSlugOverride(proposal.proposed)
      : false
    const verdict = verdictFor(findings, { needsCurator: slugWarning })
    const state = stateFor(verdict, confirmed)
    const extra = slugWarning ? ['slug-override-needed'] : []

    return {
      verdict,
      state,
      labels: labelsFor(state, findings, extra),
      findings,
      // The value triage observed. The apply step compares against this before
      // writing, and refuses if the entry moved (SKILL.md write guards) — without
      // a recorded baseline that guard is unenforceable. `undefined` here means
      // the field was absent, which is itself the baseline: adding a first value
      // is a change, not a no-op.
      baseline: { field: proposal.field, value: currentValue ?? null },
      comment: renderCorrectionEcho(proposal, findings, resolved, state, confirmed)
    }
  }

  // An expansion of an existing row. This is the intent that `duplicate` used to
  // swallow: "this stub needs filling out" carries no field and no value, so it
  // could not be a correction, and naming an existing language made it a
  // duplicate. It creates the same kind of queued issue as a new entry — the
  // thread is still the audit trail — but carries the `enrich` label so the queue
  // consumer expands a row instead of scaffolding one.
  if (proposal.kind === 'enrich') {
    const { findings, target } = checkEnrich({
      entry: proposal.entry,
      sources: proposal.sources,
      note: proposal.rationale
    })

    if (!target) {
      const verdict = verdictFor(findings)
      const state = stateFor(verdict, confirmed)
      return {
        verdict,
        state,
        labels: labelsFor(state, findings),
        findings,
        comment: renderEnrichEcho(proposal, findings, null, state, confirmed)
      }
    }

    const verdict = verdictFor(findings)
    const state = stateFor(verdict, confirmed)
    return {
      verdict,
      state,
      labels: labelsFor(state, findings),
      findings,
      comment: renderEnrichEcho(proposal, findings, target, state, confirmed)
    }
  }

  // New entry.
  const { findings, slug } = checkNewEntry({
    name: proposal.name,
    sources: proposal.sources
  })
  const slugWarning = proposal.name ? needsSlugOverride(proposal.name) : false
  const verdict = verdictFor(findings)
  const state = stateFor(verdict, confirmed)
  const extra = slugWarning ? ['slug-override-needed'] : []

  return {
    verdict,
    state,
    labels: labelsFor(state, findings, extra),
    findings,
    comment: renderNewEntryEcho(proposal, findings, slug, state, confirmed)
  }
}

function renderChecks(findings) {
  if (!findings.length) return []
  const icon = { error: '✗', warning: '!', info: '✓' }
  return ['', '**Checks**', ...findings.map(f => `- ${icon[f.severity] ?? '·'} ${f.message}`)]
}

/**
 * The closing instruction, chosen from the state rather than the findings.
 *
 * It has to agree with the label: telling a submitter "reply yes to queue it" on
 * an issue labelled `needs-curator` is a promise the pipeline cannot keep.
 *
 * `queued` only reaches here when the submission arrived already confirmed — the
 * site form asked before the issue existed. Telling that author to reply "yes"
 * asked them to confirm what they had just confirmed, which is the round trip
 * this line exists to avoid.
 */
function closingLine(state) {
  if (state === 'queued') {
    return 'Queued — you confirmed this before the issue was opened, so nothing further is needed. Reply if the reading is wrong and I will re-read it.'
  }
  if (state === 'confirm-needed') {
    return 'Reply **yes** to queue it, or correct me in a sentence. Nothing is applied until you confirm.'
  }
  if (state === 'needs-info') {
    return 'I cannot queue this as written. Reply with what is missing above and I will re-read it.'
  }
  if (state === 'needs-curator') {
    return 'This needs a curator decision, so it will not be auto-queued. Leave a note if you have more detail; a curator will pick it up.'
  }
  if (state === 'duplicate') {
    return 'This already exists, so there is nothing to queue. If the row is thin, ask for it to be filled out — that is a different request, and it can be queued. If a fact on the row is wrong, name the field and I will re-read it.'
  }
  return 'Nothing further is needed from you.'
}

/**
 * The opening line of the echo.
 *
 * It asks for confirmation only when confirmation is actionable. On `duplicate`
 * and `needs-curator` the pipeline will not queue the request whatever the
 * submitter replies, so ending the sentence with "Is that right?" invites a
 * reply that changes nothing — and the closing line then has to say so, which
 * reads as a contradiction.
 */
function openingLine(kind, state, resolved) {
  const actionable = state === 'confirm-needed' || state === 'needs-info'
  const q = actionable ? ' Is that right?' : ''
  const href = resolved ? `/${resolved.collection ?? 'languages'}/${resolved.slug}` : null
  if (kind === 'correction' && resolved) {
    return `I read this as a **correction** to [${resolved.name}](${href}).${q}`
  }
  if (kind === 'enrich') {
    // An expansion that failed to resolve is still an expansion. Falling through
    // to the new-entry sentence said "I read this as a request for a new entry"
    // next to "No entry matches …", which is self-contradicting.
    return resolved
      ? `I read this as a request to **expand** [${resolved.name}](${href}).${q}`
      : `I read this as a request to **expand an existing entry**.${q}`
  }
  return `I read this as a request for a **new entry**.${q}`
}

function renderCorrectionEcho(proposal, findings, resolved, state, confirmed = false) {
  const lines = [openingLine('correction', state, resolved), '']
  if (proposal.field) lines.push(`- **Field** — \`${proposal.field}\``)
  if (proposal.proposed != null) {
    const shown = Array.isArray(proposal.proposed) ? proposal.proposed : [proposal.proposed]
    lines.push(`- **Proposed** — ${shown.map(v => `\`${v}\``).join(', ')}`)
  }
  if (proposal.sources?.length) {
    lines.push(`- **Source** — ${proposal.sources.join(' ')}`)
  }

  lines.push(...renderChecks(findings))
  lines.push('', closingLine(state))
  return lines.join('\n')
}

function renderNewEntryEcho(proposal, findings, slug, state, confirmed = false) {
  const lines = [openingLine('new-entry', state, null), '']
  if (proposal.name) lines.push(`- **Language** — ${proposal.name}`)
  if (slug) lines.push(`- **Row would live at** — \`/languages/${slug}\``)
  if (proposal.aliases?.length) lines.push(`- **Also known as** — ${proposal.aliases.join(', ')}`)
  if (proposal.sources?.length) lines.push(`- **Source** — ${proposal.sources.join(' ')}`)

  lines.push(...renderChecks(findings))
  lines.push('', closingLine(state))
  return lines.join('\n')
}

/**
 * The echo for an expansion: which row, where it lives, and what to read from.
 *
 * It names the row's *current* state ("currently a stub" / "already has an
 * article") because that is the one thing the submitter cannot see from their own
 * request, and it is the difference between "fill this in" and "go deeper".
 */
function renderEnrichEcho(proposal, findings, target, state, confirmed = false) {
  const lines = [openingLine('enrich', state, target), '']
  if (target) lines.push(`- **Entry** — \`/${target.collection ?? 'languages'}/${target.slug}\``)
  else if (proposal.entry) lines.push(`- **Entry** — \`${proposal.entry}\``)
  if (proposal.sources?.length) lines.push(`- **Source** — ${proposal.sources.join(' ')}`)

  lines.push(...renderChecks(findings))
  lines.push('', closingLine(state))
  return lines.join('\n')
}

// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2)
  const get = flag => {
    const i = args.indexOf(flag)
    return i === -1 ? null : args[i + 1]
  }
  const inPath = get('--proposal')
  if (!inPath) {
    console.error('usage: node scripts/triage-report.mjs --proposal <file.json> [--out <file.json>]')
    process.exit(2)
  }

  const proposal = JSON.parse(readFileSync(inPath, 'utf8'))
  const report = buildReport(proposal)
  const json = JSON.stringify(report, null, 2)

  const outPath = get('--out')
  if (outPath) {
    writeFileSync(outPath, json)
  } else {
    console.log(json)
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  main()
}

export { buildReport }
