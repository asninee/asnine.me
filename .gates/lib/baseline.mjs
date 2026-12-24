import fs from 'node:fs'
import path from 'node:path'
import { DIR, MAX_SHOWN, git } from './util.mjs'

export const keyOf = violation => `${violation.file}\t${violation.rule}`

export function counts(violations) {
  const result = {}
  for (const violation of violations) {
    const key = keyOf(violation)
    result[key] = (result[key] ?? 0) + 1
  }
  return result
}

export function loadBaseline(root, text) {
  if (text !== undefined) return text ? JSON.parse(text) : {}
  const file = path.join(root, DIR, 'baseline.json')
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
}

export function writeBaseline(root, baseline) {
  const sorted = {}
  for (const gate of Object.keys(baseline).sort()) {
    sorted[gate] = Object.fromEntries(
      Object.entries(baseline[gate]).sort(([a], [b]) => a.localeCompare(b))
    )
  }
  fs.writeFileSync(
    path.join(root, DIR, 'baseline.json'),
    JSON.stringify(sorted, null, 2) + '\n'
  )
}

// Violations beyond the baseline count for their key. With `files`, only keys in those files count.
export function newViolations(violations, known = {}) {
  const seen = {}
  return violations.filter(violation => {
    const key = keyOf(violation)
    seen[key] = (seen[key] ?? 0) + 1
    return seen[key] > (known[key] ?? 0)
  })
}

// Keys whose count in `after` is higher than in `before`: a raised baseline.
export function raised(before, after) {
  const result = []
  for (const [gate, keys] of Object.entries(after)) {
    if (!before[gate]) continue // a gate's first baseline is allowed
    for (const [key, count] of Object.entries(keys)) {
      if (count > (before[gate][key] ?? 0)) {
        result.push(
          `${gate} ${key.replace('\t', ' ')} ${before[gate][key] ?? 0} -> ${count}`
        )
      }
    }
  }
  return result
}

// Files whose working copy differs from HEAD. CI sees only what is committed, so the baseline
// must not learn counts from these.
export function dirtyFiles(root) {
  const out =
    git(root, ['status', '--porcelain', '-z', '--untracked-files=all']) ?? ''
  return new Set(out.split('\0').filter(Boolean).map(line => line.slice(3)))
}

export function reportRaised(list) {
  if (!list.length) return false
  const allowed = process.env.GATES_ALLOW_RAISE === '1'
  console.log(
    allowed
      ? `baseline ok    raised for ${list.length} key(s), accepted by GATES_ALLOW_RAISE`
      : `baseline FAIL  raised for ${list.length} key(s); only a human may accept new violations (GATES_ALLOW_RAISE=1)`
  )
  for (const item of list.slice(0, MAX_SHOWN)) console.log(`  ${item}`)
  return !allowed
}

export function guardStaged(root, staged) {
  if (!staged.includes(`${DIR}/baseline.json`)) return false
  const before = loadBaseline(
    root,
    git(root, ['show', `HEAD:${DIR}/baseline.json`]) ?? ''
  )
  const after = loadBaseline(
    root,
    git(root, ['show', `:${DIR}/baseline.json`]) ?? ''
  )
  return reportRaised(raised(before, after))
}

export function guardBase(root, base) {
  const before = git(root, ['show', `${base}:${DIR}/baseline.json`])
  if (before === null) return false
  return reportRaised(raised(loadBaseline(root, before), loadBaseline(root)))
}
