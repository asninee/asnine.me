import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CODE, DIR, MAX_SHOWN, git, rel } from './util.mjs'
import { BUILTIN_GATES, PRESETS, makeCommandGate } from './gates.mjs'
import { MAP_FILE, refreshMap } from './graph.mjs'
import {
  counts,
  dirtyFiles,
  guardBase,
  guardStaged,
  loadBaseline,
  newViolations,
  reportRaised,
  writeBaseline,
} from './baseline.mjs'

const DEFAULT_CONFIG = {
  preset: 'minimal',
  src: ['src'],
  tests: ['test'],
  crap: { threshold: 10 },
  dup: { threshold: 0.82 },
}

export function loadConfig(root) {
  const file = path.join(root, DIR, 'config.json')
  const exists = fs.existsSync(file)
  const user = exists ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  const config = {
    ...DEFAULT_CONFIG,
    ...user,
    crap: { ...DEFAULT_CONFIG.crap, ...user.crap },
    dup: { ...DEFAULT_CONFIG.dup, ...user.dup },
  }
  if (config.gates === undefined) {
    config.gates = exists
      ? (PRESETS[config.preset] ?? PRESETS.minimal)
      : [...Object.keys(BUILTIN_GATES), 'verify']
  }
  return config
}

export function resolveGates(config) {
  const gates = { ...BUILTIN_GATES }
  for (const [id, spec] of Object.entries(config.commands ?? {})) {
    gates[id] = makeCommandGate(id, spec)
  }
  if (!gates.verify) {
    gates.verify = config.verify
      ? makeCommandGate('verify', config.verify)
      : { phases: ['prepush', 'ci'], needs: {}, async run() { return { violations: [] } } }
  }
  return gates
}

export function enabledGateIds(config) {
  const custom = Object.keys(config.commands ?? {})
  if (config.verify) custom.push('verify')
  return [...new Set([...(config.gates ?? PRESETS[config.preset] ?? PRESETS.minimal), ...custom])]
}

export function needs(root, key) {
  const config = loadConfig(root)
  const gates = resolveGates(config)
  const ids = enabledGateIds(config).filter(id => gates[id])
  return [...new Set(ids.flatMap(id => gates[id].needs?.[key] ?? []))]
}

export function runGates(root, names, { files, staged = false, base } = {}) {
  const config = loadConfig(root)
  const gates = resolveGates(config)
  const enabled = new Set(enabledGateIds(config))
  const ctx = { root, config, files, staged, base }
  const timed = async name => {
    const start = performance.now()
    const result = await gates[name].run(ctx)
    return [name, { ...result, ms: performance.now() - start }]
  }
  const selected = names.filter(name => enabled.has(name) && gates[name])
  return Promise.all(selected.map(timed)).then(entries =>
    Object.fromEntries(entries)
  )
}

// Pre-push checks the commit being pushed, so uncommitted work never blocks a push. The worktree
// borrows node_modules and command `needs` inputs, which git does not track, from this checkout.
async function checkAt(root, ref, opts) {
  const sha = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim()
  if (!sha) {
    console.error(`no commit ${ref}`)
    process.exit(1)
  }
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-at-'))
  if (git(root, ['worktree', 'add', '--detach', tree, sha]) === null) {
    console.error(`could not check out ${ref} in ${tree}`)
    process.exit(1)
  }
  const treeConfig = loadConfig(tree)
  const treeGates = resolveGates(treeConfig)
  const needed = [
    ...new Set(
      enabledGateIds(treeConfig).flatMap(id => treeGates[id]?.needs?.paths ?? [])
    ),
  ]
  const links = ['node_modules', ...needed]
    .map(item => [path.join(root, item), path.join(tree, item)])
    .filter(([from, to]) => fs.existsSync(from) && !fs.existsSync(to))
  try {
    for (const [from, to] of links) {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.symlinkSync(from, to)
    }
    return await check(tree, { ...opts, at: undefined })
  } finally {
    for (const [, to] of links) fs.rmSync(to, { force: true })
    git(root, ['worktree', 'remove', '--force', tree])
  }
}

const took = result => `  (${(result.ms / 1000).toFixed(1)}s)`

export async function check(root, opts) {
  if (opts.at) return checkAt(root, opts.at, opts)
  const config = loadConfig(root)
  const gates = resolveGates(config)
  const enabled = new Set(enabledGateIds(config))
  const baseline = loadBaseline(root)
  const phase =
    opts.phase ??
    (opts.file ? 'edit' : opts.staged ? 'precommit' : opts.at ? 'prepush' : 'ci')
  let names
  if (opts.all) names = enabledGateIds(config)
  else if (opts.gate) names = opts.gate
  else {
    names = enabledGateIds(config).filter(id =>
      gates[id]?.phases?.includes(phase)
    )
  }
  names = names.filter(id => enabled.has(id) && gates[id])
  let files
  let failed = false

  if (opts.file) {
    files = [rel(root, opts.file)]
  } else if (opts.staged) {
    const staged = (
      git(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']) ?? ''
    )
      .split('\n')
      .filter(Boolean)
    files = staged.filter(
      file => CODE.test(file) && !file.startsWith(`${DIR}/`)
    )
    failed = guardStaged(root, staged) || failed
  }
  if (opts.base) failed = guardBase(root, opts.base) || failed

  const results = await runGates(root, names, {
    files,
    staged: Boolean(opts.staged),
    base: opts.base,
  })

  for (const [name, result] of Object.entries(results)) {
    if (result.skipped) {
      console.log(
        `${name.padEnd(8)}${opts.strict ? 'FAIL' : 'skip'}  ${result.skipped}${took(result)}`
      )
      failed = failed || Boolean(opts.strict)
      continue
    }
    if (result.failed) {
      console.log(`${name.padEnd(8)}FAIL  ${result.failed}${took(result)}`)
      failed = true
      continue
    }
    const scoped =
      files && gates[name].fileScoped !== false
        ? result.violations.filter(violation =>
            files.includes(violation.file)
          )
        : result.violations
    const fresh = gates[name].unbaselined
      ? scoped
      : newViolations(scoped, baseline[name])
    const known = scoped.length - fresh.length
    if (!fresh.length) {
      console.log(
        `${name.padEnd(8)}ok    ${result.note ?? (known ? `${known} in baseline` : 'clean')}${took(result)}`
      )
      continue
    }
    failed = true
    console.log(
      `${name.padEnd(8)}FAIL  ${fresh.length} new${known ? `, ${known} in baseline` : ''}${took(result)}`
    )
    for (const violation of fresh.slice(0, MAX_SHOWN)) {
      console.log(
        `  ${violation.file}${violation.line ? `:${violation.line}` : ''}  ${violation.rule}  ${violation.msg ?? ''}`.trimEnd()
      )
    }
    if (fresh.length > MAX_SHOWN) {
      console.log(
        `  ... ${fresh.length - MAX_SHOWN} more (gates check --gate ${name})`
      )
    }
  }
  if (!opts.file && !opts.staged) reportTightening(baseline, results)
  return failed ? 1 : 0
}

export function reportTightening(baseline, results) {
  let fixed = 0
  for (const [name, result] of Object.entries(results)) {
    if (result.skipped || result.failed || !baseline[name]) continue
    const now = counts(result.violations)
    for (const [key, count] of Object.entries(baseline[name])) {
      fixed += Math.max(0, count - (now[key] ?? 0))
    }
  }
  if (fixed) {
    console.log(
      `${fixed} baseline violation(s) fixed; run gates baseline to lock that in`
    )
  }
}

export async function baselineCmd(root, opts) {
  const config = loadConfig(root)
  const gates = resolveGates(config)
  const names = (opts.gate ?? enabledGateIds(config)).filter(
    name => gates[name] && !gates[name].unbaselined
  )
  const old = loadBaseline(root)
  const dirty = dirtyFiles(root)
  const results = await runGates(root, names, {})
  const next = { ...old }
  for (const [name, result] of Object.entries(results)) {
    if (result.skipped || result.failed) {
      console.log(
        `${name.padEnd(8)}${result.skipped ? 'skip' : 'FAIL'}  ${result.skipped ?? result.failed} (baseline kept)`
      )
      continue
    }
    const now = counts(result.violations)
    if (opts.reset || !old[name]) next[name] = now
    else {
      next[name] = Object.fromEntries(
        Object.entries(old[name])
          .map(([key, count]) => [
            key,
            dirty.has(key.split('\t')[0]) ? count : Math.min(count, now[key] ?? 0),
          ])
          .filter(([, count]) => count > 0)
      )
    }
    const fromDirty = [
      ...new Set(
        Object.keys(now)
          .map(key => key.split('\t')[0])
          .filter(file => dirty.has(file))
      ),
    ]
    if (fromDirty.length) {
      console.log(
        `${name.padEnd(8)}warn  ${fromDirty.join(', ')} uncommitted: ${opts.reset || !old[name] ? 'counted from the working tree; CI may disagree' : 'counts kept'}`
      )
    }
    const total = Object.values(next[name]).reduce((sum, count) => sum + count, 0)
    console.log(`${name.padEnd(8)}${total} violation(s) in baseline`)
  }
  writeBaseline(root, next)
}

export async function mapCmd(root) {
  if (!fs.existsSync(path.join(root, 'kb'))) {
    console.error('no kb/ here; the module map is written into a kb (agent-kb)')
    process.exit(1)
  }
  const config = loadConfig(root)
  const result = await refreshMap(root, config)
  if (result === 'wrote') console.log(`wrote ${MAP_FILE}`)
  else if (result === 'current') console.log(`${MAP_FILE} is current`)
  else console.error(`map: ${result.skipped ?? result.failed}`)
  return result === 'wrote' || result === 'current' ? 0 : 1
}

// Keep reportRaised exported from runner for callers that used it from the old entry.
export { reportRaised }
