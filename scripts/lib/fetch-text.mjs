/**
 * A minimal HTTP client for the drafting pipeline.
 *
 * Deliberately the same conventions as `scripts/check-homepages.mjs`: a hard
 * timeout, a real User-Agent, redirect following, and an explicit distinction
 * between "this URL is wrong" and "this machine could not reach it". That
 * distinction matters more here than anywhere else in the pipeline — a timeout
 * mistreated as a rejection tells the model a good source is unavailable, and it
 * goes on to write prose from memory, which is the failure mode the whole plan is
 * built to avoid.
 *
 * ── Why a real parser instead of a regex ───────────────────────────────────
 *
 * The first version stripped tags with regexes. That is wrong in ways that hurt
 * *this* pipeline specifically:
 *
 *   - `<script>` containing `</script>` in a string ends the match early, leaving
 *     JavaScript in the text the model is asked to quote from;
 *   - attribute values ending in `/` swallow the next character;
 *   - an unclosed `<p>` loses its paragraph break, welding two sentences together
 *     that then read as one claim;
 *   - entities like `&nbsp;` and `&#8212;` survive as noise, and a quote that
 *     "does not appear in the source" because of `&#8217;` fails verification —
 *     dropping a fact that was actually there.
 *
 * `parse5` is a spec-compliant HTML5 parser (the one Vite and Nuxt already pull
 * in transitively; declared here so a bump upstream cannot remove it). Parsing to
 * a tree lets this skip whole subtrees — nav, footer, script — rather than trying
 * to un-match them.
 */
import { parse } from 'parse5'
import { assertPublicUrl } from './public-url.mjs'

/** Characters of extracted text kept. Keeps one source from eating the window. */
const MAX_TEXT = 24000

/**
 * Bytes of response body accepted *while streaming*.
 *
 * Reviewers caught that `MAX_TEXT` bounded only the final string: the whole body
 * was buffered, then parsed into a tree, and only afterwards truncated — so a
 * hostile 500 MB page exhausted memory before any limit applied. This bound is
 * checked per chunk and cancels the response, so nothing oversized ever reaches
 * `parse5`.
 */
const MAX_BYTES = 2_000_000

/** Per-request ceiling. A source that has not answered in this long is skipped. */
const TIMEOUT_MS = 15000

/** Redirect hops followed, each validated before the request is made. */
const MAX_REDIRECTS = 5

const UA = 'lambdafolio-intake/1.0 (+https://lambdafolio.github.io; drafting pipeline)'

/**
 * Elements whose contents are never prose.
 *
 * Skipped as *subtrees*: their children are not visited at all. This is the
 * advantage of a tree over a regex — `nav` full of link text would otherwise
 * become a wall of menu labels that the model could quote as if it were a fact.
 */
const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'svg', 'template', 'head', 'nav', 'footer',
  'aside', 'form', 'button', 'select', 'textarea', 'iframe', 'canvas'
])

/** Elements that end a line. Inline elements are transparent. */
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'li', 'ul', 'ol', 'dl', 'dt',
  'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'table', 'thead', 'tbody',
  'pre', 'blockquote', 'figure', 'figcaption', 'br', 'hr'
])

/** Tags whose text is worth keeping when the element is skipped only for layout. */
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

/**
 * Walk a parse5 tree, collecting text.
 *
 * `depth` guards against a pathological document; the spec allows deeply nested
 * markup and recursion here would otherwise be unbounded.
 */
function walk(node, out, depth = 0) {
  if (depth > 200) return

  // `#text` nodes carry the content; everything else is structure.
  if (node.nodeName === '#text') {
    // Whitespace-only nodes are KEPT. `<b>static</b> <i>typing</i>` has exactly
    // one space between the words, and it lives in such a node — trimming it
    // produced `statictyping`, which then failed quote verification against a
    // source that said "static typing". Line normalisation collapses runs later,
    // so keeping them costs nothing.
    const value = node.value ?? ''
    if (value) out.push({ text: value, block: false })
    return
  }

  if (node.nodeName === '#comment') return

  const tag = (node.tagName ?? '').toLowerCase()
  if (SKIP_TAGS.has(tag)) return

  const isBlock = BLOCK_TAGS.has(tag) || HEADING_TAGS.has(tag)
  if (isBlock) out.push({ text: '', block: true })

  for (const child of node.childNodes ?? []) walk(child, out, depth + 1)

  if (isBlock) out.push({ text: '', block: true })
}

/**
 * Find the element that holds the actual content.
 *
 * A rendered page is mostly chrome: navigation, a footer, an "on this page" rail.
 * `SKIP_TAGS` removes the obvious ones, but a doc generator (mdBook, Docusaurus)
 * puts controls inside plain `div`s — measured on `verus-lang.github.io/verus/guide`,
 * where the first three extracted lines were "Keyboard shortcuts / Press ← or → to
 * navigate between chapters / Press S or / to search". None of that is prose, and
 * in a 24k window it displaces text the model could actually cite.
 *
 * So prefer the semantic content container when the document has one. This is the
 * cheap half of what a readability library does, and it needs no heuristics about
 * class names — `<main>` and `<article>` are the HTML5 answer to exactly this
 * question. Falling back to `<body>` keeps pages that declare neither working.
 */
function contentRoot(document) {
  let main = null
  let roleMain = null
  let article = null

  // Breadth-first, but **skipping chrome subtrees** — an `<article>` card in a
  // sidebar appears before the real `<main>` in source order, and taking the first
  // one found replaced the entire evidence corpus with a teaser. The walker skips
  // those subtrees when reading, so discovery has to agree with it.
  const stack = [document]
  while (stack.length) {
    const node = stack.shift()
    for (const child of node.childNodes ?? []) {
      const tag = (child.tagName ?? '').toLowerCase()
      if (SKIP_TAGS.has(tag)) continue

      if (child.attrs?.some(a => a.name === 'role' && a.value === 'main') && !roleMain) roleMain = child
      if (tag === 'main' && !main) main = child
      // `<article>` is a FALLBACK only: a page can contain many, and one of them
      // being first in the document does not make it the page's subject.
      if (tag === 'article' && !article) article = child

      if (child.childNodes?.length) stack.push(child)
    }
  }

  return main ?? roleMain ?? article ?? document
}

/**
 * Strip HTML to readable text.
 *
 * Paragraphs become newlines so the model sees sentence boundaries, and runs of
 * whitespace collapse. Entities are decoded by the parser, so `&#8217;` arrives
 * as `’` and a quote copied from the rendered page still verifies.
 */
export function htmlToText(html) {
  const document = parse(String(html))
  const pieces = []
  walk(contentRoot(document), pieces)

  const lines = []
  let current = []

  for (const piece of pieces) {
    if (piece.block) {
      if (current.length) {
        lines.push(current.join('').replace(/\s+/g, ' ').trim())
        current = []
      }
      continue
    }
    current.push(piece.text)
  }
  if (current.length) lines.push(current.join('').replace(/\s+/g, ' ').trim())

  return lines
    .filter(Boolean)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Fetch one URL and reduce it to text.
 *
 * Never throws: a pipeline step that dies on the third of five sources produces
 * nothing at all, while one that reports the failure can still draft from the
 * two that worked — and say so.
 */
/**
 * Read a response body with a byte ceiling, cancelling past it.
 *
 * Returns `{ text, bytes, truncated }`. Oversized bodies are cut and reported
 * rather than buffered whole — the caller turns `truncated` into a warning, so a
 * page that was cut is visibly different from one that was read in full.
 */
async function readCapped(res, limit) {
  if (!res.body) return { text: await res.text(), bytes: 0, truncated: false }

  const reader = res.body.getReader()
  const chunks = []
  let bytes = 0
  let truncated = false

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      if (bytes > limit) {
        // Keep the part already read — a truncated page is still evidence for the
        // facts it contains — and stop pulling. Cancelling frees the connection.
        chunks.push(value.subarray(0, Math.max(0, limit - (bytes - value.byteLength))))
        truncated = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock?.()
  }

  const buffer = Buffer.concat(chunks.map(c => Buffer.from(c)))
  return { text: buffer.toString('utf8'), bytes, truncated }
}

/**
 * Fetch one URL, following redirects *manually* so each hop can be validated.
 *
 * `redirect: 'follow'` would let a public URL bounce to `169.254.169.254` without
 * this code ever seeing the destination. Node's `fetch` exposes no hook into that
 * decision, so hops are followed here.
 */
export async function fetchText(url, { validate = assertPublicUrl } = {}) {
  let current = url

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const verdict = await validate(current)
    if (!verdict.ok) {
      // A refused destination is definitive: it is not evidence, and retrying
      // somewhere else is the submitter's problem, not a transient failure.
      return { ok: false, url, reason: `blocked:${verdict.reason}`, definitive: true }
    }

    let res
    try {
      res = await fetch(current, {
        // Manual: see above. `follow` is what made the redirect a bypass.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*' }
      })
    } catch (err) {
      const name = err?.name ?? ''
      const reason = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable'
      return { ok: false, url, reason, definitive: false }
    }

    // Follow a redirect: the `Location` becomes the next candidate, and the loop
    // validates it before any request is made to it.
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) return { ok: false, url, reason: `redirect-${res.status}-no-location`, definitive: true }
      current = new URL(location, current).href
      continue
    }

    if (!res.ok) {
      const definitive = res.status === 404 || res.status === 410
      return { ok: false, url, reason: `http-${res.status}`, definitive }
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (!/text\/html|text\/plain|application\/xhtml/.test(contentType)) {
      return { ok: false, url, reason: `unsupported-${contentType.split(';')[0] || 'unknown'}`, definitive: true }
    }

    const { text: body, truncated: cut } = await readCapped(res, MAX_BYTES)
    const text = contentType.includes('text/plain') ? body.trim() : htmlToText(body)
    const truncated = cut || text.length > MAX_TEXT

    return {
      ok: true,
      url,
      finalUrl: current,
      text: truncated ? text.slice(0, MAX_TEXT) : text,
      truncated
    }
  }

  return { ok: false, url, reason: 'too-many-redirects', definitive: true }
}
