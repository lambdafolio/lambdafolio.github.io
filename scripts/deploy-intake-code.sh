#!/usr/bin/env bash
# Build and deploy the intake API to Flex Consumption.
#
# Flex Consumption does not support `config-zip`, external package URL, or source
# control: **package deployment** (the platform API is `OneDeploy`) is the only
# code-deployment technology it supports. Push tools do not write to the
# deployment container directly either — they hand the package to the app's
# deployment endpoint, which validates it, stores it, and records it as active.
#
# An earlier version of this script PUT a zip into the container and restarted
# the app. That deploys nothing: the platform has no record of the package, so a
# fresh app stays undeployed and an existing one keeps its old code, while the
# restart returns 200 and looks like success.
set -euo pipefail
cd "$(dirname "$0")/.."

RG="${RESOURCE_GROUP:-lambdafolio-prod-rg}"
APP="${FUNCTION_APP_NAME:-lambdafolio-prod-intake}"

echo "==> building api/dist (typecheck + tsc + runtime files)"
# Stages the compiled functions, the corpus/taxonomy files, .env.production, and
# the package root metadata (package.json with its `main`, and host.json).
(cd api && npm run build)

echo "==> staging production dependencies"
# The package is served read-only from the deployment container, so the platform
# never runs `npm install`; the worker has to find its modules inside the zip.
# Installing from api/package-lock.json keeps the versions the tests ran against,
# and `--omit=dev` leaves out typescript and @types/node, which are build tools.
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
az functionapp deploy \
  --resource-group "$RG" \
  --name "$APP" \
  --src-path build/intake.zip \
  --type zip \
  --restart true \
  --timeout 600000

echo "    done"
