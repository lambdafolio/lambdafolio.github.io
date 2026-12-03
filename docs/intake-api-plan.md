# Suggestion-intake API — plan and operating notes

A small Azure Function App that lets a visitor submit a suggestion **without
leaving the site**, complementing the GitHub-issue path in
`docs/suggestion-intake-plan.md`.

- Code: `api/` (service + HTTP routes)
- Infrastructure: `.azure/main.bicep`
- Pipeline: `.github/workflows/deploy-intake.yml`
- Local helpers: `scripts/bootstrap-intake-oidc.sh`, `scripts/deploy-intake-local.sh`

---

## 0. The shipping path: user-to-server OAuth (decided 2026-12-03)

The site uses the **sign-in** route, not the anonymous one. A GitHub account is
required, deliberately, because it is the spam control:

```text
POST /api/submit        { text } -> { url }        ask for an authorise URL
GitHub authorise screen                            the account gate
GET  /api/oauth/callback?code&state                 create the issue AS the visitor
/suggest?issue=N                                    back to the site
```

Three things this buys that the anonymous `confirm` path does not:

1. **The account requirement survives.** With a bot-authored issue the *service*
   is the account, so "GitHub account required" quietly becomes false.
2. **The reply loop works — provided the triage gate admits it.** `triage.yml`
   accepts a confirmation only from `issue.user.login`, so authorship has to be
   the visitor's. But the job-level gate originally required the `suggestion`
   label and excluded `queued`, while function-created issues carry neither: every
   reply was skipped before the author check could run. The gate now has a
   separate branch for `issue_comment` events on `queued` issues, and
   `triage-report.test.mjs` asserts both branches exist.
3. **No secrets to store.** The user token is minted from the OAuth `code`, used
   for exactly one request, and discarded. There is no session to leak.

**Known limitation (verify before relying on it).** A user-to-server token is
bounded by what the signed-in person may do. Opening an issue needs write access,
so a visitor who is not a collaborator may be refused with 403 even though
GitHub's own UI would let them file one. `createIssue` names that case explicitly
and points at the fallback. Testing it needs a second account; it is unverified.

The submission travels sealed inside the OAuth `state` parameter
(`api/src/oauth.ts`): AES-256-GCM with a key derived from the App's client secret,
a 15-minute expiry, and the text as the plaintext. No table, no TTL job, no delete
path — the callback verifies and decrypts in one step.

`sealState`/`openState` are the only place a submission crosses two requests, so
`api/src/check-oauth.ts` tests the three properties that matter: round-trip,
tamper rejection, and TTL rejection with a *valid* signature.

**Enabling it** needs two things, both in the GitHub App settings (the App, not a
second OAuth App — its OAuth client is the same one):

| setting | value |
| --- | --- |
| Redirect URI | `https://lambdafolio-prod-intake.azurewebsites.net/api/oauth/callback` |
| Client secret | generate once, then `npm run dotenvx:set:production GITHUB_APP_CLIENT_SECRET <value>` |

`GITHUB_APP_CLIENT_ID` is the App's public client id, shown on the App's settings
page (`Client ID:` above the OAuth section).
Both are read from the decrypted `.env.production` and passed to Bicep by the
deploy workflow, so the project still holds exactly one secret
(`DOTENV_PRIVATE_KEY_PRODUCTION`).

Empty credentials are a valid state: `/api/submit` answers **501**, and the site
falls back to the prefilled-issue link.

---

## 1. Why an API at all, when a redirect already works

The site's `/suggest` page sends the visitor to GitHub's issue form. That works,
but it costs a GitHub *form page*: the visitor leaves, fills nothing (the text is
prefilled), and presses Submit on GitHub's own UI.

The API keeps the account requirement and removes that page. What it does **not**
do — and what an earlier revision of this document assumed — is remove the account
requirement. Anonymous submission was built and then rejected as the shipping
choice: a GitHub account is simultaneously the abuse control and the thing that
makes an issue reply-able by its author. See §0.

## 2. The confirm flow, and why it had to move

The GitHub path gates confirmation on `issue.user.login`: only the author may
reply "yes". A service **is** the author of the issues it creates, so that gate
can never pass for a visitor — every submission would die at `confirm-needed`.

So the API inverts the order:

```text
POST /api/parse    text -> { echo, proposal }     creates nothing
        |  visitor reads the echo and agrees
POST /api/confirm  text + confirmed:true -> issue  the only side effect
```

- `/api/parse` is side-effect free on purpose: a visitor who changes their mind
  leaves no stray issue behind.
- `/api/confirm` **re-parses** rather than trusting the `proposal` echoed back by
  the browser, so the values written to GitHub are the ones the service derived.
- The issue is created already `queued`, with **no** `suggestion` label —
  `suggestion` is the trigger for the reply-to-confirm workflow, which must not
  run against an issue the visitor already confirmed. `triage.yml` excludes
  `queued` for the same reason.

## 3. Reuse, not reimplementation

`api/src/service.ts` imports the real pipeline:

| reused | from |
| --- | --- |
| `requestProposal`, `normalise`, `systemPrompt` | `scripts/parse-submission.mjs` |
| `buildReport` | `scripts/triage-report.mjs` |
| `loadCorpus`, `checkCorrection`, `checkNewEntry` | `scripts/lib/triage-checks.mjs` |

A rule therefore lives in exactly one place, and the offline suites
(`test:triage`, `test:parser`, `check:backlog`) cover the code the API runs.

## 4. Configuration and secrets

No Key Vault. The pattern is final-hill/cathedral's: **encrypted environment
files, committed**, decrypted at runtime.

| secret | where |
| --- | --- |
| `OLLAMA_API_KEY` | ciphertext in `.env.production` (committed) |
| `BRAVE_API_KEY` | ciphertext in `.env.production` (committed) |
| `GITHUB_APP_PRIVATE_KEY` | ciphertext in `.env.production` (committed) |
| `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_OWNER` | ciphertext in `.env.production` (committed) |
| `DOTENV_PRIVATE_KEY_PRODUCTION` | Function App setting (the only one) |
| Azure credentials | OIDC federated credential, no password stored |

### GitHub authentication: an App, not a PAT

The Function creates issues, so it needs a GitHub credential. A personal access
token was the obvious choice and was rejected:

- **A PAT is a human credential.** Org policy caps it at 366 days, it is tied to
  one person's account, and it dies when they leave or revoke it. Rotating it
  annually is a recurring chore with no security upside for a bot that only opens
  one kind of issue.
- **An App's private key does not expire.** It signs a 10-minute JWT, which is
  exchanged for a 1-hour installation token, which is what actually calls the
  API. The long-lived secret is used for nothing else.
- **Authorship is honest.** Issues are opened by `lambdafolio-intake[bot]`
  instead of borrowing a person's identity.

Setup (done once, by hand): create the App on the `lambdafolio` org with
**Issues: Read and write** and nothing else (Metadata read-only is mandatory and
cannot be removed), generate a private key, then install the App on
`lambdafolio/lambdafolio.github.io` only.

`api/src/github-auth.ts` implements the flow, with a `GITHUB_TOKEN` fallback for
local runs — it logs a warning when it falls back, because an issue authored by a
person rather than the bot means the App path is broken.

Verified end-to-end on the live app: JWT signed → installation resolved →
token minted → issue #56 created as `lambdafolio-intake[bot]`, then closed.

`api/src/env.ts` decrypts `.env.production` with `dotenvx` at first use.
Two traps it handles, both found by testing rather than reading docs:

1. **`parsed` is not a success signal.** On a missing or wrong key, dotenvx still
   returns `parsed` — containing the *still-encrypted* values — and reports the
   problem only in `error`, which is an **object**, so `error.message` is
   `undefined`. Checking `parsed` let a failed decrypt look successful.
2. **It writes ciphertext into `process.env`.** A truthiness check then passes
   while the value is `encrypted:BGmE…`, and the model call fails with a 401 that
   reads like a bad token. `env.ts` scrubs any `encrypted:` value and reports
   failure.

## 5. Abuse protection

The endpoint creates real issues anonymously, so it needs *something*. It does
**not** use a captcha: Cloudflare Turnstile was implemented and then removed,
because it added a third-party account and a script on every visit for a form
that submits a few times a week. Two cheaper controls replaced it.

| control | implementation | catches |
| --- | --- | --- |
| Honeypot field | a CSS-hidden input in `/suggest`, checked by `looksLikeBot()` | opportunistic bots that fill every field |
| Per-IP rate limit | `api/src/rate-limit.ts`, Table storage, 20 parse / 5 confirm per hour | deliberate volume |

The rate limiter stores **hashed** IPs (salted SHA-256): it only needs to
recognise the same caller, and a table of visitor IPs is a privacy liability with
no upside. Its failure policy is to **allow** the request and log — a storage
blip must not take the intake form down, and the worst case of failing open is
the spam the limiter exists to slow.

### Why not `rate-limiter-flexible`?

Considered and declined. It is a good library (4M weekly downloads, ISC,
actively maintained), but its supported stores are Redis/Valkey, DynamoDB,
MySQL, Postgres, Mongo, SQLite, Prisma, Etcd, Memcached and in-memory —
**Azure Table storage is not among them**. Adopting it would have meant either:

- a new paid Redis resource (~$15/mo) for a form that submits a few times a week;
- `RateLimiterMemory`, which is per-instance and therefore *weaker* than what we
  have — at `functionAppScaleLimit=3` with recycled instances, the effective
  limit would be far above the intended 5/hour;
- or a custom `RateLimiterStoreAbstract` adapter that reimplements the ~60 lines
  this file already contains.

The in-house limiter is ~120 lines, has no dependencies beyond the SDK the app
already uses, runs on the identity already assigned, and is covered by
`api/src/check-rate-limit.ts` (10 assertions: refusal at the limit, per-IP
isolation, hashed storage, fail-open, proxy-chain handling). A fixed window is
the right complexity for the threat — it stops a `for` loop, and its one
weakness (bursting across a window boundary) is bounded at `limit` twice per
hour rather than unbounded.

## 6. Language: TypeScript, compiled

`api/src` is TypeScript, compiled by `tsc` to `api/dist`. The runtime still
executes JavaScript — Functions' "TypeScript support" means tooling, not a TS
interpreter — so a build step is unavoidable either way. The previous JavaScript
revision had **no type checking at all**: `api/` was in neither Nuxt tsconfig, so
every "typecheck passes" covered `app/` only.

| | before | now |
| --- | --- | --- |
| typecheck | none (excluded from every tsconfig) | `tsc --strict` |
| build | none | `api/build.mjs` |
| tests | `.mjs` against source | compiled output, via `npm run verify` |
| assertions | 27 (untyped) | 27 (typed) |

### Why `dist/` mirrors the repository

The shared pipeline modules (`scripts/*.mjs`) resolve the repository root from
`import.meta.url`. Compiled into `dist/`, that root becomes `dist/`, so
`loadCorpus()` would look for `dist/content/languages`. `api/build.mjs` therefore
stages `content/`, `app/utils/taxonomy.ts`, `app/utils/slugify.ts`,
`app/data/taxonomy.generated.ts`, `content.config.ts` and `.env.production` into
`dist/` — which makes the package root structurally the same as the repo root.

`api/src/pipeline.d.ts` declares the surface the API uses from those `.mjs`
modules. They stay JavaScript deliberately: they are shared with the CLI scripts
and the triage workflow, and converting them is a separate change.

## 7. Resource limits

Azure gives no native hard *dollar* cap on pay-as-you-go, so cost is bounded by
three settings rather than a budget.

| control | value | effect |
| --- | --- | --- |
| `maximumInstanceCount` (`functionAppConfig`) | **3** | a few requests a day never needs more; bounds a traffic spike. Flex allows 1–1000 |
| `instanceMemoryMB` | **2048** | Flex's recommended default; the alternative is 512 or 4096 |
| `functionTimeout` (host.json) | **00:00:30** | default is 10 min on Consumption; a parse takes seconds, so a hung model call is cut off early |
| plan | **Flex Consumption (FC1)** | Node 24 supported; no Azure Files dependency; execution-based billing with a monthly free grant |

Both numeric values are Bicep **parameters**, so changing one is a one-line edit
rather than a portal change nobody records. `dailyMemoryTimeQuota` and
`functionAppScaleLimit` are **deprecated on Flex Consumption** — they were
Consumption-plan properties, and scale is now `maximumInstanceCount`.

## 8. Deployment facts that cost time

Recorded so they are not rediscovered.

1. **Linux Consumption caps Node at 22.** Microsoft's docs state it plainly:
   *"Node.js 22 is the last version supported on the Linux Consumption plan. To
   use Node.js 24 or 26, first migrate to the Flex Consumption plan."* That is
   why 24 and 26 returned 503 while the control plane reported `Running` — not a
   version bug, a plan limitation. The app now runs on **Flex Consumption with
   Node 24** (§7).
2. **Azure Files does not support managed identity**, so identity-based
   `AzureWebJobsStorage` is incompatible with Consumption — the host needs an
   Azure Files share for the content package, and rejects the config with
   *"Invalid values supplied for Azure Files related app settings."*
   The host connection is key-based; only the rate limiter's Table connection
   uses managed identity.
3. **Duplicate app-setting names** produce that *same* misleading Azure Files
   error. A duplicated `RATE_LIMIT_SALT` cost an hour of hunting a storage
   problem that did not exist, and `bicep build` does not catch it. If that error
   appears, check for duplicates before touching storage.
4. **An ARM redeploy replaces the whole app-settings collection** — a setting not
   declared in the template is removed. Since `config-zip` sets
   `WEBSITE_RUN_FROM_PACKAGE`, infrastructure must be applied *before* code.
5. **`WEBSITE_RUN_FROM_PACKAGE` must not be declared in the template.** If it is
   pre-set, `az functionapp deployment source config-zip` refuses with "The Azure
   CLI does not support this deployment path".
6. **`node_modules` must ship inside the package.** Under run-from-package the zip
   is mounted read-only, so the platform never runs `npm install`; an app that
   declares but does not carry its dependencies serves 503 with nothing logged.
7. **Point reads need ~60 s after creation.** `GET .../sites/<name>` returns
   `ResourceNotFound` while `.../providers/Microsoft.Web/sites` already lists it.
8. **`az rest` uses `--method`, not `-X`.** `PUT .../config/appsettings`
   *replaces*; `POST .../config/appsettings/list` reads.

## 9. Still open

- **DONE (2026-12-03): the site calls the API.** `/suggest` posts to
  `/api/submit` and follows the returned authorise URL; the callback redirects
  back with `?issue=N`, `?echo=…` or `?error=…`. The route list is confirmed live
  (`/api/parse` answers 200 with CORS for the site origin), so the old
  "routes are not registered" note below is resolved.
- **Blocked on one manual step: the OAuth client secret.** Code, infrastructure
  and the redirect URI are in place. Until `GITHUB_APP_CLIENT_SECRET` is set in
  `.env.production`, `/api/submit` answers 501 and the page uses the
  prefilled-issue fallback. That is a deliberate degraded state, not a bug.
- **The anonymous `/api/confirm` still exists and is unused by the site.** It is
  kept because it is the only path that works without an App OAuth client, and
  `api/src/check-service.ts` covers it. Delete it if the OAuth path proves
  sufficient; nothing on the site would change.
- **No budget alert resource yet.** `dailyMemoryTimeQuota` is the enforcement; a
  budget alert would add notification without a hard stop.
- **App-setting names are not validated by ARM.** The duplicate-setting
  incident (§7.3) shows the platform will happily accept a template that fails
  at deploy time; a small CI check that compiles the template and asserts unique
  setting names would prevent a repeat.
- **No budget alert resource yet.** `dailyMemoryTimeQuota` is the enforcement; a
  budget alert would add notification without a hard stop.
- **App-setting names are not validated by ARM.** The duplicate-setting
  incident (§7.3) shows the platform will happily accept a template that fails
  at deploy time; a small CI check that compiles the template and asserts unique
  setting names would prevent a repeat.
