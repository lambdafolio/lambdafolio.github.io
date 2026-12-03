/**
 * Build the intake API: compile TypeScript, then stage the non-code files the
 * compiled output reads at runtime.
 *
 * Why staging is part of the build rather than the deploy script: the shared
 * pipeline modules resolve the repo root from `import.meta.url`. When they are
 * compiled into `dist/`, that root becomes `dist/` — so `dist/` must look like
 * the repository, or `loadCorpus()` fails with ENOENT on `content/languages`.
 * Staging here means "the build output is runnable" is true by construction,
 * instead of being a property the deploy script happens to preserve.
 */
import { cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const apiDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(apiDir, '..')
const dist = join(apiDir, 'dist')

await rm(dist, { recursive: true, force: true })

// 1. Compile: tsc emits dist/api/src/... and dist/scripts/....
execFileSync('npx', ['tsc', '-p', join(apiDir, 'tsconfig.json')], {
  cwd: repoRoot,
  stdio: 'inherit'
})

// 2. Stage what the pipeline reads at runtime, at the paths it expects
//    relative to the package root.
const files = [
  'content.config.ts',
  'app/utils/taxonomy.ts',
  'app/utils/slugify.ts',
  'app/data/taxonomy.generated.ts'
]

for (const rel of files) {
  const target = join(dist, rel)
  await mkdir(dirname(target), { recursive: true })
  await cp(join(repoRoot, rel), target)
}

await mkdir(join(dist, 'content'), { recursive: true })
await cp(join(repoRoot, 'content/languages'), join(dist, 'content/languages'), { recursive: true })

// 3. The ciphertext, decrypted at runtime (see api/src/env.ts).
await cp(join(repoRoot, '.env.production'), join(dist, '.env.production'))

// 4. Host metadata at the package root.
//
// Both files belong here rather than in the deploy workflow, because `dist/` IS
// the deployment package root and this script's contract is that the output is
// runnable. `package.json.main` is what tells the Node v4 worker which modules
// register the HTTP functions — without it the package loads and every route
// 404s. `host.json` is the Functions host's own configuration.
//
// Staging them here also means a local deploy and the workflow ship the same
// metadata, instead of one of them quietly depending on a step the other lacks.
const manifest = JSON.parse(await readFile(join(apiDir, 'package.json'), 'utf8'))

// `main` must point at the compiled functions relative to the package root.
// Keeping the source path would make the worker look for `api/src/functions/*.js`
// in a tree that only has `.ts`, so the entry would resolve to nothing.
manifest.main = 'api/src/functions/*.js'

// A runtime manifest lists only what the deployed code imports; devDependencies
// (typescript, @types/node) are build-time tools and do not ship.
delete manifest.devDependencies
delete manifest.scripts

await writeFile(
  join(dist, 'package.json'),
  `${JSON.stringify(manifest, null, 2)}\n`
)
await cp(join(apiDir, 'host.json'), join(dist, 'host.json'))

console.log('built api/dist')
