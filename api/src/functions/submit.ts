/**
 * POST /api/submit — start the OAuth handoff for a suggestion.
 *
 * This is the *only* entry point that leads to an issue authored by the
 * submitter, and it deliberately does nothing but redirect. Two reasons:
 *
 *   1. A redirect is the one response shape every browser handles without any
 *      client-side JavaScript, so this works even if the app's bundle fails.
 *   2. The parse is not run here. Doing it before the redirect would spend a
 *      model call on every submission *before* we know the visitor will authorise,
 *      and `api/parse` already exists for the "show me the echo first" case.
 *
 * The submission is sealed into the OAuth `state` parameter (see oauth.ts), so
 * nothing is stored between this call and the callback.
 */
import { app, type HttpRequest, type InvocationContext } from '@azure/functions'
import { authorizeUrl, oauthConfigured } from '../oauth.js'
import { looksLikeBot } from '../service.js'
import { checkRateLimit } from '../rate-limit.js'
import { clientIp, messageOf, respond, statusOf } from '../http.js'

/** Same ceiling as every other route. The form caps at 2000 too. */
const MAX_CHARS = 2000

/** Only same-origin returns are honoured, so `returnTo` cannot be used as an open redirect. */
const SITE = process.env.ALLOWED_ORIGIN ?? 'https://lambdafolio.github.io'

app.http('submit', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'submit',
  handler: async (request: HttpRequest, context: InvocationContext) => {
    if (!oauthConfigured()) {
      // 501, not 500: the deployment is fine, the feature is simply not enabled.
      return respond(501, {
        error: 'Sign-in submission is not enabled on this deployment.',
        fallback: `${SITE}/suggest`
      })
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null

    if (looksLikeBot(body)) {
      // 200 with a generic message: a bot learns nothing about which check it
      // failed, and a real visitor never sees this because the field is hidden.
      return respond(200, { error: 'That request looked automated. Reload and try again.' })
    }

    const text = String(body?.text ?? '').trim()

    if (!text) return respond(400, { error: 'Write something first — a name, a link, or one sentence.' })
    if (text.length > MAX_CHARS) {
      return respond(400, { error: `That is ${text.length} characters; the limit is ${MAX_CHARS}.` })
    }

    // Bucketed with `confirm`, because this is the expensive path: it spends a
    // model call on the callback and creates a real issue.
    const limit = await checkRateLimit(clientIp(request), 'confirm')
    if (!limit.allowed) {
      context.warn?.('rate limited submit')
      return respond(429, { error: 'Too many submissions. Try again later.' })
    }

    // `returnTo` is always this site. Accepting one from the request would make
    // the callback an open redirect, and there is nothing a visitor gains from
    // choosing it.
    const returnTo = String(body?.returnTo ?? '')
    const safeReturn = returnTo.startsWith('/') ? returnTo : '/suggest'

    try {
      return respond(200, { url: authorizeUrl({ text, returnTo: safeReturn }) })
    } catch (err) {
      context.error?.('submit failed:', err)
      return respond(statusOf(err), { error: messageOf(err) })
    }
  }
})
