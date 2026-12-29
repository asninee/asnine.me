import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CODE, DIR, MAX_SHOWN, changedSince, git, rel, worktreeHash } from './util.mjs'
import { BUILTIN_GATES, PRESETS, makeCommandGate } from './gates.mjs'
import {
  counts,
  dirtyFiles,
  guardBase,
  guardStaged,
  loadBaseline,
  newViolations,
  writeBaseline,
} from './baseline.mjs'

const COVERAGE_THRESHOLDS = {
  lines: 80,
  functions: 80,
  branches: 80,
  statements: 80,
}

const DEFAULT_CONFIG = {
  src: ['src'],
  tests: ['test'],
  crap: { threshold: 10 },
  coverage: { thresholds: COVERAGE_THRESHOLDS },
}

export function loadConfig(root, project) {
  const file = path.join(root, DIR, 'config.json')
  const exists = fs.existsSync(file)
  const user = exists ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  const projects =
    user.projects && typeof user.projects === 'object' ? user.projects : {}
  const selected = project ? projects[project] : null
  if (project && (!selected || typeof selected !== 'object')) {
    throw new Error(
      `unknown project ${project} (configured: ${Object.keys(projects).join(', ') || 'none'})`
    )
  }
  const layer = selected ?? {}
  const merged = {
    ...user,
    ...layer,
    commands:
      user.commands || layer.commands
        ? { ...(user.commands ?? {}), ...(layer.commands ?? {}) }
        : undefined,
  }
  const coverage =
    merged.coverage && typeof merged.coverage === 'object'
      ? merged.coverage
      : {}
  const thresholds =
    coverage.thresholds && typeof coverage.thresholds === 'object'
      ? coverage.thresholds
      : {}
  const config = {
    ...DEFAULT_CONFIG,
    ...merged,
    crap: { ...DEFAULT_CONFIG.crap, ...merged.crap },
    coverage: {
      ...DEFAULT_CONFIG.coverage,
      ...coverage,
      thresholds: { ...COVERAGE_THRESHOLDS, ...thresholds },
    },
  }
  if (config.gates === undefined) {
    // A preset only applies when the config names one. Legacy configs without gates/preset keep
    // the old all-gates default; a repo with no config also gets all gates (tests/CLI rely on it).
    config.gates =
      user.preset && PRESETS[user.preset]
        ? PRESETS[user.preset]
        : [...Object.keys(BUILTIN_GATES), 'verify']
  }
  if (project) {
    config.project = project
    config.projectRoot =
      typeof layer.root === 'string' ? layer.root.replace(/\/+$/, '') : null
  }
  return config
}

export function projects(root) {
  const config = loadConfig(root)
  return config.projects && typeof config.projects === 'object'
    ? Object.keys(config.projects)
    : []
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

export function runGates(root, names, { files, staged = false, base, affected, project } = {}) {
  const config = loadConfig(root, project)
  const gates = resolveGates(config)
  const enabled = new Set(enabledGateIds(config))
  const ctx = { root, config, files, staged, base, affected, gateNames: names }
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
  const treeConfig = loadConfig(tree, opts.project)
  const treeGates = resolveGates(treeConfig)
  const needed = [
    ...new Set(
      enabledGateIds(treeConfig).flatMap(id => treeGates[id]?.needs?.paths ?? [])
    ),
  ]
  const links = [...new Set(['node_modules', ...needed])]
    .map(item => [path.join(root, item), path.join(tree, item)])
    .filter(([from, to]) => fs.existsSync(from) && !fs.existsSync(to))
  try {
    for (const [from, to] of links) {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.symlinkSync(from, to)
    }
    return await check(tree, { ...opts, at: undefined, temp: true, telemetryRoot: root })
  } finally {
    for (const [, to] of links) fs.rmSync(to, { force: true })
    git(root, ['worktree', 'remove', '--force', tree])
  }
}

const took = result => `  (${(result.ms / 1000).toFixed(1)}s)`
const label = name => (name.length >= 8 ? `${name} ` : name.padEnd(8))

function trailerClaims(root) {
  const values = key =>
    (git(root, ['log', '-1', `--format=%(trailers:key=${key},valueonly)`]) ?? '')
      .split('\n')
      .map(value => value.trim())
      .filter(Boolean)
  return {
    gates: new Set(
      values('Checks-Run')
        .flatMap(value => value.split(','))
        .map(value => value.trim())
        .filter(Boolean)
    ),
    tree: values('Checks-Tree')[0],
  }
}

function checkRecordFile(root) {
  const raw =
    git(root, ['rev-parse', '--git-path', 'gates-check.json'])?.trim() ??
    '.git/gates-check.json'
  return path.resolve(root, raw)
}

function writeCheckRecord(root, record) {
  const file = checkRecordFile(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`)
}

function readCheckRecord(root) {
  try {
    return JSON.parse(fs.readFileSync(checkRecordFile(root), 'utf8'))
  } catch {
    return null
  }
}

function telemetryFile(root) {
  if (process.env.GATES_TELEMETRY === '0') return null
  const setting = process.env.GATES_TELEMETRY
  if (setting && setting !== '1') return path.resolve(root, setting)
  const raw =
    git(root, ['rev-parse', '--git-path', 'gates-runs.jsonl'])?.trim() ??
    '.git/gates-runs.jsonl'
  return path.resolve(root, raw)
}

function appendTelemetry(root, record) {
  try {
    const file = telemetryFile(root)
    if (!file) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`)
  } catch {
    // Telemetry must never change a gate result.
  }
}

function percentile(values, fraction) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)
  return sorted[Math.max(0, index)]
}

export function stats(root, { last = 50, json = false } = {}) {
  const file = telemetryFile(root)
  const text = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const runs = text
    .split('\n')
    .filter(Boolean)
    .map(line => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .slice(-last)
  const summary = {}
  for (const run of runs) {
    for (const [gate, result] of Object.entries(run.gates ?? {})) {
      const item = (summary[gate] ??= { runs: 0, ok: 0, fail: 0, skip: 0, failed: 0, ms: [] })
      item.runs += 1
      item.ms.push(Number(result.ms) || 0)
      if (result.status === 'ok') item.ok += 1
      else if (result.status === 'fail') item.fail += 1
      else if (result.status === 'skip' || result.status === 'trailer') item.skip += 1
      else item.failed += 1
    }
  }
  const result = Object.entries(summary).map(([gate, item]) => ({
    gate,
    runs: item.runs,
    ok: item.ok,
    fail: item.fail,
    skip: item.skip,
    failed: item.failed,
    avgMs: item.runs
      ? Math.round(item.ms.reduce((sum, value) => sum + value, 0) / item.runs)
      : 0,
    p95Ms: Math.round(percentile(item.ms, 0.95)),
  }))
  if (json) return result
  const lines = ['gate      runs ok fail skip failed  avg    p95']
  for (const row of result) {
    lines.push(
      `${row.gate.padEnd(9)} ${String(row.runs).padStart(4)} ${String(row.ok).padStart(2)} ${String(row.fail).padStart(4)} ${String(row.skip).padStart(4)} ${String(row.failed).padStart(6)} ${`${(row.avgMs / 1000).toFixed(1)}s`.padStart(5)} ${`${(row.p95Ms / 1000).toFixed(1)}s`.padStart(6)}`
    )
  }
  return lines.join('\n')
}

function readJsonl(root, gitPath) {
  const raw = git(root, ['rev-parse', '--git-path', gitPath])?.trim() ?? `.git/${gitPath}`
  const file = path.resolve(root, raw)
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

export function attention(root, { last = 200, json = false } = {}) {
  const edits = readJsonl(root, 'gates-attention.jsonl').slice(-last)
  const runs = readJsonl(root, 'gates-runs.jsonl').slice(-last)
  let failedChecks = 0
  let recoveries = 0
  let previousFailed = false
  const gateFails = {}
  for (const run of runs) {
    if (run.failed) failedChecks += 1
    else if (previousFailed) recoveries += 1
    previousFailed = Boolean(run.failed)
    for (const [gate, result] of Object.entries(run.gates ?? {})) {
      if (result.status === 'fail' || result.status === 'failed') {
        gateFails[gate] = (gateFails[gate] ?? 0) + 1
      }
    }
  }
  const result = {
    edits: edits.length,
    editedFiles: new Set(edits.map(event => event.file)).size,
    failedHookEdits: edits.filter(event => event.failed).length,
    checks: runs.length,
    failedChecks,
    recoveries,
    gateFails,
    note: 'Local loop telemetry only; PR human touches/review rounds need external ingestion.',
  }
  if (json) return result
  const lines = [
    `agent edits: ${result.edits} (${result.editedFiles} files, ${result.failedHookEdits} with hook findings)`,
    `checks: ${result.checks} (${result.failedChecks} failed, ${result.recoveries} failure->ok recoveries)`,
  ]
  for (const [gate, count] of Object.entries(gateFails).sort((a, b) => b[1] - a[1])) {
    lines.push(`  ${gate}: ${count} failing run(s)`)
  }
  lines.push(result.note)
  return lines.join('\n')
}

function claimable(config, gates, id) {
  return (
    Boolean(gates[id]) &&
    !(id === 'verify' && !config.verify && !config.commands?.verify) &&
    !(gates[id].needs?.paths?.length)
  )
}

export function trailer(root) {
  const record = readCheckRecord(root)
  if (!record?.ok || !Array.isArray(record.gates) || !record.gates.length) {
    throw new Error(
      'gates trailer: no passing full check recorded; run `node .gates/gates.mjs check --all --strict` first'
    )
  }
  if (record.tree !== worktreeHash(root)) {
    throw new Error(
      'gates trailer: the work tree changed since the passing check; rerun the full check'
    )
  }
  const unstaged = (git(root, ['diff', '--name-only']) ?? '').trim()
  const untracked = (
    git(root, ['ls-files', '--others', '--exclude-standard']) ?? ''
  ).trim()
  if (unstaged || untracked) {
    throw new Error(
      'gates trailer: stage all changes and remove untracked files before adding the trailer'
    )
  }
  return `Checks-Run: ${record.gates.join(',')}\nChecks-Tree: ${record.tree}`
}

function trailableNames(names, config, gates) {
  return names.filter(id => claimable(config, gates, id))
}

export async function check(root, opts) {
  if (opts.at) return checkAt(root, opts.at, opts)
  const record = Boolean(opts.all && !opts.temp)
  if (record) writeCheckRecord(root, { ok: false, tree: '', gates: [] })
  const config = loadConfig(root, opts.project)
  const gates = resolveGates(config)
  const enabled = new Set(enabledGateIds(config))
  const baseline = loadBaseline(root)
  const phase =
    opts.phase ??
    (opts.file ? 'edit' : opts.staged ? 'precommit' : opts.at ? 'prepush' : 'ci')
  let affected
  if (opts.affected) {
    const base = opts.base ?? 'HEAD'
    affected = {
      base,
      files: changedSince(root, base, Boolean(opts.staged)),
    }
  }
  const telemetryGates = {}
  let names
  if (opts.all) names = enabledGateIds(config)
  else if (opts.gate) names = opts.gate
  else {
    names = enabledGateIds(config).filter(id =>
      gates[id]?.phases?.includes(phase)
    )
  }
  names = names.filter(id => enabled.has(id) && gates[id])
  if (process.env.GATES_ALLOW_TRAILER === '1') {
    const claimed = trailerClaims(root)
    if (claimed.gates.size) {
      if (claimed.tree && claimed.tree === worktreeHash(root)) {
        const skipped = names.filter(id => claimed.gates.has(id))
        if (skipped.length) {
          console.log(`trailer  skipped by Checks-Run: ${skipped.join(',')}`)
          for (const id of skipped) telemetryGates[id] = { status: 'trailer', ms: 0 }
          names = names.filter(id => !claimed.gates.has(id))
        }
      } else {
        console.log('trailer  ignored: Checks-Tree does not match this checkout')
      }
    }
  }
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
    affected,
    project: opts.project,
  })

  for (const [name, result] of Object.entries(results)) {
    if (result.skipped) {
      telemetryGates[name] = { status: 'skip', ms: Math.round(result.ms) }
      console.log(
        `${label(name)}${opts.strict ? 'FAIL' : 'skip'}  ${result.skipped}${took(result)}`
      )
      failed = failed || Boolean(opts.strict)
      continue
    }
    if (result.failed) {
      telemetryGates[name] = { status: 'failed', ms: Math.round(result.ms) }
      console.log(`${label(name)}FAIL  ${result.failed}${took(result)}`)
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
    telemetryGates[name] = {
      status: fresh.length ? 'fail' : 'ok',
      ms: Math.round(result.ms),
      new: fresh.length,
      known,
    }
    if (!fresh.length) {
      console.log(
        `${label(name)}ok    ${result.note ?? (known ? `${known} in baseline` : 'clean')}${took(result)}`
      )
      continue
    }
    failed = true
    console.log(
      `${label(name)}FAIL  ${fresh.length} new${known ? `, ${known} in baseline` : ''}${took(result)}`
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
  appendTelemetry(opts.telemetryRoot ?? root, {
    at: new Date().toISOString(),
    head: git(root, ['rev-parse', '--short', 'HEAD'])?.trim() ?? null,
    mode: opts.file ? 'file' : opts.staged ? 'staged' : opts.at ? 'at' : opts.all ? 'all' : phase,
    phase,
    base: opts.base ?? null,
    failed,
    gates: telemetryGates,
  })
  if (record) {
    const passed = trailableNames(
      Object.entries(results)
        .filter(([, result]) => !result.skipped && !result.failed)
        .map(([name]) => name),
      config,
      gates
    )
    writeCheckRecord(root, {
      ok: !failed,
      tree: worktreeHash(root),
      gates: failed ? [] : passed,
    })
  }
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
  const config = loadConfig(root, opts.project)
  const gates = resolveGates(config)
  const names = (opts.gate ?? enabledGateIds(config)).filter(
    name => gates[name] && !gates[name].unbaselined
  )
  const old = loadBaseline(root)
  const dirty = dirtyFiles(root)
  const results = await runGates(root, names, { project: opts.project })
  const next = { ...old }
  for (const [name, result] of Object.entries(results)) {
    if (result.skipped || result.failed) {
      console.log(
        `${label(name)}${result.skipped ? 'skip' : 'FAIL'}  ${result.skipped ?? result.failed} (baseline kept)`
      )
      continue
    }
    const now = counts(result.violations)
    if (opts.reset || !old[name]) next[name] = now
    else {
      const inProject = key => {
        if (!config.projectRoot) return true
        const file = key.split('\t')[0]
        return (
          file === config.projectRoot ||
          file.startsWith(`${config.projectRoot}/`)
        )
      }
      next[name] = Object.fromEntries(
        Object.entries(old[name])
          .map(([key, count]) => [
            key,
            dirty.has(key.split('\t')[0])
              ? count
              : config.projectRoot && !inProject(key)
                ? count
                : Math.min(count, now[key] ?? 0),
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
        `${label(name)}warn  ${fromDirty.join(', ')} uncommitted: ${opts.reset || !old[name] ? 'counted from the working tree; CI may disagree' : 'counts kept'}`
      )
    }
    const total = Object.values(next[name]).reduce((sum, count) => sum + count, 0)
    console.log(`${label(name)}${total} violation(s) in baseline`)
  }
  writeBaseline(root, next)
}

