/**
 * Public-destination policy for the drafting pipeline's fetcher.
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 *
 * The pipeline fetches URLs that came from a *submitter*: the text of a GitHub
 * issue and its comments. A workflow that fetches those from a job holding
 * `contents: write` and the decrypted production environment turns a suggestion
 * into an SSRF primitive: `http://169.254.169.254/metadata/identity/…` (instance
 * metadata), `http://127.0.0.1:<port>` (anything the runner can reach), or a
 * redirect from a harmless public URL to either.
 *
 * Reviewers were right that following redirects without checking the destination
 * defeats any check made on the input URL only. So this module answers one
 * question — *may we connect to this address?* — and the fetcher asks it for the
 * **first request and every redirect hop**, after DNS resolution, on the address
 * it would actually connect to.
 *
 * ── What it does not do ────────────────────────────────────────────────────
 *
 * Node's `fetch` does not expose a redirect hook, and it resolves DNS itself. A
 * complete guard needs a custom dispatcher (`undici`), which is a much larger
 * dependency surface for a pipeline that runs a few times a week. Instead:
 *
 *   - `redirect: 'manual'` and follow hops ourselves, so each destination is
 *     checked before the request is made;
 *   - resolve each hostname and reject private/link-local/metadata ranges;
 *   - cap the hop count.
 *
 * The remaining gap is a rebinding window between our DNS lookup and the one
 * `fetch` performs. That gap is documented rather than papered over, and the
 * mitigation that actually closes it is in `.github/workflows/draft-entry.yml`:
 * fetching happens in a job with **no** write token and **no** decrypted
 * credentials, so a successful rebind reaches a network position without
 * anything worth stealing.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/** Cloud metadata services. Named explicitly because they are the usual target. */
const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  '169.254.169.254'
])

/** Hosts that are never evidence about a programming language. */
const BLOCKED_SUFFIXES = ['.internal', '.local', '.localhost', '.home.arpa']

/**
 * Whether an IPv4/IPv6 literal is in a private, loopback, link-local, or
 * otherwise non-public range.
 *
 * Enumerated rather than inferred from a prefix table, so a reviewer can read
 * exactly which ranges are refused.
 */
export function isPrivateAddress(address) {
  const version = isIP(address)
  if (version === 0) return true // not an address at all: refuse

  if (version === 4) {
    const [a, b] = address.split('.').map(Number)
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true // link-local + metadata
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a >= 224) return true // multicast + reserved
    return false
  }

  // IPv6. Compare on the normalised form.
  const v6 = address.toLowerCase()
  if (v6 === '::' || v6 === '::1') return true
  if (v6.startsWith('fe80')) return true // link-local
  if (/^f[cd]/.test(v6)) return true // unique local
  if (v6.startsWith('::ffff:')) {
    // IPv4-mapped: validate the embedded address, or `::ffff:127.0.0.1` slips by.
    const mapped = v6.slice('::ffff:'.length)
    return isIP(mapped) === 4 ? isPrivateAddress(mapped) : true
  }
  // Any IPv6 with a zone index is local by definition.
  if (v6.includes('%')) return true
  return false
}

/**
 * Check one URL, including the addresses its hostname resolves to.
 *
 * Returns `{ ok: true, url }` or `{ ok: false, reason }`. Never throws: a DNS
 * failure is a refusal, not a crash.
 */
export async function assertPublicUrl(raw, { resolve = lookup } = {}) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'not-a-url' }
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `scheme-${url.protocol.replace(':', '')}` }
  }

  // Credentials in the URL are a classic SSRF trick and never needed for a source.
  if (url.username || url.password) return { ok: false, reason: 'credentials-in-url' }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')

  if (METADATA_HOSTS.has(host)) return { ok: false, reason: 'metadata-host' }
  if (BLOCKED_SUFFIXES.some(suffix => host.endsWith(suffix))) return { ok: false, reason: 'internal-host' }

  // A literal IP can be judged directly; a name must be resolved first, because
  // `evil.example` pointing at 127.0.0.1 is the whole attack.
  if (isIP(host)) {
    return isPrivateAddress(host) ? { ok: false, reason: 'private-address' } : { ok: true, url: url.href }
  }

  let addresses
  try {
    addresses = await resolve(host, { all: true })
  } catch {
    return { ok: false, reason: 'dns-failed' }
  }

  if (!Array.isArray(addresses) || addresses.length === 0) return { ok: false, reason: 'dns-empty' }

  for (const entry of addresses) {
    const address = typeof entry === 'string' ? entry : entry?.address
    if (!address || isPrivateAddress(address)) return { ok: false, reason: 'resolves-private' }
  }

  return { ok: true, url: url.href }
}
