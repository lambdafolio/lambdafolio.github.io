/**
 * GET /api/oauth/callback — finish the handoff.
 *
 * GitHub redirects the visitor's *browser* here after they authorise, so this is
 * a GET with a `code` and our sealed `state`. It must always end in a redirect
 * back to the site: a JSON body would leave the visitor staring at an API
 * response.
 *
 * Ordering is deliberate — verify the state first, then exchange the code, then
 * create the issue. A bad or expired state costs nothing; exchanging the code
 * spends GitHub's one-time token; creating the issue is the only side effect.
 */
import { app, type HttpRequest, type InvocationContext } from '@azure/functions'
import { oauthConfigured, openState } from '../oauth.js'
import { submitAsUser, BadRequest } from '../service.js'
import { messageOf } from '../http.js'

/** Where a failed handoff lands, with the reason in the query. */
const SITE = process.env.ALLOWED_ORIGIN ?? 'https://lambdafolio.github.io'

/** A redirect response. Azure Functions needs no body for a 302. */
function redirect(location: string): { status: number; headers: Record<string, string>; body: string } {
  return {
    status: 302,
    headers: {
      Location: location,
      // Never cache an OAuth callback: one of these carries a live issue URL and
      // the next one carries a one-time code.
      'Cache-Control': 'no-store'
    },
    body: ''
  }
}

/**
 * Build a site URL with a message, so the form can explain what happened.
 *
 * `returnTo` is a *path*, and it may already carry a query string — the visitor
 * arrived from `/suggest?entry=languages/koka&field=...`, and that context has to
 * survive the round trip. So the path is parsed and the message merged into its
 * params rather than concatenated with a second `?`, which would have produced
 * `/suggest?entry=…?error=…` and dropped both.
 */
function back(returnTo: string, params: Record<string, string>): string {
  let path = '/suggest'
  const query: Record<string, string> = {}

  // Carried context first (`entry`, `field`), then this attempt's message, so a
  // stale `?error=` from an earlier failure cannot overwrite the current one.
  if (returnTo.startsWith('/')) {
    const [pathname, search = ''] = returnTo.split('?')
    path = pathname || '/suggest'
    for (const [key, value] of new URLSearchParams(search)) query[key] = value
  }
  Object.assign(query, params)

  const merged = new URLSearchParams(query).toString()
  return `${SITE}${path}${merged ? `?${merged}` : ''}`
}

app.http('oauthCallback', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'oauth/callback',
  handler: async (request: HttpRequest, context: InvocationContext) => {
    if (!oauthConfigured()) {
      return redirect(back('/suggest', { error: 'Sign-in submission is not enabled.' }))
    }

    const code = request.query.get('code') ?? ''
    const state = request.query.get('state') ?? ''

    // The visitor pressing "Cancel" on GitHub's authorize page comes back with
    // `error=access_denied` and no code. That is a normal outcome, not a failure
    // to log.
    if (!code) {
      return redirect(back('/suggest', {
        error: request.query.get('error_description') ?? 'Sign-in was cancelled.'
      }))
    }

    const sealed = openState(state)
    if (!sealed) {
      // Tampered, truncated, or older than 15 minutes. The text is gone with it,
      // which is the cost of storing nothing; the page tells the visitor to
      // re-submit rather than pretending otherwise.
      return redirect(back('/suggest', {
        error: 'That sign-in link expired. Your text is still in the form — press Send again.'
      }))
    }

    try {
      const { issue } = await submitAsUser({ text: sealed.text, code })
      // Only the issue *number* travels back. The page builds the link from it.
      // An earlier revision passed the HTML URL as a parameter, and the page
      // rendered it into an `href` — which made `?url=javascript:…` a script
      // execution primitive on the site origin.
      return redirect(back(sealed.returnTo, { issue: String(issue.number) }))
    } catch (err) {
      // A 409 carries the echo: the request was well-formed but refused
      // (duplicate, needs-info). Surfacing it beats a bare "try again", because
      // the message says exactly what to change.
      if (err instanceof BadRequest && err.status === 409) {
        return redirect(back(sealed.returnTo, { echo: err.message }))
      }
      // 403 is the permission case: the visitor's token cannot open an issue here
      // (see createIssue). The message already points at the fallback.
      context.error?.('oauth callback failed:', err)
      return redirect(back(sealed.returnTo, { error: messageOf(err) }))
    }
  }
})
