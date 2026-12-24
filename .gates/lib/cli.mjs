import { git } from './util.mjs'
import { check, baselineCmd, mapCmd } from './runner.mjs'
import { hook } from './hooks.mjs'
import { fetchTools, init } from './init.mjs'

const HELP = `gates: quality gates for agent-written TypeScript

  gates init [dir] [--preset minimal|standard|strict]
                                vendor gates into .gates/, write config, hooks and CI
  gates tools                   fetch Python tools the enabled gates need (crapper, dryer)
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
  gates map                     write the module map from the import graph to kb/
  gates hook pre|post           agent hooks (reads the hook event on stdin)

Configure gates in .gates/config.json: "gates": ["types", "lint", "silence", "test"]
Add project checks under "commands": { "ui": { "run": ["node", "scripts/ui-contract.mjs"],
"phases": ["prepush", "ci"] } }. Custom commands always run when defined.
A gate skips when a prerequisite is absent and fails when its tool ran and gave no result.`

function parseArgs(argv) {
  const opts = {}
  const rest = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--file' || arg === '--base' || arg === '--at' || arg === '--phase' || arg === '--preset') {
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
    case 'tools':
      return fetchTools(root())
    case 'check':
      process.exit(await check(root(), opts))
      break
    case 'baseline':
      return baselineCmd(root(), opts)
    case 'map':
      process.exit(await mapCmd(root()))
      break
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
