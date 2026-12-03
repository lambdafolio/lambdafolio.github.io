/**
 * POST /api/confirm — text plus a human "yes" in, a created issue out.
 *
 * The visitor has already seen the echo from `/api/parse`. This is the only
 * route with a side effect, and the only one that needs the GitHub credential.
 *
 * It re-parses rather than trusting a proposal echoed back by the browser: the
 * values written to GitHub must be the ones this service derived, not ones a
 * client could have edited.
 *
 * Protection is stricter than `/api/parse` — 5 per IP per hour, against 20 —
 * because every allowed call here creates a real issue. See
 * api/src/rate-limit.mjs.
 */
import { app, type HttpRequest, type InvocationContext } from '@azure/functions'
import { confirm, looksLikeBot } from '../service.js'
import { checkRateLimit } from '../rate-limit.js'
import { respond, clientIp, messageOf, statusOf } from '../http.js'

app.http('confirm', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'confirm',
  handler: async (request: HttpRequest, context: InvocationContext) => {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null

    if (body?.confirmed !== true) {
      return respond(400, { error: 'Send the request with `confirmed: true` once you have read the echo.' })
    }

    if (looksLikeBot(body)) {
      return respond(200, { created: false, error: 'That request looked automated. Reload and try again.' })
    }

    const ip = clientIp(request)
    const limit = await checkRateLimit(ip, 'confirm')
    if (!limit.allowed) {
      context.warn?.(`rate limited ${ip} on confirm`)
      return respond(429, { error: 'Too many submissions. Try again later.' })
    }

    try {
      return respond(200, await confirm(body))
    } catch (err) {
      context.error?.('confirm failed:', err)
      return respond(statusOf(err), { error: messageOf(err) })
    }
  }
})
