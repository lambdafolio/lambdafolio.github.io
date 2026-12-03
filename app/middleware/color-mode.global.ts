/**
 * Pin the color mode to dark for every route.
 *
 * The site is dark-only (ported from a dark-only Jekyll theme), but
 * `@nuxtjs/color-mode` still resolves a *stored* `nuxt-color-mode` preference
 * before any default. So neither `colorMode.preference` in nuxt.config nor the
 * `data-color-mode-forced` html attribute is sufficient: the module's client
 * plugin re-applies the stored value during hydration, which is what a returning
 * visitor with `light` saved was getting — `html.light`, `--ui-bg: #fff`, on a
 * black body, with the brand overrides scoped to `.dark` and therefore inert.
 *
 * The plugin exposes exactly one supported override: a route's `meta.colorMode`.
 * When present and not `system`, the client plugin sets `colorMode.forced = true`
 * and its preference watcher stops applying the stored value. Setting it here,
 * in one global middleware, covers every current and future page instead of
 * repeating `definePageMeta({ colorMode: 'dark' })` in each one.
 *
 * `data-color-mode-forced` is kept in the html attributes as well, so the class
 * is already correct on the pre-hydration paint and there is no flash of light.
 */
export default defineNuxtRouteMiddleware((to) => {
  to.meta.colorMode = 'dark'
})
