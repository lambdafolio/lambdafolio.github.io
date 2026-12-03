/**
 * Client for the intake Function App's sign-in submission path.
 *
 * The site is static, so this is a browser-to-function call. It exists for one
 * flow only: hand the visitor to GitHub's authorise screen and come back with an
 * issue authored by *them*.
 *
 *   POST /api/submit   { text } -> { url }   start the handoff
 *   (GitHub authorise)                        the account gate
 *   GET  /api/oauth/callback                   function creates the issue
 *   /suggest?issue=N                           the visitor lands back here
 *
 * The alternative — the bot-authored `/api/confirm` — is deliberately not used
 * here. It drops the account requirement, because the service becomes the author,
 * and `triage.yml` then ignores every reply from the real submitter (it accepts a
 * confirmation only from `issue.user.login`).
 */

/** The configured base URL, without a trailing slash. Empty disables the API path. */
export function intakeBase(): string {
  const config = useRuntimeConfig()
  return String(config.public.intakeBase ?? '').replace(/\/$/, '')
}

/** Whether the sign-in path is usable in this build. */
export function intakeAvailable(): boolean {
  return intakeBase().length > 0
}

export class IntakeError extends Error {
  readonly status: number

  constructor(message: string, status = 0) {
    super(message)
    this.status = status
  }
}

/** The server's reading of a submission, as `/api/parse` returns it. */
export interface Preview {
  /** `queued` when the request is well-formed; anything else is a refusal. */
  verdict: string
  state: string
  /** The same prose the issue body will carry. */
  comment: string
  findings: Array<{ code: string; severity: string; message: string }>
}

/**
 * Ask what the submission means, without authorising anything.
 *
 * `/api/parse` is side-effect free, so this is safe to call before the visitor
 * commits. It exists because the echo used to be visible only *after* the OAuth
 * redirect: the visitor confirmed on GitHub, then met a reading they had never
 * seen, often one that disagreed with them. Showing the reading first turns
 * confirmation into an informed act instead of a leap.
 *
 * A refusal (`duplicate`, `needs-info`) is a successful preview, not an error —
 * the caller renders the comment either way.
 */
export async function previewSuggestion(text: string): Promise<Preview> {
  const base = intakeBase()
  if (!base) throw new IntakeError('Sign-in submission is not configured for this build.')

  let response: Response
  try {
    response = await fetch(`${base}/api/parse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // `preview` makes the server render the reading as it will appear once
      // filed — no "reply yes", because the next step authorises rather than
      // replies. Without it the page showed one closing line and the issue
      // carried another.
      body: JSON.stringify({ text, preview: true })
    })
  } catch {
    throw new IntakeError('Could not reach the suggestion service.', 0)
  }

  const payload = await response.json().catch(() => null) as Record<string, unknown> | null

  if (!response.ok) {
    const message = typeof payload?.error === 'string'
      ? payload.error
      : 'The suggestion service could not read that.'
    throw new IntakeError(message, response.status)
  }

  const echo = (payload?.echo ?? {}) as Record<string, unknown>
  const findings = Array.isArray(echo.findings)
    ? (echo.findings as Preview['findings']).filter(f => f && typeof f.message === 'string')
    : []
  const comment = typeof echo.comment === 'string' ? echo.comment : ''

  if (!comment) throw new IntakeError('The suggestion service returned no reading.', 0)

  return {
    verdict: typeof echo.verdict === 'string' ? echo.verdict : 'unknown',
    state: typeof echo.state === 'string' ? echo.state : 'unknown',
    comment,
    findings
  }
}

/**
 * Ask the function for a GitHub authorise URL, then navigate to it.
 *
 * Navigation is assigned rather than opened so it is not a popup: this is a
 * top-level redirect the visitor asked for, and the browser back button returns
 * them to the form with the draft intact.
 *
 * `trap` carries the honeypot field's value. It is always empty for a person, and
 * the function refuses anything else — enforced server-side, because a script can
 * call the endpoint directly and skip this module entirely.
 *
 * `returnTo` is the path the callback sends them back to. The server only honours
 * paths beginning with `/`, so an absolute URL cannot be smuggled in.
 */
export async function startGithubSubmit(
  text: string,
  returnTo = '/suggest',
  trap = ''
): Promise<void> {
  const base = intakeBase()
  if (!base) throw new IntakeError('Sign-in submission is not configured for this build.')

  let response: Response
  try {
    response = await fetch(`${base}/api/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, returnTo, website: trap })
    })
  } catch {
    // DNS, TLS, CORS or offline — indistinguishable from here and fixed the same
    // way: the caller offers the prefilled-issue link.
    throw new IntakeError('Could not reach the suggestion service.', 0)
  }

  const payload = await response.json().catch(() => null) as Record<string, unknown> | null

  // A 501 is a deliberate deployment state, not a failure: the App's OAuth client
  // is not configured, so the page falls back to the prefilled-issue flow.
  if (response.status === 501) {
    throw new IntakeError('Sign-in submission is not enabled yet.', 501)
  }

  if (!response.ok || typeof payload?.url !== 'string') {
    const message = typeof payload?.error === 'string'
      ? payload.error
      : 'The suggestion service refused that request.'
    throw new IntakeError(message, response.status)
  }

  window.location.assign(payload.url)
}

/**
 * The GitHub issue URL for a submission — the fallback path.
 *
 * `suggest.md` must stay a *legacy Markdown* template for `?body=` to work: an
 * issue *form* (`.yml`) accepts only template/title/labels/assignees and would
 * silently drop the text.
 */
export function githubIssueUrl(text: string, repo = 'lambdafolio/lambdafolio.github.io'): string {
  const title = text.trim().split('\n')[0]?.slice(0, 72) ?? ''
  const params = new URLSearchParams({
    template: 'suggest.md',
    title: title ? `suggestion: ${title}` : 'suggestion:',
    labels: 'suggestion',
    body: text.trim()
  })
  return `https://github.com/${repo}/issues/new?${params.toString()}`
}

/** A stable draft key, so a round trip through GitHub never loses the text. */
export function draftKey(context?: string): string {
  return `lambdafolio:suggest:${context ?? 'new'}`
}
