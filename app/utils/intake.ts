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
