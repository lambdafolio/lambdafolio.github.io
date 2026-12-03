// Flex Consumption plan + Function App for the suggestion-intake API.
//
// ## Why Flex Consumption
//
// The previous revision used Linux Consumption, which caps Node at **22**
// ("Node.js 22 is the last version supported on the Linux Consumption plan").
// Flex Consumption supports Node 22, 24 and 26, and drops the Azure Files
// dependency that forced a key-based storage connection. That is the whole
// reason for this file's shape.
//
// ## What changed structurally
//
// Flex Consumption is a different resource contract, not a bigger SKU:
//   - plan sku `FC1`, kind `functionapp`, Linux only
//   - `siteConfig` is replaced by `functionAppConfig` (runtime, scale, deployment)
//   - `linuxFxVersion`, `dailyMemoryTimeQuota` and `functionAppScaleLimit` are
//     deprecated on this plan; scale is `maximumInstanceCount` instead
//   - the code package is referenced from a blob container
//   - **in-place migration is not supported** — the app must be recreated
//
// ## Deployment note
//
// This template creates the *shape* of the app. The code package is uploaded by
// the separate deploy step, which writes the zip into the `packages` container
// that `functionAppConfig.deployment` points at. Infra and code therefore still
// run in one ordered job.

@description('Short name used to build every resource name. Lowercase; kept short so derived names stay within Azure length limits.')
@minLength(3)
@maxLength(12)
param baseName string = 'lambdafolio'

@description('Environment token, e.g. prod.')
@minLength(2)
@maxLength(8)
param environment string = 'prod'

@description('DOTENV_PRIVATE_KEY_PRODUCTION. Unlocks .env.production at runtime; this is the only secret the app holds.')
@secure()
param dotenvPrivateKeyProduction string

// GitHub authentication is a GitHub App, not a personal access token: a PAT is
// capped at 366 days by org policy and dies with the person, while the App key
// does not expire and authors issues as a bot.
@description('GitHub App ID (numeric).')
param githubAppId string = ''

@description('GitHub App private key, PEM. Signs the JWT used to mint installation tokens.')
@secure()
param githubAppPrivateKey string = ''

@description('Org that owns the App installation, e.g. "lambdafolio".')
param githubAppInstallationOwner string = 'lambdafolio'

@description('GitHub App OAuth client id. Enables the sign-in submission path.')
param githubAppClientId string = ''

@description('GitHub App OAuth client secret. Never leaves this app; also seals the OAuth state.')
@secure()
param githubAppClientSecret string = ''

@description('Allowed browser origin for CORS. The site origin in production.')
param allowedOrigin string = 'https://lambdafolio.github.io'

// Node 24 is the current LTS ("Krypton") and is supported on Flex Consumption.
// Functions' supported set on this plan is 22/24/26; 24 is the conservative
// current-LTS choice.
@description('Node.js major version. Flex Consumption supports 22, 24 and 26.')
@allowed([
  '22'
  '24'
  '26'
])
param nodeVersion string = '24'

@description('Instance memory in MB. Flex allows 512, 2048 or 4096; 2048 is the recommended default.')
@allowed([
  512
  2048
  4096
])
param instanceMemoryMB int = 2048

@description('Maximum on-demand instances. This workload is a handful of requests a day, so 3 bounds the blast radius of a spike. Flex allows 1-1000.')
@minValue(1)
@maxValue(1000)
param maximumInstanceCount int = 3

var name = '${baseName}-${environment}'
var functionAppName = '${name}-intake'
var storageName = replace('${baseName}${environment}sa', '-', '')

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: resourceGroup().location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    networkAcls: {
      defaultAction: 'Allow'
      bypass: 'AzureServices'
    }
  }
}

// The deployment package lives in a blob container. Flex Consumption reads the
// zip from here rather than mounting an Azure Files share, which is what removes
// the Azure Files / managed-identity conflict.
//
// Declared as an explicit `blobServices` child rather than a nested `parent:
// storage`, because the container is a *grandchild* of the account — Bicep's
// `parent` must be the immediately-enclosing type.
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource packageContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'packages'
  properties: {
    publicAccess: 'None'
  }
}

// One app per Flex Consumption plan — a platform constraint, not a choice.
resource plan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: '${functionAppName}-plan'
  location: resourceGroup().location
  sku: {
    name: 'FC1'
    tier: 'FlexConsumption'
  }
  kind: 'functionapp'
  properties: {
    reserved: true // Flex Consumption is Linux only.
  }
}

resource app 'Microsoft.Web/sites@2024-04-01' = {
  name: functionAppName
  location: resourceGroup().location
  kind: 'functionapp,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    functionAppConfig: {
      runtime: {
        name: 'node'
        version: nodeVersion
      }
      scaleAndConcurrency: {
        instanceMemoryMB: instanceMemoryMB
        maximumInstanceCount: maximumInstanceCount
      }
      // The package is pulled by the app's own identity, so no SAS or account key
      // has to be rotated. The deploy step uploads the zip to this container.
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${storage.properties.primaryEndpoints.blob}${packageContainer.name}'
          authentication: {
            type: 'SystemAssignedIdentity'
          }
        }
      }
    }
    siteConfig: {
      // `siteConfig` still carries CORS and TLS on this API version; runtime,
      // scale and deployment moved to `functionAppConfig`.
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
      cors: {
        allowedOrigins: [
          allowedOrigin
        ]
      }
      appSettings: [
        // Only what `functionAppConfig` cannot express lives here.
        //
        // No `FUNCTIONS_EXTENSION_VERSION` or `FUNCTIONS_WORKER_RUNTIME`: both
        // are in the "Flex Consumption plan deprecations" list (functions-app-
        // settings). The runtime version is managed by the platform and the
        // worker language is `functionAppConfig.runtime`; setting them can make
        // Flex reject the app configuration outright.
        //
        // No `linuxFxVersion` / `WEBSITE_NODE_DEFAULT_VERSION` (runtime is
        // `functionAppConfig.runtime`) and no `WEBSITE_RUN_FROM_PACKAGE`
        // (deployment is a blob container reference).

        // Host storage.
        //
        // `functionAppConfig.deployment.storage` configures the *package*
        // container; it does not tell the host where to put its own state (keys,
        // timer bookkeeping, durable history, checkpoints). Without a host
        // storage connection the app provisions with none and fails at startup.
        // Identity-based, so no account key is stored in an app setting; the blob
        // role assignment below covers it. `__accountName` is the only form of
        // this connection that must not be used for other settings.
        { name: 'AzureWebJobsStorage__accountName', value: storage.name }
        { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }
        {
          // The ONLY secret the app holds. dotenvx uses it at startup to decrypt
          // the committed .env.production ciphertext, where OLLAMA_API_KEY lives.
          name: 'DOTENV_PRIVATE_KEY_PRODUCTION'
          value: dotenvPrivateKeyProduction
        }
        { name: 'GITHUB_APP_ID', value: githubAppId }
        { name: 'GITHUB_APP_PRIVATE_KEY', value: githubAppPrivateKey }
        { name: 'GITHUB_APP_INSTALLATION_OWNER', value: githubAppInstallationOwner }
        // OAuth (user-to-server) credentials. Empty here disables the sign-in
        // submission path (/api/submit answers 501) and leaves the bot-authored
        // path working, so a missing secret degrades instead of breaking.
        { name: 'GITHUB_APP_CLIENT_ID', value: githubAppClientId }
        { name: 'GITHUB_APP_CLIENT_SECRET', value: githubAppClientSecret }
        { name: 'GITHUB_REPO', value: 'lambdafolio/lambdafolio.github.io' }
        { name: 'ALLOWED_ORIGIN', value: allowedOrigin }
        // Salt for the hashed-IP rate limiter (see api/src/rate-limit.ts).
        { name: 'RATE_LIMIT_SALT', value: baseName }
        // The rate limiter's table connection, authenticated by the app identity
        // — hence the table role assignment below.
        { name: 'RATE_LIMIT_STORAGE__accountName', value: storage.name }
        { name: 'RATE_LIMIT_STORAGE__credential', value: 'managedidentity' }
        { name: 'RATE_LIMIT_STORAGE__tableServiceUri', value: storage.properties.primaryEndpoints.table }
      ]
    }
  }
}

// Roles the app's identity needs, all scoped to the storage account rather than
// the subscription:
//
//   blob  — read the deployment package (functionAppConfig.deployment) AND read
//           and write the host's own blobs (AzureWebJobsStorage)
//   table — the rate limiter's counters, and the host's own table state
//
// The template creates these, so the deploying identity must be able to write
// role assignments. `scripts/bootstrap-intake-oidc.sh` therefore grants
// Role Based Access Control Administrator — not just Contributor, which cannot
// assign roles.
resource blobRoleAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, app.id, 'blob')
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b') // Storage Blob Data Owner
    principalId: app.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource tableRoleAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, app.id, 'table')
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3') // Storage Table Data Contributor
    principalId: app.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

output functionAppName string = app.name
output functionAppHostName string = app.properties.defaultHostName
output functionAppPrincipalId string = app.identity.principalId
output storageAccountName string = storage.name
output packageContainerName string = packageContainer.name
output nodeRuntime string = 'node ${nodeVersion}'
