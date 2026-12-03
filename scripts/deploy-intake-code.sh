#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

RG="${RESOURCE_GROUP:-lambdafolio-prod-rg}"
APP="${FUNCTION_APP_NAME:-lambdafolio-prod-intake}"

echo "==> building api/dist (typecheck + tsc + runtime files)"
(cd api && npm run build)

echo "==> staging production dependencies"
rm -rf build/deps api/dist/node_modules
mkdir -p build/deps api/dist/node_modules
cp api/package.json api/package-lock.json build/deps/
(cd build/deps && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
cp -r build/deps/node_modules/. api/dist/node_modules/
rm -rf build/deps
echo "    modules: $(find api/dist/node_modules -maxdepth 1 -mindepth 1 | wc -l)"

echo "==> packaging"
rm -f build/intake.zip
mkdir -p build
for required in package.json host.json api/src/functions; do
  [ -e "api/dist/$required" ] || { echo "error: api/dist/$required missing" >&2; exit 1; }
done
(cd api/dist && zip -qr "$OLDPWD/build/intake.zip" .)
ls -lh build/intake.zip

echo "==> deploying to $APP (package deployment)"
az functionapp deployment source config-zip \
  --resource-group "$RG" \
  --name "$APP" \
  --src build/intake.zip \
  --timeout 600

echo "    done"
