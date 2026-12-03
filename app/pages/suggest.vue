<script setup lang="ts">
/**
 * Suggest an entry or a correction (docs/suggestion-intake-plan.md §5.1).
 *
 * One textarea, nothing required. Everything structured — which entry, which
 * field, what value — is derived downstream by the parser and echoed back for
 * confirmation. Asking for those here would ask the visitor to know things only
 * the parser can work out, which is where the earlier structured form lost
 * people.
 *
 * ── How submitting works ────────────────────────────────────────────────────
 *
 * Send hands the text to the intake function, which answers with a GitHub
 * *authorise* URL; the browser follows it. GitHub then sends the visitor back to
 * the function's callback, which writes the issue **as the visitor** — so the
 * GitHub account is required, and it is the spam control.
 *
 * ── Two hazards this file handles explicitly ────────────────────────────────
 *
 * 1. **Nothing from the query string becomes a link.** The callback reports its
 *    outcome in the URL, and an earlier revision rendered `?url=` straight into
 *    an `href` — which meant `/suggest?issue=1&url=javascript:…` executed script
 *    on this origin. The issue *number* is the only input now, and the URL is
 *    constructed from it.
 *
 * 2. **The outcome is read once.** These parameters describe one attempt, so they
 *    are consumed into refs on mount and the query is then cleared. Otherwise a
 *    reload re-announced "Queued as issue #1", and the next failure rendered
 *    underneath a stale success.
 */
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  IntakeError, draftKey, githubIssueUrl, intakeAvailable, startGithubSubmit
} from '~/utils/intake'

const MAX_CHARS = 2000
const REPO = 'lambdafolio/lambdafolio.github.io'

const route = useRoute()
const router = useRouter()

/** Whether the sign-in path is configured for this build. */
const inline = intakeAvailable()

/**
 * Context handed over from an entry page (`entrySuggestUrl`), e.g.
 * `/suggest?entry=languages/cplusplus&field=memory`.
 *
 * A *visible* prefix the visitor can delete, never hidden state: the parser reads
 * the text, so anything not in the box does not exist to it.
 *
 * These are read during setup rather than mount because they are only used to
 * seed the textarea, which happens in `onMounted` — the prerendered HTML has no
 * text either way, so there is no hydration mismatch.
 */
const entry = computed(() => (typeof route.query.entry === 'string' ? route.query.entry : ''))
const field = computed(() => (typeof route.query.field === 'string' ? route.query.field : ''))

/** The outcome of an OAuth round trip, consumed once. */
const created = ref<{ number: number; url: string } | null>(null)
const echoed = ref('')
const failed = ref('')

/**
 * Read the callback's report out of the query, then drop it.
 *
 * The issue URL is *derived from the number*, never taken from the query: a
 * parameter that becomes an `href` is a script-execution primitive
 * (`javascript:`), and validating one is much harder to keep right than not
 * accepting it at all.
 *
 * `router.replace` rather than `push` so the cleared URL does not add a history
 * entry the visitor has to back through.
 */
onMounted(() => {
  const issue = Number(route.query.issue)
  if (Number.isInteger(issue) && issue > 0) {
    created.value = { number: issue, url: `https://github.com/${REPO}/issues/${issue}` }
  }
  if (typeof route.query.echo === 'string') echoed.value = route.query.echo
  // Free text, rendered as text (never as HTML) and truncated: an error sentence,
  // not a place to put a paragraph.
  if (typeof route.query.error === 'string') failed.value = route.query.error.slice(0, 500)

  const consumed = ['issue', 'echo', 'error', 'url']
  if (consumed.some(k => k in route.query)) {
    const rest = { ...route.query }
    for (const k of consumed) delete rest[k]
    void router.replace({ path: route.path, query: rest })
  }
})

/**
 * Seed the box, and keep the text across the OAuth round trip.
 *
 * The draft is what survives the redirect: the function holds the submission in
 * the signed `state`, but this page is a fresh mount when the visitor returns, so
 * without this the box would look empty and losing work would read as the site's
 * fault.
 *
 * A per-field draft key: two pencils on the same entry (Year, Author, …) must not
 * overwrite each other's pending text.
 */
const key = computed(() => draftKey(field.value ? `${entry.value}#${field.value}` : entry.value || 'new'))

const text = ref('')
const touched = ref(false)

onMounted(() => {
  let saved: string | null = null
  try {
    saved = sessionStorage.getItem(key.value)
  } catch {
    // Storage can be denied (private mode). A lost draft is recoverable.
  }

  if (saved) {
    text.value = saved
  } else if (entry.value) {
    text.value = field.value ? `re: ${entry.value} — ${field.value}\n` : `re: ${entry.value}\n`
  }
  touched.value = false

  // A created issue means the draft is spent.
  if (created.value) {
    try {
      sessionStorage.removeItem(key.value)
    } catch { /* nothing to clean up */ }
  }
})

const trimmed = computed(() => text.value.trim())
const tooLong = computed(() => text.value.length > MAX_CHARS)
const empty = computed(() => trimmed.value.length === 0)

/** Busy while the function is asked for an authorise URL. */
const starting = ref(false)
const sendError = ref('')

/** The prefilled-issue fallback, which needs no backend. */
const fallbackUrl = computed(() => githubIssueUrl(trimmed.value))

/**
 * Honeypot value.
 *
 * This page renders a field no person can see, so anything here means a script
 * filled it. It is checked before the handoff *and* sent to the function, because
 * the function is what a script would call directly; the check here only saves a
 * pointless round trip for an obvious bot.
 */
const honeypot = ref('')

function onInput(value: string) {
  text.value = value
  touched.value = true
  try {
    if (value.trim()) sessionStorage.setItem(key.value, value)
    else sessionStorage.removeItem(key.value)
  } catch {
    // The form still works; the draft just is not kept.
  }
}

/** Start the GitHub handoff. The page navigates away on success. */
async function onSend() {
  if (empty.value || tooLong.value || starting.value) return
  if (honeypot.value.trim()) {
    // Silently do nothing: a bot learns nothing about which check it failed.
    return
  }

  sendError.value = ''
  starting.value = true

  try {
    await startGithubSubmit(trimmed.value, route.fullPath, honeypot.value)
    // Success means a navigation; nothing after this runs in practice.
  } catch (err) {
    sendError.value = err instanceof IntakeError ? err.message : 'Could not start the sign-in.'
    starting.value = false
  }
}

function clearForm() {
  text.value = ''
  sendError.value = ''
  touched.value = true
  try {
    sessionStorage.removeItem(key.value)
  } catch { /* nothing to clear */ }
}

definePageMeta({
  // A form page has nothing to index and would compete with the corpus pages
  // for crawl budget; the canonical entry points are the languages themselves.
  robots: 'noindex, follow'
})
</script>

<template>
  <div class="max-w-3xl">
    <NuxtLink to="/" class="text-xs text-(--link-color)">← Languages</NuxtLink>

    <h1 class="text-2xl font-semibold mt-3">
      Suggest an entry or a correction
    </h1>
    <p class="text-sm opacity-75 mt-2 leading-relaxed">
      Say it however you like. A name, a link, or one sentence is enough — we will work out
      the rest, and show you what we understood before anything is queued.
    </p>

    <!-- The round trip's outcome, shown once above the form. -->
    <div
      v-if="created"
      class="mt-5 rounded-lg border border-(--ui-border-accented) p-4 space-y-2"
    >
      <p class="text-sm">
        Queued as issue #{{ created.number }}.
      </p>
      <a
        :href="created.url"
        target="_blank"
        rel="noopener"
        class="text-sm underline inline-flex items-center gap-1.5"
      >
        <UIcon name="i-lucide-external-link" class="size-4" aria-hidden="true" />
        Read it on GitHub
      </a>
      <p class="text-xs opacity-70">
        The issue is yours, so you can reply there if the reading needs correcting.
      </p>
    </div>

    <!-- A 409 carries the echo: parsed, but refused (already here, or needs
         detail). Showing it beats a bare "try again". -->
    <div
      v-if="echoed"
      class="mt-5 rounded-lg border border-(--ui-border-accented) p-4 space-y-2"
    >
      <p class="text-sm font-medium">
        Not queued
      </p>
      <pre class="text-xs whitespace-pre-wrap opacity-80 font-sans leading-relaxed">{{ echoed }}</pre>
      <p class="text-xs opacity-60">
        Edit the text below and send again if you want to rephrase it.
      </p>
    </div>

    <p v-if="failed" class="mt-5 text-xs text-red-400">
      {{ failed }}
    </p>

    <div class="mt-6">
      <label for="suggestion" class="sr-only">Your suggestion</label>
      <!-- Honeypot. Hidden with CSS and removed from the accessibility tree, so a
           person never sees or hears it, but a script that fills every input will
           populate it. `type="hidden"` is deliberately NOT used: bots skip hidden
           inputs, and some autofill heuristics do too. -->
      <div class="absolute -left-[9999px] top-auto h-px w-px overflow-hidden" aria-hidden="true">
        <label for="website">Website (leave this empty)</label>
        <input
          id="website"
          v-model="honeypot"
          type="text"
          name="website"
          tabindex="-1"
          autocomplete="off"
        >
      </div>

      <UTextarea
        id="suggestion"
        :model-value="text"
        :rows="5"
        :maxlength="MAX_CHARS"
        placeholder="Kitten&#10;https://kittenlang.org&#10;c++ has no gc"
        class="w-full"
        :disabled="starting"
        @update:model-value="onInput"
      />

      <div class="flex items-center gap-4 mt-3 flex-wrap">
        <!--
          A real button here, not a link: the destination is a one-time authorise
          URL that must be obtained first. On the fallback path it is a real link,
          because there is nothing to ask for.
        -->
        <UButton
          v-if="inline"
          color="neutral"
          variant="solid"
          icon="i-lucide-github"
          :loading="starting"
          :disabled="empty || tooLong || starting"
          label="Send with GitHub"
          @click="onSend"
        />
        <UButton
          v-else
          :to="empty || tooLong ? undefined : fallbackUrl"
          target="_blank"
          rel="noopener"
          external
          color="neutral"
          variant="solid"
          :disabled="empty || tooLong"
          label="Send"
        />
        <UButton
          v-if="!empty"
          color="neutral"
          variant="ghost"
          size="sm"
          label="Clear"
          @click="clearForm"
        />
        <span
          class="text-xs tabular-nums"
          :class="tooLong ? 'text-red-400' : 'opacity-50'"
        >{{ text.length }} / {{ MAX_CHARS }}</span>
      </div>

      <p v-if="touched && empty" class="text-xs opacity-60 mt-2">
        Write anything at all — a single word is a valid request.
      </p>
      <p v-if="tooLong" class="text-xs text-red-400 mt-2">
        That is longer than {{ MAX_CHARS }} characters. Two sentences is plenty.
      </p>

      <p v-if="sendError" class="text-xs mt-2 opacity-70">
        {{ sendError }}
        <a :href="fallbackUrl" target="_blank" rel="noopener" class="underline">
          Use the GitHub issue form instead
        </a>.
      </p>

      <p v-else-if="!empty && inline" class="text-xs opacity-50 mt-2">
        Send takes you to GitHub to authorise — one click if you are already signed
        in — and brings you back here. Your text comes back with you. Nothing is
        queued until you authorise.
      </p>
    </div>

    <p class="text-xs opacity-60 mt-6 leading-relaxed">
      A GitHub account is required to post. That is the spam control, and it also means
      the issue is yours: reply “yes” and it is queued, reply with a correction and we
      re-read you. Nothing is published from this box.
    </p>

    <h2 class="text-xs tracking-widest opacity-60 mt-8">ALL OF THESE WORK</h2>
    <dl class="mt-3 grid gap-2 text-sm border border-(--ui-border-accented) rounded-lg p-4">
      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-4">
        <dt class="font-mono opacity-90">Kitten</dt>
        <dd class="opacity-60 text-xs">a name — we look it up</dd>
      </div>
      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-4">
        <dt class="font-mono opacity-90">https://kittenlang.org</dt>
        <dd class="opacity-60 text-xs">a link — we read the page</dd>
      </div>
      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-4">
        <dt class="font-mono opacity-90">c++ has no gc</dt>
        <dd class="opacity-60 text-xs">a correction — we find the field</dd>
      </div>
      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-4">
        <dt class="font-mono opacity-90">koka is a stub</dt>
        <dd class="opacity-60 text-xs">fill out an existing row — we look for a source</dd>
      </div>
    </dl>

    <h2 class="text-xs tracking-widest opacity-60 mt-8">THE RULES WE APPLY</h2>
    <ul class="mt-3 text-xs opacity-70 space-y-1.5 leading-relaxed">
      <li>Sources must be primary — the project site, spec, manual, or repository.</li>
      <li>Facts need a quotable source; a forum thread is a lead, not a citation.</li>
      <li>Tools, libraries, and data formats are declined; notations are in scope.</li>
      <li>Prose is drafted separately, from the verified facts.</li>
      <li>An existing row that is thin can be expanded; say so and give a source.</li>
    </ul>
  </div>
</template>
