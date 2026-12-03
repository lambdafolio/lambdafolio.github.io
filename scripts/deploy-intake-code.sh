#!/usr/bin/env bash
# Build and deploy the intake API to Flex Consumption.
#
# On Flex Consumption there is no `config-zip` deployment: the app reads its
# package from a blob container that `functionAppConfig.deployment` points at
# (see .azure/main.bicep). So this is simpler than the Consumption version it
# replaces — build, upload, restart — and needs no publishing credentials.
set -euo pipefail
cd "$(dirname "$0")/.."

SUB="${SUB:-3dd3fcda-c9bc-411f-8212-22ab14e33e22}"
RG="${RESOURCE_GROUP:-lambdafolio-prod-rg}"
APP="${FUNCTION_APP_NAME:-lambdafolio-prod-intake}"
SA="${STORAGE_ACCOUNT:-lambdafolioprodsa}"
CONTAINER="${CONTAINER:-packages}"
API_STORAGE='2023-05-01'
API_WEB='2024-04-01'
ARM="https://management.azure.com/subscriptions/$SUB/resourceGroups/$RG/providers"

echo "==> building api/dist (typecheck + tsc + runtime files)"
(cd api && npm run build)

echo "==> packaging"
rm -f build/intake.zip
mkdir -p build
(cd api/dist && zip -qr "$OLDPWD/build/intake.zip" .)
ls -lh build/intake.zip

echo "==> uploading to $SA/$CONTAINER"
# A container SAS minted by Azure. Hand-rolled signing got 403s twice; letting
# ARM sign removes a whole class of bug.
BLOB="intake-$(date +%Y%m%d%H%M%S).zip"
EXPIRY=$(date -u -d '+1 day' +%Y-%m-%dT%H:%M:%SZ)
START=$(date -u -d '-1 hour' +%Y-%m-%dT%H:%M:%SZ)

SAS=$(az rest --method post \
        --url "${ARM}/Microsoft.Storage/storageAccounts/$SA/listServiceSas?api-version=$API_STORAGE" \
        --body "{\"canonicalizedResource\":\"/blob/$SA/$CONTAINER\",\"signedResource\":\"c\",\"signedPermission\":\"rwlc\",\"signedProtocol\":\"https\",\"signedVersion\":\"2023-05-01\",\"signedExpiry\":\"$EXPIRY\",\"signedStart\":\"$START\"}" \
        --headers 'Content-Type=application/json' \
        --query serviceSasToken -o tsv | tr -d '\r\n')

URL="https://$SA.blob.core.windows.net/$CONTAINER/$BLOB?$SAS"
CODE=$(curl -sS -X PUT "$URL" -H "x-ms-blob-type: BlockBlob" \
  -H "Content-Type: application/zip" --data-binary @"build/intake.zip" \
  -o /tmp/put.out -w '%{http_code}')
echo "    upload: $CODE"
if [ "$CODE" != "201" ]; then
  echo "error: upload failed" >&2; head -c 400 /tmp/put.out >&2; exit 1
fi

echo "==> restarting the app so it picks up the new package"
az rest --method post --url "${ARM}/Microsoft.Web/sites/$APP/restart?api-version=$API_WEB" -o none
echo "    done"
