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

/** Pages larger than this are truncated. Keeps one source from eating the window. */
const MAX_TEXT = 24000

/** Per-request ceiling. A source that has not answered in this long is skipped. */
const TIMEOUT_MS = 15000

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
    const value = node.value ?? ''
    if (value.trim()) out.push({ text: value, block: false })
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
  const stack = [document]
  while (stack.length) {
    const node = stack.shift()
    for (const child of node.childNodes ?? []) {
      const tag = (child.tagName ?? '').toLowerCase()
      if (tag === 'main' || tag === 'article') return child
      if (child.attrs?.some(a => a.name === 'role' && a.value === 'main')) return child
      if (child.childNodes?.length) stack.push(child)
    }
  }
  return document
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
export async function fetchText(url) {
  try {
    // `AbortSignal.timeout` is the platform's own timeout (Node 18+, and this runs
    // on 26). The hand-rolled controller + setTimeout worked, but it needed a
    // `finally { clearTimeout }` that was easy to forget in a new branch, and it
    // could not be composed with another signal.
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*' }
    })

    if (!res.ok) {
      // 404/410 is definitive: the URL is wrong and the model must not be told
      // otherwise. 403/5xx may be bot-blocking or a bad day, so they are not.
      const definitive = res.status === 404 || res.status === 410
      return { ok: false, url, reason: `http-${res.status}`, definitive }
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (!/text\/html|text\/plain|application\/xhtml/.test(contentType)) {
      // A PDF or an image cannot be read as text. Reporting it as unavailable is
      // honest; pretending it was read is how a fabricated fact gets a citation.
      return { ok: false, url, reason: `unsupported-${contentType.split(';')[0] || 'unknown'}`, definitive: true }
    }

    const body = await res.text()
    const text = contentType.includes('text/plain') ? body.trim() : htmlToText(body)
    const truncated = text.length > MAX_TEXT

    return {
      ok: true,
      url,
      finalUrl: res.url,
      text: truncated ? text.slice(0, MAX_TEXT) : text,
      truncated
    }
  } catch (err) {
    // `TimeoutError` is what `AbortSignal.timeout` raises; a bare `AbortError`
    // would mean something else aborted, which is still a local failure.
    const name = err?.name ?? ''
    const reason = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable'
    return { ok: false, url, reason, definitive: false }
  }
}
