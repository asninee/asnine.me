import fs from 'node:fs'
import path from 'node:path'
import {
  CODE,
  git,
  isSourceFile,
  readOrNull,
  readStdin,
  rel,
  signed,
  volume,
} from './util.mjs'
import { loadBaseline, newViolations } from './baseline.mjs'
import {
  enabledGateIds,
  loadConfig,
  resolveGates,
  runGates,
} from './runner.mjs'

// Files only a human should change: thresholds, rules, baselines and the hooks that enforce them.
const PROTECTED = [
  /^\.gates\//,
  /^\.oxlintrc\.jsonc?$/,
  /^oxlint\.config\.[cm]?[jt]s$/,
  /^oxfmt\.config\.[cm]?[jt]s$/,
  /^knip\.jsonc?$/,
  /^tsconfig[^/]*\.json$/,
  /^\.claude\/settings\.json$/,
  /^\.github\/workflows\//,
  /^\.git\/hooks\//,
]
const PROTECTED_NAMES = [
  '.gates/',
  '.oxlintrc.json',
  'oxlint.config',
  'oxfmt.config',
  'knip.json',
  'tsconfig',
  '.claude/settings.json',
  '.github/workflows',
  '.git/hooks',
]
const BYPASS =
  /--no-verify|core\.hooksPath|\bgit\b[^|;&]*\bcommit\b[^|;&]*\s-n\b|gates[_-]allow[_-]raise/i
const REDIRECTS = /\d*>&\d+|\d*>\s*\/dev\/null/g
const WRITES = /(>|\bsed\s+-i|\bperl\s+-i|\btee\b|\brm\b|\bmv\b|\bcp\b|\bgit\s+(checkout|restore)\b)/

const decide = (decision, reason) => {
  console.log(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    })
  )
  return 0
}

function recordAttention(root, event) {
  if (process.env.GATES_TELEMETRY === '0') return
  try {
    const raw =
      git(root, ['rev-parse', '--git-path', 'gates-attention.jsonl'])?.trim() ??
      '.git/gates-attention.jsonl'
    const file = path.resolve(root, raw)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`)
  } catch {
    // Attention telemetry must never block the hook.
  }
}

function preHook(root, tool, input) {
  const own = loadConfig(root).protect ?? []
  if (tool === 'Bash') {
    const command = input.command ?? ''
    if (BYPASS.test(command)) {
      return decide(
        'deny',
        'gates: skipping or overriding git hooks is not allowed; fix what the gate reports'
      )
    }
    const touched = [...PROTECTED_NAMES, ...own].find(name =>
      command.includes(name)
    )
    if (touched && WRITES.test(command.replace(REDIRECTS, ''))) {
      return decide(
        'ask',
        `gates: ${touched} sets the quality gates; a human must approve changes to it`
      )
    }
    return 0
  }
  const file = input.file_path ?? input.notebook_path
  if (!file) return 0
  const relFile = rel(root, file)
  if (PROTECTED.some(pattern => pattern.test(relFile)) || own.includes(relFile)) {
    return decide(
      'ask',
      `gates: ${relFile} sets the quality gates; a human must approve changes to it`
    )
  }
  return 0
}

async function postHook(root, input) {
  const file = input.file_path ?? input.path
  if (!file || !CODE.test(file)) return 0
  const relFile = rel(root, file)
  if (relFile.startsWith('..') || relFile.startsWith('node_modules/')) return 0

  const config = loadConfig(root)
  const gates = resolveGates(config)
  const enabled = enabledGateIds(config).filter(id => gates[id])
  const editGates = enabled.filter(id =>
    gates[id].phases?.includes('edit')
  )
  const inSrc = isSourceFile(config, relFile)
  const baseline = loadBaseline(root)
  const results = await runGates(root, editGates, { files: [relFile] })

  // The agent sees what each edit costs in code volume, so less code is visible while it works.
  const delta = inSrc
    ? volume(readOrNull(path.join(root, relFile)) ?? '') -
      volume(git(root, ['show', `HEAD:${relFile}`]) ?? '')
    : 0
  const sizeLine = delta ? `${relFile} volume ${signed(delta)} since HEAD` : ''
  const lines = []
  for (const [name, result] of Object.entries(results)) {
    if (result.skipped || result.failed) continue
    for (const violation of newViolations(
      result.violations,
      baseline[name]
    ).slice(0, 8)) {
      lines.push(
        `${violation.file}${violation.line ? `:${violation.line}` : ''} ${name} ${violation.rule} ${violation.msg ?? ''}`.trimEnd()
      )
    }
  }
  recordAttention(root, {
    at: new Date().toISOString(),
    type: 'edit',
    file: relFile,
    delta,
    failed: lines.length > 0,
  })
  if (!lines.length) {
    if (sizeLine) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: `gates: ${sizeLine}`,
          },
        })
      )
    }
    return 0
  }
  console.error(
    `gates: fix before moving on\n${[...lines, sizeLine].filter(Boolean).join('\n')}`
  )
  return 2
}

export async function hook(root, phase) {
  const event = readStdin()
  const input = event.tool_input ?? {}
  if (phase === 'pre') return preHook(root, event.tool_name, input)
  return postHook(root, input)
}
