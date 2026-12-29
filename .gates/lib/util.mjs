import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

export const DIR = '.gates'
export const MAX_SHOWN = 8
export const COVERAGE_JSON = 'coverage/coverage-final.json'

// Files a TypeScript project's static gates read.
export const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/

export const isTestFile = (config, file) =>
  config.tests.some(dir => file.startsWith(`${dir}/`)) ||
  /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)

export const isSourceFile = (config, file) =>
  CODE.test(file) &&
  config.src.some(dir => file.startsWith(`${dir}/`)) &&
  !isTestFile(config, file)

// Tokens × log2(distinct tokens), Halstead's volume, with comments left out.
// Formatting and renaming leave it unchanged; deleting, inlining and repetition lower it.
const LEX =
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|\d[\w.]*|=>|\?\?=?|\?\.|\.\.\.|[=!]==?|[<>]=?|&&|\|\||[-+*/%&|^]=?|\S/g

export function volume(text) {
  const tokens = (text.match(LEX) ?? []).filter(
    token => !token.startsWith('//') && !token.startsWith('/*')
  )
  return tokens.length
    ? Math.round(tokens.length * Math.log2(new Set(tokens).size))
    : 0
}

export const signed = n => `${n > 0 ? '+' : ''}${n.toLocaleString('en-US')}`

const TOOL_TIMEOUT_MS = Number(process.env.GATES_TIMEOUT_MS ?? 600000)

// Asynchronous, so the gates' tools run side by side and a check takes as long as its slowest gate.
export function run(root, cmd, args) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd: root })
    const out = []
    const err = []
    let settled = false
    let timer
    const finish = result => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    if (Number.isFinite(TOOL_TIMEOUT_MS) && TOOL_TIMEOUT_MS > 0) {
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        const stderr = Buffer.concat(err).toString('utf8')
        finish({
          code: 124,
          out: Buffer.concat(out).toString('utf8'),
          err: `${stderr ? `${stderr}\n` : ''}Error: ${path.basename(cmd)} timed out after ${TOOL_TIMEOUT_MS}ms`,
        })
      }, TOOL_TIMEOUT_MS)
    }
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', chunk => err.push(chunk))
    child.on('error', error =>
      finish({ missing: true, out: '', err: String(error) })
    )
    child.on('close', code =>
      finish({
        code,
        out: Buffer.concat(out).toString('utf8'),
        err: Buffer.concat(err).toString('utf8'),
      })
    )
  })
}

export function bin(root, name) {
  const candidate = path.join(root, 'node_modules', '.bin', name)
  return fs.existsSync(candidate) ? candidate : null
}

export function git(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch {
    return null
  }
}

// Content identity of the work tree the gates see (tracked + untracked non-ignored files).
export function worktreeHash(root) {
  const listed =
    git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']) ?? ''
  const files = listed.split('\0').filter(Boolean).sort()
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file)
    hash.update('\0')
    try {
      hash.update(fs.readFileSync(path.join(root, file)))
    } catch {
      hash.update('\0missing')
    }
    hash.update('\0')
  }
  return hash.digest('hex')
}

// Why a tool broke, in one line. A Node crash starts with a stack location, so the line
// naming the error is the one worth showing.
export function reason(result) {
  const lines = (result.err || result.out).trim().split('\n')
  const line = lines.find(l => /^\w*Error\b.*:/.test(l)) ?? lines[0]
  return /Cannot find (module|package)/.test(line)
    ? `${line} (node_modules out of date? run the install)`
    : line
}

// A tool that prints JSON and printed none broke: that is a failure, whatever its exit code.
export async function runJson(root, cmd, args) {
  const result = await run(root, cmd, args)
  try {
    return { data: JSON.parse(result.out) }
  } catch {
    return {
      failed: `${path.basename(cmd)} output not JSON: ${reason(result)}`,
    }
  }
}

export const rel = (root, file) =>
  path.relative(root, path.resolve(root, file)).split(path.sep).join('/')

export function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

// Files that differ from `base`: in the index for a commit, else in the working tree, untracked included.
export function changedSince(root, base, staged) {
  const diff =
    git(root, [
      'diff',
      '--name-only',
      '--no-renames',
      ...(staged ? ['--cached'] : []),
      base,
    ]) ?? ''
  const untracked = staged
    ? ''
    : (git(root, ['ls-files', '--others', '--exclude-standard']) ?? '')
  return [...new Set(`${diff}\n${untracked}`.split('\n').filter(Boolean))]
}

export function listFiles(root, dirs) {
  const out = git(root, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    ...dirs,
  ])
  return out ? out.split('\n').filter(Boolean) : []
}

export function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8'))
  } catch {
    return {}
  }
}
