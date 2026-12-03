#!/usr/bin/env bash
# One-time bootstrap for the intake API's CI/CD identity.
#
# Run this ONCE, by hand, with an owner-level `az login`. It is deliberately not
# in Bicep: it creates the trust that every later Bicep deployment authenticates
# with, so it cannot be deployed *by* that identity.
#
#   ./scripts/bootstrap-intake-oidc.sh
#
# What it creates:
#   - the resource group (so Bicep can target it and the role stays narrow)
#   - an Entra app registration + service principal for GitHub Actions
#   - a federated credential trusting this repository's `azure-prod` environment
#   - Contributor on that resource group only
#
# The group is created here rather than by Bicep on purpose: at subscription
# scope the deploying identity needs Contributor on the whole subscription, and
# a template that creates its own group is one indirection harder to read.
#
# Idempotent: re-running updates the federated credential and reuses everything
# else rather than failing.
#
# After it runs, set the three values it prints as variables in the `azure-prod`
# GitHub Environment (Settings -> Environments -> azure-prod).
set -euo pipefail

REPO="${REPO:-lambdafolio/lambdafolio.github.io}"
APP_NAME="${APP_NAME:-lambdafolio-intake-deploy}"
ENVIRONMENT_NAME="${ENVIRONMENT_NAME:-azure-prod}"
RESOURCE_GROUP="${RESOURCE_GROUP:-lambdafolio-prod-rg}"
LOCATION="${LOCATION:-northcentralus}"

echo "==> subscription"
SUB_ID=$(az account show --query id -o tsv)
TENANT_ID=$(az account show --query tenantId -o tsv)
echo "    subscription: $SUB_ID"
echo "    tenant:       $TENANT_ID"

echo "==> resource group: $RESOURCE_GROUP"
az group create \
  --name "$RESOURCE_GROUP" \
  --location "$LOCATION" \
  --tags project=lambdafolio component=suggestion-intake \
  --only-show-errors -o none
echo "    ok ($LOCATION)"

echo "==> app registration: $APP_NAME"
APP_ID=$(az ad app list --display-name "$APP_NAME" --query '[0].appId' -o tsv)
if [ -z "$APP_ID" ] || [ "$APP_ID" = "None" ]; then
  APP_ID=$(az ad app create --display-name "$APP_NAME" --query appId -o tsv)
  echo "    created: $APP_ID"
else
  echo "    exists:  $APP_ID"
fi

echo "==> service principal"
SP_ID=$(az ad sp list --filter "appId eq '$APP_ID'" --query '[0].id' -o tsv)
if [ -z "$SP_ID" ] || [ "$SP_ID" = "None" ]; then
  SP_ID=$(az ad sp create --id "$APP_ID" --query id -o tsv)
  echo "    created: $SP_ID"
else
  echo "    exists:  $SP_ID"
fi

# The subject string is what makes this safe: only a run of this workflow, in
# this environment, on this repository, may exchange its OIDC token for access.
# Any other workflow in the repo — including one on a fork — gets a different
# subject and is refused.
SUBJECT="repo:${REPO}:environment:${ENVIRONMENT_NAME}"
echo "==> federated credential"
echo "    subject: $SUBJECT"
az ad app federated-credential delete \
  --id "$APP_ID" \
  --federated-credential-id github-actions-"$ENVIRONMENT_NAME" \
  --only-show-errors 2>/dev/null || true

az ad app federated-credential create \
  --id "$APP_ID" \
  --parameters "{
    \"name\": \"github-actions-${ENVIRONMENT_NAME}\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"${SUBJECT}\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }" --only-show-errors >/dev/null
echo "    ok"

# Contributor on the resource group only. The template deploys at group scope,
# so nothing here needs subscription rights — the earlier version granted
# subscription Contributor purely because the template created its own group.
echo "==> role assignment (Contributor on $RESOURCE_GROUP)"
SCOPE="/subscriptions/$SUB_ID/resourceGroups/$RESOURCE_GROUP"
if az role assignment list --assignee "$SP_ID" --scope "$SCOPE" --query '[].id' -o tsv | grep -q .; then
  echo "    exists"
else
  az role assignment create \
    --assignee "$SP_ID" \
    --role Contributor \
    --scope "$SCOPE" \
    --only-show-errors >/dev/null
  echo "    created"
fi

echo
echo "Set these in the GitHub '${ENVIRONMENT_NAME}' environment:"
echo
echo "  AZURE_OIDC_CLIENT_ID        = $APP_ID"
echo "  AZURE_OIDC_TENANT_ID        = $TENANT_ID"
echo "  AZURE_OIDC_SUBSCRIPTION_ID  = $SUB_ID"
echo
echo "And the secrets the app needs:"
echo "  DOTENV_PRIVATE_KEY_PRODUCTION  (already present)"
echo "  GITHUB_APP_*                   (already in .env.production if the App is set up)"
echo
echo "GitHub App setup (once, in the browser):"
echo "  1. lambdafolio org -> Settings -> Developer settings -> GitHub Apps -> New"
echo "  2. Permissions: Issues = Read and write. Nothing else."
echo "     (Metadata read-only is mandatory and cannot be removed.)"
echo "  3. Generate a private key, then store the three values:"
echo "       dotenvx set GITHUB_APP_ID <id> -f .env.production"
echo "       dotenvx set GITHUB_APP_PRIVATE_KEY \"\$(sed ':a;N;\$!ba;s/\\n/\\\\n/g' key.pem)\" -f .env.production"
echo "       dotenvx set GITHUB_APP_INSTALLATION_OWNER lambdafolio -f .env.production"
echo "  4. Install the App on lambdafolio/lambdafolio.github.io only"
echo
echo "No PAT: it is a human credential capped at 366 days by org policy, while"
echo "the App key does not expire and authors issues as a bot."
echo
echo "Then run the 'Deploy intake API' workflow."
