/**
 * POST /api/parse — text in, proposed reading out. Creates nothing.
 *
 * Kept separate from `/api/confirm` so the visitor can see what was understood
 * and disagree before anything is written to GitHub. A single endpoint that
 * created on first call would make the echo decorative.
 *
 * Protection: a generous rate limit (a parse is cheap and the visitor may
 * iterate on their wording) plus a honeypot. No captcha — see
 * api/src/rate-limit.mjs for why that choice was made.
 */
import { app, type HttpRequest, type InvocationContext } from '@azure/functions'
import { parse, looksLikeBot } from '../service.js'
import { checkRateLimit } from '../rate-limit.js'
import { respond, clientIp, messageOf, statusOf } from '../http.js'

app.http('parse', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'parse',
  handler: async (request: HttpRequest, context: InvocationContext) => {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null

    if (looksLikeBot(body)) {
      // 200 with a generic message: a bot learns nothing about which check it
      // failed, and a real visitor never sees this because the field is hidden.
      return respond(200, { error: 'That request looked automated. Reload and try again.' })
    }

    const ip = clientIp(request)
    const limit = await checkRateLimit(ip, 'parse')
    if (!limit.allowed) {
      context.warn?.(`rate limited ${ip} on parse`)
      return respond(429, { error: 'Too many attempts. Try again in a few minutes.' })
    }

    try {
      return respond(200, await parse(body))
    } catch (err) {
      return respond(statusOf(err), { error: messageOf(err) })
    }
  }
})
