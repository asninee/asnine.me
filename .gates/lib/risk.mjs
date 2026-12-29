import fs from 'node:fs'
import path from 'node:path'
import { git } from './util.mjs'
import { loadConfig } from './runner.mjs'

const DEFAULT_RISK = {
  high: [
    '.gates/**',
    '.github/**',
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
    'tsconfig*.json',
    'oxlint.config.*',
    'oxfmt.config.*',
    'knip.json',
    '**/migrations/**',
    '**/migration/**',
    '**/infra/**',
    '**/terraform/**',
    '**/Dockerfile*',
    '**/.env*',
    '**/auth/**',
    '**/security/**',
    '**/secrets/**',
  ],
  low: [
    '**/*.md',
    '**/*.mdx',
    'docs/**',
    '**/test/**',
    '**/tests/**',
    '**/__tests__/**',
    '**/*.test.*',
    '**/*.spec.*',
  ],
  largeFiles: 20,
  largeLines: 500,
}

function globRegex(pattern) {
  let regex = '^'
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          regex += '(?:.*/)?'
          index += 2
        } else {
          regex += '.*'
          index += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (char === '?') {
      regex += '[^/]'
    } else {
      regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${regex}$`)
}

function compile(patterns, fallback) {
  const source = Array.isArray(patterns) ? patterns : fallback
  return source.map(pattern => ({ pattern, regex: globRegex(pattern) }))
}

function classify(file, high, low) {
  const matchedHigh = high.find(entry => entry.regex.test(file))
  if (matchedHigh) return { tier: 'high', reason: matchedHigh.pattern }
  const matchedLow = low.find(entry => entry.regex.test(file))
  if (matchedLow) return { tier: 'low', reason: matchedLow.pattern }
  return { tier: 'medium', reason: 'source' }
}

function diff(root, base) {
  const range = base ? `${base}...HEAD` : 'HEAD'
  const names = git(root, ['diff', '--name-only', '--no-renames', range])
  if (names === null) throw new Error(`risk: could not diff against ${base ?? 'HEAD'}`)
  const stat = git(root, ['diff', '--numstat', '--no-renames', range]) ?? ''
  let lines = 0
  for (const row of stat.split('\n')) {
    if (!row) continue
    const [added, deleted] = row.split('\t')
    if (added && deleted && added !== '-' && deleted !== '-') {
      lines += Number(added) + Number(deleted)
    }
  }
  const files = names.split('\n').filter(Boolean)
  if (!base) {
    const untracked =
      git(root, ['ls-files', '--others', '--exclude-standard']) ?? ''
    for (const file of untracked.split('\n').filter(Boolean)) {
      if (files.includes(file)) continue
      files.push(file)
      try {
        lines += fs.readFileSync(path.join(root, file), 'utf8').split('\n').length
      } catch {
        // Binary/missing untracked files have no line count.
      }
    }
  }
  return { files: files.sort(), lines }
}

export function assess(root, { base, project } = {}) {
  const config = loadConfig(root, project)
  const settings = { ...DEFAULT_RISK, ...(config.risk ?? {}) }
  const high = compile(settings.high, DEFAULT_RISK.high)
  const low = compile(settings.low, DEFAULT_RISK.low)
  const { files, lines } = diff(root, base)
  const details = files.map(file => ({ file, ...classify(file, high, low) }))
  const reasons = []
  let tier = 'low'
  if (details.some(item => item.tier === 'high')) {
    tier = 'high'
    reasons.push('high-risk path')
  } else if (details.some(item => item.tier === 'medium')) {
    tier = 'medium'
    reasons.push('source change')
  } else if (!details.length) {
    reasons.push('no changes')
  }
  if (
    (files.length > settings.largeFiles || lines > settings.largeLines) &&
    tier !== 'high'
  ) {
    tier = 'high'
    reasons.push(
      `large diff (${files.length} files, ${lines} lines; limit ${settings.largeFiles}/${settings.largeLines})`
    )
  }
  return { tier, files: details, lines, reasons, base: base ?? 'working tree' }
}

export function formatRisk(result) {
  const lines = [
    `risk: ${result.tier} (${result.files.length} files, ${result.lines} lines changed)`,
  ]
  if (result.reasons?.length) lines.push(`  reason: ${result.reasons.join('; ')}`)
  for (const item of result.files) {
    lines.push(`  ${item.tier.padEnd(6)} ${item.file}  (${item.reason})`)
  }
  return lines.join('\n')
}
