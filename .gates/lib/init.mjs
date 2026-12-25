import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DIR, TOOLS_DIR, git } from './util.mjs'
import { PRESETS } from './gates.mjs'
import { packsFor } from './meta.mjs'
import { enabledGateIds, loadConfig, needs } from './runner.mjs'

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)
const HOOK_LINE = 'node .gates/gates.mjs check --staged || exit 1 # gates'
const PUSH_HOOK_LINE =
  'node .gates/gates.mjs check --at HEAD --phase prepush || exit 1 # gates'

function template(name) {
  return fs.readFileSync(path.join(REPO_ROOT, 'templates', name), 'utf8')
}

// Python tools come from upstream git; pin the commits the gates have been tested with.
const TOOL_PINS = {
  crapper: 'fdd0c01387e4211c74b23c2cdd11c06d90883838',
}

// Upstream dependency ranges move faster than the pinned tool; pin the Python versions it was
// tested with. (tree-sitter-language-pack 2.x removed download(), which crapper fdd0c01 still uses.)
const TOOL_PYTHON_PINS = {
  crapper: ['tree-sitter==0.26.1', 'tree-sitter-language-pack==1.25.2'],
}

function packageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm'
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn'
  if (fs.existsSync(path.join(root, 'bun.lock')) || fs.existsSync(path.join(root, 'bun.lockb'))) return 'bun'
  return 'npm'
}

function writeIfAbsent(root, file, text, notes) {
  const target = path.join(root, file)
  if (fs.existsSync(target)) {
    notes.push(`kept     ${file}`)
    return
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text)
  notes.push(`wrote    ${file}`)
}

function ensureIgnored(root, entries) {
  const file = path.join(root, '.gitignore')
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const missing = entries.filter(entry => !text.split('\n').includes(entry))
  if (!missing.length) return 'ok       .gitignore'
  fs.writeFileSync(file, `${text.trimEnd()}\n${missing.join('\n')}\n`.trimStart())
  return `updated  .gitignore: ${missing.join(' ')}`
}

// pnpm 12 fails a frozen install on a dependency build script nobody approved; depcruise's swc parser
// ships prebuilt binaries, so its script can be denied.
function denySwcBuild(root) {
  const file = path.join(root, 'pnpm-workspace.yaml')
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  if (text.includes('@swc/core')) return 'ok       pnpm-workspace.yaml'
  const entry = '  "@swc/core": false'
  const lines = text.trimEnd().split('\n').filter(Boolean)
  const at = lines.findIndex(line => /^allowBuilds:\s*$/.test(line))
  if (at === -1) lines.push('allowBuilds:', entry)
  else lines.splice(at + 1, 0, entry)
  fs.writeFileSync(file, `${lines.join('\n')}\n`)
  return 'updated  pnpm-workspace.yaml allowBuilds'
}

function installHook(root, name, line) {
  const hooksDir = path.resolve(
    root,
    git(root, ['rev-parse', '--git-path', 'hooks']).trim()
  )
  const file = path.join(hooksDir, name)
  fs.mkdirSync(hooksDir, { recursive: true })
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `#!/bin/sh\n${line}\n`, { mode: 0o755 })
    return `wrote    ${name} hook`
  }
  const text = fs.readFileSync(file, 'utf8')
  if (text.includes(line)) return `ok       ${name} hook`
  const lines = text.trimEnd().split('\n')
  const old = lines.findIndex(existing => existing.endsWith('# gates'))
  if (old === -1) lines.push(line)
  else lines[old] = line
  fs.writeFileSync(file, `${lines.join('\n')}\n`)
  return `updated  ${name} hook`
}

function claudeHooks(root) {
  const file = path.join(root, '.claude', 'settings.json')
  const data = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : {}
  data.hooks ??= {}
  const notes = []
  const add = (event, matcher, command) => {
    data.hooks[event] ??= []
    if (
      data.hooks[event].some(entry =>
        entry.hooks?.some(hook => hook.command === command)
      )
    ) {
      return notes.push(`ok       .claude/settings.json ${event}`)
    }
    data.hooks[event].push({
      matcher,
      hooks: [{ type: 'command', command }],
    })
    notes.push(`updated  .claude/settings.json ${event}`)
  }
  add(
    'PreToolUse',
    'Edit|Write|MultiEdit|NotebookEdit|Bash',
    'node "$CLAUDE_PROJECT_DIR/.gates/gates.mjs" hook pre'
  )
  add(
    'PostToolUse',
    'Edit|Write|MultiEdit',
    'node "$CLAUDE_PROJECT_DIR/.gates/gates.mjs" hook post'
  )
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
  return notes
}

const CORE_LIB_FILES = [
  'util.mjs',
  'baseline.mjs',
  'meta.mjs',
  'gates.mjs',
  'runner.mjs',
  'hooks.mjs',
  'cli.mjs',
  'init.mjs',
]

// Copy the core harness plus only the packs the config enables. Config and baseline stay put.
function copyHarness(root, config, notes) {
  const target = path.join(root, DIR)
  if (path.resolve(REPO_ROOT) === path.resolve(target)) {
    notes.push(`ok       ${DIR}/`)
    return
  }
  fs.mkdirSync(target, { recursive: true })
  fs.copyFileSync(
    path.join(REPO_ROOT, 'gates.mjs'),
    path.join(target, 'gates.mjs')
  )
  const lib = path.join(REPO_ROOT, 'lib')
  const libTarget = path.join(target, 'lib')
  fs.rmSync(libTarget, { recursive: true, force: true })
  fs.mkdirSync(libTarget, { recursive: true })
  for (const file of CORE_LIB_FILES) {
    fs.copyFileSync(path.join(lib, file), path.join(libTarget, file))
  }
  const packs = packsFor(enabledGateIds(config))
  for (const pack of packs) {
    const targetPack = path.join(libTarget, 'packs', `${pack}.mjs`)
    fs.mkdirSync(path.dirname(targetPack), { recursive: true })
    fs.copyFileSync(path.join(lib, 'packs', `${pack}.mjs`), targetPack)
  }
  notes.push(
    `copied   ${DIR}/gates.mjs, ${DIR}/lib (${packs.length ? packs.join(', ') : 'custom commands only'})`
  )
}

function workflowText(root, pm) {
  const text = template(`gates.${pm === 'pnpm' ? 'pnpm' : 'npm'}.yml`)
  if (needs(root, 'tools').length) return text
  return text
    .split('\n')
    .filter(
      line =>
        !line.includes('astral-sh/setup-uv@') &&
        !line.includes('node .gates/gates.mjs tools')
    )
    .join('\n')
}

function defaultConfig(preset) {
  return {
    preset,
    gates: PRESETS[preset],
    src: ['src'],
    tests: ['test'],
  }
}

export function init(dir, opts = {}) {
  const root =
    git(path.resolve(dir), ['rev-parse', '--show-toplevel'])?.trim() ??
    path.resolve(dir)
  if (!git(path.resolve(dir), ['rev-parse', '--show-toplevel'])) {
    throw new Error(`${dir} is not a git repo`)
  }
  const preset = opts.preset ?? 'minimal'
  if (!PRESETS[preset]) {
    throw new Error(
      `unknown preset ${preset}; choose one of ${Object.keys(PRESETS).join(', ')}`
    )
  }
  const notes = []
  fs.mkdirSync(path.join(root, DIR), { recursive: true })
  writeIfAbsent(
    root,
    `${DIR}/config.json`,
    JSON.stringify(defaultConfig(preset), null, 2) + '\n',
    notes
  )
  const config = loadConfig(root)
  copyHarness(root, config, notes)
  for (const file of needs(root, 'files')) {
    writeIfAbsent(root, file, template(path.basename(file)), notes)
  }
  writeIfAbsent(
    root,
    '.claude/skills/clean-code/SKILL.md',
    template('SKILL.md'),
    notes
  )
  const pm = packageManager(root)
  writeIfAbsent(
    root,
    '.github/workflows/gates.yml',
    workflowText(root, pm),
    notes
  )
  notes.push(ensureIgnored(root, ['.metrics/', 'coverage/']))
  const packages = needs(root, 'packages')
  if (pm === 'pnpm' && packages.includes('@swc/core')) {
    notes.push(denySwcBuild(root))
  }
  notes.push(installHook(root, 'pre-commit', HOOK_LINE))
  notes.push(installHook(root, 'pre-push', PUSH_HOOK_LINE))
  notes.push(...claudeHooks(root))

  for (const note of notes) console.log(note)
  console.log(`preset   ${config.preset ?? preset} (${enabledSummary(config)})`)
  const add = { pnpm: 'pnpm add -D', yarn: 'yarn add -D', bun: 'bun add -d', npm: 'npm i -D' }[pm]
  const steps = [
    packages.length && `${add} ${packages.join(' ')}`,
    needs(root, 'tools').length && `node ${DIR}/gates.mjs tools`,
    `node ${DIR}/gates.mjs baseline`,
    `commit ${DIR}/, the configs and .claude/`,
  ]
  console.log(`\nNext:\n${steps.filter(Boolean).map(step => `  ${step}`).join('\n')}`)
}

function enabledSummary(config) {
  return config.gates.join(', ')
}

function toolHead(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

function checkoutTool(dir, name) {
  const pin = TOOL_PINS[name]
  if (!pin || toolHead(dir) === pin) return
  try {
    execFileSync('git', ['-C', dir, 'fetch', '-q', '--depth', '1', 'origin', pin], {
      stdio: 'inherit',
    })
  } catch {
    // The commit may already be in the local history.
  }
  execFileSync('git', ['-C', dir, 'checkout', '-q', '--detach', pin], {
    stdio: 'inherit',
  })
}

function syncTool(name, dir) {
  const uv = process.env.UV ?? 'uv'
  const python = path.join(dir, '.venv', 'bin', 'python')
  try {
    if (!fs.existsSync(python)) {
      execFileSync(uv, ['venv', '--quiet', path.join(dir, '.venv')], {
        stdio: 'inherit',
      })
    }
    execFileSync(
      uv,
      [
        'pip',
        'install',
        '--quiet',
        '--python',
        python,
        '-e',
        dir,
        ...(TOOL_PYTHON_PINS[name] ?? []),
      ],
      { stdio: 'inherit' }
    )
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(
        'uv is required for Python gate tools (install uv or set UV to its path)'
      )
    }
    throw error
  }
  console.log(`synced   ${name} (.venv via uv)`)
}

export function fetchTools(root) {
  fs.mkdirSync(TOOLS_DIR, { recursive: true })
  const tools = needs(root, 'tools')
  if (!tools.length) {
    console.log('no tools needed by the enabled gates')
    return
  }
  for (const name of tools) {
    const dir = path.join(TOOLS_DIR, name)
    if (fs.existsSync(dir)) {
      const before = toolHead(dir)
      checkoutTool(dir, name)
      const after = toolHead(dir)
      syncTool(name, dir)
      console.log(
        before !== after ? `updated  ${dir}` : `ok       ${dir}`
      )
      continue
    }
    const pin = TOOL_PINS[name]
    execFileSync(
      'git',
      pin
        ? ['clone', '-q', `https://github.com/unclebob/${name}`, dir]
        : ['clone', '-q', '--depth', '1', `https://github.com/unclebob/${name}`, dir],
      { stdio: 'inherit' }
    )
    checkoutTool(dir, name)
    syncTool(name, dir)
    console.log(`fetched  ${dir}`)
  }
}
