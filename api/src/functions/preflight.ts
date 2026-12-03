/**
 * OPTIONS for every route the browser POSTs to — CORS preflight.
 *
 * A POST with `Content-Type: application/json` is not a "simple" request, so the
 * browser sends a preflight first. The platform's CORS setting answers it on the
 * hosted app, but not under `func start`, and a preflight that 404s looks
 * exactly like a network failure in devtools. Answering it explicitly means the
 * code behaves the same in both places.
 *
 * `submit` is listed because the site calls it directly; omitting it worked in
 * production (the platform answered instead) but hid a 404 locally, which is the
 * specific confusion this file exists to prevent. `/api/oauth/callback` is not
 * here: it is a browser *navigation* (GET), never a fetch, so it never
 * preflights.
 */
import { app, type HttpRequest, type InvocationContext } from '@azure/functions'
import { preflight } from '../http.js'

for (const route of ['parse', 'confirm', 'submit']) {
  app.http(`${route}-preflight`, {
    methods: ['OPTIONS'],
    authLevel: 'anonymous',
    route,
    handler: async () => preflight()
  })
}
