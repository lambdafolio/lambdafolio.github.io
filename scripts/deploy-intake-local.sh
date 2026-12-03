#!/usr/bin/env bash
# Deploy the intake infrastructure, pulling secrets from their real homes.
#
# Local convenience only — CI uses .github/workflows/deploy-intake.yml, which
# gets the same values from the azure-prod environment.
#
# Secrets are passed through a mode-0600 parameters file that is deleted on exit,
# never as `name=value` arguments. An earlier version put them in the `az`
# command line, which exposes them to `ps` and /proc/<pid>/cmdline for the life
# of the process — the precise disclosure this script's own header claimed to
# prevent. Shell variables do not help: they avoid history, not argv.
set -euo pipefail
cd "$(dirname "$0")/.."

RESOURCE_GROUP="${RESOURCE_GROUP:-lambdafolio-prod-rg}"
DEPLOYMENT_NAME="${DEPLOYMENT_NAME:-intake-local-$(date +%s)}"

if [ ! -f .env.keys ]; then
  echo "error: .env.keys not found — it holds DOTENV_PRIVATE_KEY_PRODUCTION." >&2
  exit 1
fi

# dotenvx writes the key quoted; strip the quotes without a nested-quoting mess
# on the command line. `sed` is used rather than `grep|cut` because the value
# contains `=` characters.
KEY=$(sed -n 's/^DOTENV_PRIVATE_KEY_PRODUCTION="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' .env.keys)

if [ -z "$KEY" ]; then
  echo "error: DOTENV_PRIVATE_KEY_PRODUCTION is empty in .env.keys." >&2
  exit 1
fi

# GitHub App credentials come from the encrypted env, like every other secret.
# No PAT: an App key does not expire and issues are authored by the bot.
APP_ID=$(dotenvx get GITHUB_APP_ID -f .env.production 2>/dev/null || true)
APP_KEY=$(dotenvx get GITHUB_APP_PRIVATE_KEY -f .env.production 2>/dev/null || true)
APP_OWNER=$(dotenvx get GITHUB_APP_INSTALLATION_OWNER -f .env.production 2>/dev/null || true)

if [ -z "$APP_ID" ] || [ -z "$APP_KEY" ]; then
  echo "error: GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY missing from .env.production." >&2
  exit 1
fi

# Build the parameters file. Written with a 0600 umask *before* any secret is
# written into it, so it is never briefly world-readable, and removed by the
# EXIT trap whatever happens — including a failed deployment.
PARAMS_FILE=$(mktemp "${TMPDIR:-/tmp}/intake-params.XXXXXX.json")
cleanup() { rm -f "$PARAMS_FILE"; }
trap cleanup EXIT INT TERM

(
  umask 077
  # The values are JSON-escaped by node rather than by sed: a PEM key contains
  # real newlines, which are invalid raw inside a JSON string.
  PARAMS_FILE="$PARAMS_FILE" KEY="$KEY" APP_ID="$APP_ID" APP_KEY="$APP_KEY" APP_OWNER="$APP_OWNER" \
    node -e '
      const fs = require("node:fs")
      const params = {
        baseName: "lambdafolio",
        environment: "prod",
        dotenvPrivateKeyProduction: process.env.KEY,
        githubAppId: process.env.APP_ID,
        githubAppPrivateKey: process.env.APP_KEY,
        githubAppInstallationOwner: process.env.APP_OWNER
      }
      const wrapped = { parameters: Object.fromEntries(
        Object.entries(params).map(([k, v]) => [k, { value: v }])
      ) }
      fs.writeFileSync(process.env.PARAMS_FILE, JSON.stringify(wrapped, null, 2), { mode: 0o600 })
    '
)
chmod 600 "$PARAMS_FILE"

echo "==> deploying to $RESOURCE_GROUP"
az deployment group create \
  --name "$DEPLOYMENT_NAME" \
  --resource-group "$RESOURCE_GROUP" \
  --template-file .azure/main.bicep \
  --parameters "@$PARAMS_FILE" \
  --query 'properties.outputs' -o json
