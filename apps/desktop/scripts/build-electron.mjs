import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bundleOnly = process.argv.includes('--bundle-only')

const shared = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  absWorkingDir: desktopRoot,
  logLevel: 'info',
}

await esbuild.build({
  ...shared,
  entryPoints: ['electron/main.ts'],
  outfile: 'electron-dist/main.cjs',
})

await esbuild.build({
  ...shared,
  entryPoints: ['electron/preload.ts'],
  outfile: 'electron-dist/preload.cjs',
})

if (bundleOnly) {
  process.exit(0)
}

const require = createRequire(path.join(desktopRoot, 'package.json'))
const builderCli = require.resolve('electron-builder/cli.js')
const configPath = path.join(desktopRoot, 'electron-builder.yml')
const builderArgs = process.argv.slice(2).filter((arg) => arg !== '--bundle-only')
const env = { ...process.env }
// An empty CSC_LINK is not "unset". electron-builder then treats it as a
// certificate file and fails with "<desktop dir> not a file".
if (!env.CSC_LINK) {
  delete env.CSC_LINK
  delete env.CSC_KEY_PASSWORD
}
// Local Apple Development identity. electron-builder only auto-selects Developer ID,
// so an ad-hoc resign would change the keychain cdhash and prompt on every install.
const cscName = env.CSC_NAME || cscNameFromFile(path.join(desktopRoot, '.env'))
if (cscName) env.CSC_NAME = cscName
const result = spawnSync(
  process.execPath,
  [builderCli, '--config', configPath, '--publish', 'never', ...builderArgs],
  {
    cwd: desktopRoot,
    stdio: 'inherit',
    env,
  },
)

if (result.error) {
  console.error(result.error)
  process.exit(1)
}
if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1)

if (process.platform === 'darwin' && cscName) {
  for (const app of strideApps(path.join(desktopRoot, 'release'))) {
    const signed = spawnSync('codesign', ['--force', '--deep', '--sign', cscName, app], { stdio: 'inherit' })
    if ((signed.status ?? 1) !== 0) process.exit(signed.status ?? 1)
  }
}

process.exit(0)

function cscNameFromFile(file) {
  if (!existsSync(file)) return ''
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('CSC_NAME=')) continue
    return trimmed.slice('CSC_NAME='.length).trim().replace(/^["']|["']$/g, '')
  }
  return ''
}

function strideApps(releaseDir) {
  if (!existsSync(releaseDir)) return []
  const apps = []
  for (const entry of readdirSync(releaseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const app = path.join(releaseDir, entry.name, 'Stride.app')
    if (existsSync(app)) apps.push(app)
  }
  return apps
}
