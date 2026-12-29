import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { git } from './util.mjs'
import { attention, check, baselineCmd, loadConfig, projects, stats, trailer } from './runner.mjs'
import { hook } from './hooks.mjs'
import { init } from './init.mjs'
import { applyCi, ciStatus, readManifest, renderCi } from './ci.mjs'
import { assess, formatRisk } from './risk.mjs'

const HELP = `gates: quality gates for agent-written TypeScript

  gates init [dir] [--preset minimal|standard|strict]
                                vendor gates into .gates/, write config, hooks and CI
  gates check [--all]           run configured gates; fail on violations not in the baseline
  gates check --staged          pre-commit: gates with the precommit phase, staged files only
  gates check --at <ref> [--phase prepush]
                                pre-push: gates with the prepush phase on the commit, not WIP
  gates check --file <path>     edit: gates with the edit phase on one file
      --gate a,b                only these configured gates (overrides phase)
      --phase edit|precommit|prepush|ci
      --strict                  a skipped gate fails
      --base <ref>              fail if the baseline rose since <ref>; size compares with <ref>
  gates baseline [--reset]      record current counts; without --reset counts only go down
  gates trailer                 print the Checks-Run trailer for the enabled gates
  gates risk [--base <ref>] [--json]
                                classify changed files into low/medium/high review risk
  gates stats [--last <n>] [--json]
                                gate runtime/outcome summary from the local run ledger
  gates projects                list configured project scopes
  gates attention [--last <n>] [--json]
                                summarize agent edit/check loops from local ledgers
  gates update [--check] [--ci] refresh vendored .gates from manifest source or check staleness
  gates ci render --write [--force]
                                write managed GitHub workflows (keeps modified files)
  gates ci check                verify managed GitHub workflows match templates and config
  gates hook pre|post           agent hooks (reads the hook event on stdin)
  GATES_ALLOW_TRAILER=1         honor Checks-Run trailers (branch CI only; main must run all)

Configure gates in .gates/config.json: "gates": ["types", "lint", "silence", "test"]
Coverage thresholds: "coverage": { "thresholds": { "lines": 80, "branches": 80 } } (default 80 each)
CRAP config: "crap": { "threshold": 10, "exclude": ["src/cli.ts"] }
Add project checks under "commands": { "ui": { "run": ["node", "scripts/ui-contract.mjs"],
"phases": ["prepush", "ci"] } }. Custom commands always run when defined.
A gate skips when a prerequisite is absent and fails when its tool ran and gave no result.`

function parseArgs(argv) {
  const opts = {}
  const rest = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--file' || arg === '--base' || arg === '--at' || arg === '--phase' || arg === '--preset' || arg === '--last' || arg === '--project') {
      opts[arg.slice(2)] = argv[++index]
    } else if (arg === '--gate') {
      opts.gate = argv[++index].split(',')
    } else if (arg.startsWith('--')) {
      opts[arg.slice(2)] = true
    } else {
      rest.push(arg)
    }
  }
  return { opts, rest }
}

const root = () =>
  git(process.cwd(), ['rev-parse', '--show-toplevel'])?.trim() ??
  process.cwd()

export async function main(argv = process.argv.slice(2)) {
  try {
    await run(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}

async function run(argv) {
  const [command, ...args] = argv
  const { opts, rest } = parseArgs(args)
  switch (command) {
    case 'init':
      return init(rest[0] ?? '.', { preset: opts.preset })
    case 'check':
      process.exit(await check(root(), opts))
      break
    case 'baseline':
      return baselineCmd(root(), opts)
    case 'trailer':
      console.log(trailer(root()))
      return
    case 'risk': {
      const result = assess(root(), { base: opts.base, project: opts.project })
      console.log(opts.json ? JSON.stringify(result) : formatRisk(result))
      return
    }
    case 'stats': {
      const result = stats(root(), { last: Number(opts.last ?? 50), json: Boolean(opts.json) })
      console.log(typeof result === 'string' ? result : JSON.stringify(result))
      return
    }
    case 'projects':
      for (const name of projects(root())) console.log(name)
      return
    case 'attention': {
      const result = attention(root(), {
        last: Number(opts.last ?? 200),
        json: Boolean(opts.json),
      })
      console.log(typeof result === 'string' ? result : JSON.stringify(result))
      return
    }
    case 'update': {
      const dir = root()
      const manifestFile = path.join(dir, '.gates', 'manifest.json')
      if (!fs.existsSync(manifestFile)) {
        throw new Error('gates update: .gates/manifest.json is missing')
      }
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
      if (!manifest.source) throw new Error('gates update: manifest has no source')
      if (opts.check) {
        const head =
          git(manifest.source, ['rev-parse', 'HEAD'])?.trim() ?? null
        if (!head) {
          throw new Error(`gates update: source is not a git repo: ${manifest.source}`)
        }
        const same = head === manifest.commit
        console.log(
          same
            ? `gates update: up to date (${head.slice(0, 7)})`
            : `gates update: stale (${String(manifest.commit).slice(0, 7)} -> ${head.slice(0, 7)})`
        )
        let stale = !same
        for (const item of ciStatus(dir, loadConfig(dir), manifest)) {
          if (item.status !== 'ok') {
            console.log(`ci       ${item.status} ${item.file}`)
            stale = true
          }
        }
        if (stale) process.exitCode = 1
        return
      }
      execFileSync(
        process.execPath,
        [path.join(manifest.source, 'gates.mjs'), 'init', dir],
        { stdio: 'inherit' }
      )
      if (opts.ci) {
        execFileSync(
          process.execPath,
          [path.join(manifest.source, 'gates.mjs'), 'ci', 'render', '--write'],
          { cwd: dir, stdio: 'inherit' }
        )
      }
      return
    }
    case 'ci': {
      const dir = root()
      const config = loadConfig(dir)
      const manifest = readManifest(dir) ?? { workflows: {} }
      if (rest[0] === 'render') {
        if (!opts.write) {
          for (const [file, entry] of Object.entries(renderCi(dir, config))) {
            console.log(`--- ${file} ---\n${entry.content}`)
          }
          return
        }
        for (const note of applyCi(dir, config, manifest, { force: Boolean(opts.force) })) {
          console.log(note)
        }
        return
      }
      if (rest[0] === 'check' || rest.length === 0) {
        const statuses = ciStatus(dir, config, manifest)
        for (const item of statuses) console.log(`ci       ${item.status} ${item.file}`)
        if (statuses.some(item => item.status !== 'ok')) process.exitCode = 1
        return
      }
      throw new Error(`gates ci: unknown subcommand ${rest[0]}; use render --write or check`)
    }
    case 'hook': {
      const projectRoot =
        process.env.CLAUDE_PROJECT_DIR ?? root()
      process.exit(await hook(projectRoot, rest[0]))
      break
    }
    default:
      console.log(HELP)
  }
}
