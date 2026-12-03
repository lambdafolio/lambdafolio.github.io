# Suggestion-intake API — plan and operating notes

A small Azure Function App that lets a visitor submit a suggestion **without
leaving the site**, complementing the GitHub-issue path in
`docs/suggestion-intake-plan.md`.

- Code: `api/` (service + HTTP routes)
- Infrastructure: `.azure/main.bicep`
- Pipeline: `.github/workflows/deploy-intake.yml`
- Local helpers: `scripts/bootstrap-intake-oidc.sh`, `scripts/deploy-intake-local.sh`

---

## 1. Why an API at all, when a redirect already works

The site's `/suggest` page sends the visitor to GitHub's issue form. That works,
but it costs two things: a GitHub account *to submit*, and the confirmation
round-trip (the bot echoes its reading, the visitor replies "yes").

`docs/suggestion-intake-plan.md` §5 rejected a Function because "the only thing
it would add is anonymous submission". That is precisely the point: an inline
form lets someone who has no GitHub account file a request, and confirms before
the issue exists rather than after.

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

- **The site does not call the API yet.** `/suggest` still redirects to GitHub.
  Wiring it needs the deployed function routes to be confirmed first, then a
  fetch from the page plus the echo-then-confirm UI.
- **Function routes are not registered on the live app.** The worker runs (root
  returns 200) but `/api/parse` returns 404, because the code package was never
  successfully mounted — `config-zip` is unavailable in this environment
  ("This API isn't available in this environment yet!"), and a hand-driven blob
  URL produced 503. The GitHub-hosted runner in `deploy-intake.yml` has working
  deploy paths, so this is expected to resolve on the first CI run.
- **No budget alert resource yet.** `dailyMemoryTimeQuota` is the enforcement; a
  budget alert would add notification without a hard stop.
- **App-setting names are not validated by ARM.** The duplicate-setting
  incident (§7.3) shows the platform will happily accept a template that fails
  at deploy time; a small CI check that compiles the template and asserts unique
  setting names would prevent a repeat.
