/**
 * OPTIONS /api/parse and /api/confirm — CORS preflight.
 *
 * A POST with `Content-Type: application/json` is not a "simple" request, so the
 * browser sends a preflight first. The platform's CORS setting answers it on the
 * hosted app, but not under `func start`, and a preflight that 404s looks
 * exactly like a network failure in devtools. Answering it explicitly means the
 * code behaves the same in both places.
 */
import { app, type HttpRequest, type InvocationContext } from '@azure/functions'
import { preflight } from '../http.js'

for (const route of ['parse', 'confirm']) {
  app.http(`${route}-preflight`, {
    methods: ['OPTIONS'],
    authLevel: 'anonymous',
    route,
    handler: async () => preflight()
  })
}
