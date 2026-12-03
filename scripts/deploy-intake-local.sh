#!/usr/bin/env bash
# Deploy the intake infrastructure, pulling secrets from their real homes.
#
# Local convenience only — CI uses .github/workflows/deploy-intake.yml, which
# gets the same values from the azure-prod environment. Kept as a script rather
# than a one-liner because both secrets must not appear on a command line (they
# would land in shell history and in `ps`).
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
echo "==> deploying to $RESOURCE_GROUP"
az deployment group create \
  --name "$DEPLOYMENT_NAME" \
  --resource-group "$RESOURCE_GROUP" \
  --template-file .azure/main.bicep \
  --parameters \
    baseName=lambdafolio \
    environment=prod \
    "dotenvPrivateKeyProduction=$KEY" \
    "githubAppId=$APP_ID" \
    "githubAppPrivateKey=$APP_KEY" \
    "githubAppInstallationOwner=$APP_OWNER" \
  --query 'properties.outputs' -o json
