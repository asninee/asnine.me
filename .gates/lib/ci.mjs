import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKFLOWS = '.github/workflows'
const DEFAULT_SCRIPT = '.gates/gates.mjs'

function template(name) {
  return fs.readFileSync(path.join(REPO_ROOT, 'templates', name), 'utf8')
}

export function detectPackageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm'
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn'
  if (fs.existsSync(path.join(root, 'bun.lock')) || fs.existsSync(path.join(root, 'bun.lockb'))) return 'bun'
  return 'npm'
}

function pnpmVersion(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    const match = /^pnpm@([^+]+)/.exec(pkg.packageManager ?? '')
    if (match) return match[1]
  } catch {
    // fall through to default
  }
  return '12.3.4'
}

function cacheSteps(cache) {
  const entries = Array.isArray(cache) ? cache : []
  return entries.flatMap((entry, index) => {
    if (!entry?.path || !entry?.key) {
      throw new Error('gates ci: each ci.cache entry needs path and key')
    }
    const id = `gates-cache-${index}`
    const lines = [
      '      - uses: actions/cache@v6.1.0',
      `        id: ${id}`,
      '        with:',
      `          path: ${JSON.stringify(entry.path)}`,
      `          key: ${JSON.stringify(entry.key)}`,
    ]
    const restore = Array.isArray(entry.restore) ? entry.restore : entry.restore ? [entry.restore] : []
    if (restore.length) {
      lines.push(`      - if: steps.${id}.outputs.cache-hit != 'true'`, '        run: |')
      for (const command of restore) lines.push(`          ${command}`)
    }
    return lines
  }).join('\n')
}

export function renderCi(root, config = {}) {
  const ci = config.ci && typeof config.ci === 'object' ? config.ci : {}
  const pm = detectPackageManager(root)
  const script = typeof ci.script === 'string' ? ci.script : DEFAULT_SCRIPT
  const mode = ci.mode === 'reusable' ? 'reusable' : 'standalone'
  const templateName = `gates.${pm === 'pnpm' ? 'pnpm' : 'npm'}.yml`
  let gates = template(templateName)
    .replaceAll('__PNPM_VERSION__', pnpmVersion(root))
    .replaceAll('__SCRIPT__', script)
    .replaceAll('__CACHE_STEPS__', cacheSteps(ci.cache))
  if (mode === 'reusable') {
    gates = gates.replace(
      'on:\n  push:\n  pull_request:\n  workflow_call:',
      'on:\n  workflow_call:'
    )
  }
  const review = template('gates.review.yml')
    .replaceAll('__SCRIPT__', script)
    .replaceAll('__TRUSTED_DIR__', path.posix.dirname(script))
    .replaceAll(
      '__TRUSTED_PATHS__',
      path.posix.dirname(script) === '.' ? `${script} lib` : path.posix.dirname(script)
    )
  return {
    [`${WORKFLOWS}/gates.yml`]: { content: gates, template: templateName, mode },
    [`${WORKFLOWS}/gates-review.yml`]: {
      content: review,
      template: 'gates.review.yml',
      mode,
    },
  }
}

export function hashText(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

export function readManifest(root) {
  const file = path.join(root, '.gates', 'manifest.json')
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function writeManifest(root, manifest) {
  const file = path.join(root, '.gates', 'manifest.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
}

function currentFile(root, file) {
  const target = path.join(root, file)
  if (!fs.existsSync(target)) return null
  return fs.readFileSync(target, 'utf8')
}

export function ciStatus(root, config, manifest) {
  const files = renderCi(root, config)
  const recorded = manifest?.workflows ?? {}
  return Object.entries(files).map(([file, expected]) => {
    const current = currentFile(root, file)
    if (current === null) return { file, status: 'missing' }
    const currentHash = hashText(current)
    const record = recorded[file]?.sha256
    if (current === expected.content) return { file, status: 'ok' }
    if (!record) return { file, status: 'custom' }
    if (currentHash === record) return { file, status: 'stale' }
    return { file, status: 'modified' }
  })
}

function writeFile(root, file, content) {
  const target = path.join(root, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

export function applyCi(root, config, manifest, { force = false } = {}) {
  const files = renderCi(root, config)
  const recorded = manifest?.workflows ?? {}
  const next = { ...recorded }
  const notes = []
  for (const [file, expected] of Object.entries(files)) {
    const current = currentFile(root, file)
    const currentHash = current === null ? null : hashText(current)
    const record = recorded[file]?.sha256
    if (current !== null && !force) {
      if (current === expected.content) {
        notes.push(`ok       ${file}`)
        next[file] = { template: expected.template, sha256: hashText(expected.content) }
        continue
      }
      if (!record) {
        notes.push(`kept     ${file} (custom)`)
        continue
      }
      if (currentHash !== record) {
        notes.push(`kept     ${file} (modified)`)
        continue
      }
    }
    writeFile(root, file, expected.content)
    next[file] = { template: expected.template, sha256: hashText(expected.content) }
    notes.push(`wrote    ${file}`)
  }
  manifest.workflows = next
  writeManifest(root, manifest)
  return notes
}

export function recordInitWorkflows(root, config, manifest, notes) {
  const files = renderCi(root, config)
  const previous = manifest.workflows ?? {}
  const workflows = {}
  for (const [file, expected] of Object.entries(files)) {
    const target = path.join(root, file)
    if (!fs.existsSync(target)) {
      writeFile(root, file, expected.content)
      workflows[file] = { template: expected.template, sha256: hashText(expected.content) }
      notes.push(`wrote    ${file}`)
      continue
    }
    const current = fs.readFileSync(target, 'utf8')
    const currentHash = hashText(current)
    const recorded = previous[file]?.sha256
    if (current === expected.content) {
      workflows[file] = { template: expected.template, sha256: currentHash }
      notes.push(`ok       ${file}`)
    } else if (recorded && recorded === currentHash) {
      workflows[file] = previous[file]
      notes.push(`kept     ${file}`)
    } else {
      notes.push(`kept     ${file}`)
    }
  }
  manifest.workflows = workflows
  return manifest
}
