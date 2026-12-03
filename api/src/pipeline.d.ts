/**
 * Ambient declarations for the shared pipeline modules.
 *
 * `scripts/*.mjs` is plain JavaScript with no `.d.ts`, and it is shared with the
 * CLI scripts and the GitHub workflow. Rather than duplicate or convert it, the
 * surface the API actually uses is declared here — with the exact shapes those
 * functions return, so a signature change breaks the compile instead of failing
 * at runtime on a stranger's first submission.
 *
 * Keeping this narrow is deliberate: only what `api/src` imports is declared, so
 * a new dependency on the pipeline shows up as a missing-module error and has to
 * be thought about.
 */

declare module '*/scripts/parse-submission.mjs' {
  /** A raw model response, before validation. */
  export type RawProposal = Record<string, unknown>

  /** The eight required keys of the proposal shape. */
  export const PROPOSAL_KEYS: readonly string[]

  /** The literal skeleton the prompt asks the model to fill in. */
  export function responseSkeleton(): Record<string, unknown>

  /** The system prompt. */
  export function systemPrompt(): string

  /** The repair prompt for a response with missing keys. */
  export function repairPrompt(previous: unknown, missing: readonly string[]): string

  /** Which required keys are absent or invalid. */
  export function missingKeys(raw: unknown): string[]

  /** Call the model, with at most one repair attempt. */
  export function requestProposal(options: {
    system: string
    user: string
    call?: (system: string, user: string, extra?: unknown[]) => Promise<RawProposal>
  }): Promise<{ raw: RawProposal; repaired: boolean; missing: string[] }>

  /** Validate and reconcile a raw response into a proposal. */
  export function normalise(raw: unknown, corpus: unknown): import('../../api/src/service.js').Proposal
}

declare module '*/scripts/triage-report.mjs' {
  export function buildReport(
    proposal: unknown,
    options?: { confirmed?: boolean }
  ): import('../../api/src/service.js').Report
}

declare module '*/scripts/lib/triage-checks.mjs' {
  /** One row, tagged with the collection it lives in. */
  export interface CorpusEntry {
    collection: string
    slug: string
    name: string
    raw: string
  }

  /**
   * Corpus indexes used to resolve and check entries.
   *
   * `byName`/`bySlug`/`slugs` are languages-only (the new-entry duplicate check
   * depends on that); `byKey` covers all five collections for corrections and
   * expansions.
   */
  export interface Corpus {
    byName: Map<string, CorpusEntry>
    bySlug: Map<string, CorpusEntry>
    byKey: Map<string, CorpusEntry>
    slugs: Set<string>
    all: CorpusEntry[]
    collections: Map<string, Map<string, CorpusEntry>>
  }

  export function loadCorpus(): Corpus
  export function resolveEntry(corpus: Corpus, target: string): CorpusEntry | null
  export function checkCorrection(input: {
    entry: string | null
    field: string | null
    proposed: unknown
    sources: string[] | null
  }): { findings: import('../../api/src/service.js').Finding[]; currentValue: unknown }
  export function checkNewEntry(input: {
    name: string | null
    sources: string[] | null
    kind?: string
  }): { findings: import('../../api/src/service.js').Finding[]; slug: string | null }
  export function checkEnrich(input: {
    entry: string | null
    sources: string[] | null
    note?: string | null
  }): { findings: import('../../api/src/service.js').Finding[]; target: CorpusEntry | null }
  export function checkSources(
    sources: string[] | null,
    opts?: { named?: boolean }
  ): import('../../api/src/service.js').Finding[]
  export function verdictFor(
    findings: import('../../api/src/service.js').Finding[],
    opts?: { needsCurator?: boolean }
  ): string
}
