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
#   - Contributor and Role Based Access Control Administrator on that resource
#     group only (the latter is required because .azure/main.bicep creates the
#     app identity's storage role assignments, and Contributor cannot assign
#     roles)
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
#
# GitHub embeds NUMERIC IDS in the subject it presents:
#
#   repo:lambdafolio@353922430/lambdafolio.github.io@259517962:environment:azure-prod
#        ^owner login ^owner id  ^repo name           ^repo id
#
# A credential created with the old `repo:OWNER/NAME:environment:ENV` form never
# matches, and login fails with AADSTS700213 before any deployment runs — which
# is exactly what happened to the first deploy of this pipeline. Both forms are
# valid per GitHub's docs, but the presented one is this one, so this is what has
# to be configured.
#
# The ids are resolved from the API rather than hardcoded: they are what GitHub
# will present, and a stale literal is the same failure in a harder-to-see place.
# `--jq` is used (not `jq`) so the script needs no extra binary; `gh` is already
# required to run this repo's workflows.
echo "==> github repository ids"
if ! command -v gh >/dev/null 2>&1; then
  echo "error: gh is required to resolve the owner/repo numeric ids." >&2
  echo "       install it, or set REPO_IDS='owner_id repo_id' to skip the lookup." >&2
  exit 1
fi

if [ -n "${REPO_IDS:-}" ]; then
  OWNER_ID="${REPO_IDS%% *}"
  REPO_ID="${REPO_IDS##* }"
else
  OWNER_ID=$(gh api "repos/${REPO}" --jq '.owner.id')
  REPO_ID=$(gh api "repos/${REPO}" --jq '.id')
fi

if [ -z "$OWNER_ID" ] || [ -z "$REPO_ID" ]; then
  echo "error: could not resolve owner/repo ids for $REPO." >&2
  exit 1
fi

OWNER_NAME="${REPO%%/*}"
REPO_NAME="${REPO##*/}"
SUBJECT="repo:${OWNER_NAME}@${OWNER_ID}/${REPO_NAME}@${REPO_ID}:environment:${ENVIRONMENT_NAME}"
CRED_NAME="github-actions-${ENVIRONMENT_NAME}"
echo "    owner id: $OWNER_ID"
echo "    repo id:  $REPO_ID"
echo "==> federated credential"
echo "    subject: $SUBJECT"

CRED_PARAMS="{
  \"name\": \"${CRED_NAME}\",
  \"issuer\": \"https://token.actions.githubusercontent.com\",
  \"subject\": \"${SUBJECT}\",
  \"audiences\": [\"api://AzureADTokenExchange\"]
}"

# Upsert rather than delete-then-create.
#
# Deleting first leaves a window with no credential at all, and it makes the
# script's failure mode worse: if the create half fails, a previously working
# environment has had its trust removed. `update` mutates in place and keeps the
# credential id stable, so re-running against an existing app is a no-op when
# nothing changed.
#
# Both `update` and `delete` accept the credential *name*, not only its UUID
# (`az ad app federated-credential --help`, verified against az 2.91.0). The
# delete is kept as the fallback for the one case update cannot express: a
# credential that exists with a different shape the API refuses to patch.
if az ad app federated-credential show \
      --id "$APP_ID" --federated-credential-id "$CRED_NAME" >/dev/null 2>&1; then
  if az ad app federated-credential update \
        --id "$APP_ID" \
        --federated-credential-id "$CRED_NAME" \
        --parameters "$CRED_PARAMS" --only-show-errors >/dev/null 2>&1; then
    echo "    updated: $CRED_NAME"
  else
    echo "    update failed; replacing the credential"
    # Not swallowed: if the delete fails here the create below fails loudly too,
    # which is preferable to reporting success with no credential in place.
    az ad app federated-credential delete \
      --id "$APP_ID" \
      --federated-credential-id "$CRED_NAME" \
      --only-show-errors >/dev/null
    az ad app federated-credential create \
      --id "$APP_ID" \
      --parameters "$CRED_PARAMS" --only-show-errors >/dev/null
    echo "    recreated: $CRED_NAME"
  fi
else
  az ad app federated-credential create \
    --id "$APP_ID" \
    --parameters "$CRED_PARAMS" --only-show-errors >/dev/null
  echo "    created: $CRED_NAME"
fi

# Two roles on the resource group only. The template deploys at group scope, so
# nothing here needs subscription rights.
#
# Contributor is NOT sufficient on its own. `.azure/main.bicep` also creates the
# two role assignments the app's identity needs (blob + table on its storage
# account), and creating a role assignment requires
# Microsoft.Authorization/roleAssignments/write — which Contributor excludes. An
# identity with only Contributor therefore fails the deployment at the role
# assignment resource, after having successfully created everything else.
#
# Role Based Access Control Administrator is the narrowest built-in role that can
# assign roles, and it is granted only at this resource group. The alternative
# would be to create the assignments here with the operator's own identity, but
# that splits infrastructure across two tools and breaks an ordinary re-deploy.
echo "==> role assignments on $RESOURCE_GROUP"
SCOPE="/subscriptions/$SUB_ID/resourceGroups/$RESOURCE_GROUP"
for ROLE in "Contributor" "Role Based Access Control Administrator"; do
  if az role assignment list --assignee "$SP_ID" --scope "$SCOPE" \
      --query "[?roleDefinitionName=='$ROLE'].id" -o tsv | grep -q .; then
    echo "    $ROLE: exists"
  else
    az role assignment create \
      --assignee "$SP_ID" \
      --role "$ROLE" \
      --scope "$SCOPE" \
      --only-show-errors >/dev/null
    echo "    $ROLE: created"
  fi
done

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
