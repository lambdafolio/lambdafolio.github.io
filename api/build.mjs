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
import { cp, mkdir, rm } from 'node:fs/promises'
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

console.log('built api/dist')
