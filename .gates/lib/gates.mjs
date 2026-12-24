import fs from 'node:fs'
import path from 'node:path'
import { MAX_SHOWN, run } from './util.mjs'
import { tsGates } from './packs/ts.mjs'
import { qualityGates } from './packs/quality.mjs'
import { testGates } from './packs/tests.mjs'
import { mapGates } from './packs/map.mjs'

// Built-in gates grouped in packs. Each declares its phases, init/tools needs and run(ctx).
export const BUILTIN_GATES = {
  ...tsGates,
  ...qualityGates,
  ...testGates,
  ...mapGates,
}

export const PRESETS = {
  minimal: ['types', 'lint', 'silence', 'test'],
  standard: ['types', 'lint', 'silence', 'size', 'dead', 'deps', 'test'],
  strict: [
    'types',
    'lint',
    'silence',
    'size',
    'dead',
    'deps',
    'test',
    'crap',
    'dup',
  ],
}

// Turn a config command (or the legacy `verify` block) into a gate: exit code 0 is clean;
// non-zero becomes violations showing the last lines of output.
export function makeCommandGate(id, spec) {
  return {
    phases: spec.phases ?? ['prepush', 'ci'],
    needs: { paths: spec.needs ?? [] },
    fileScoped: false,
    unbaselined: spec.unbaselined ?? false,
    async run(ctx) {
      if (!Array.isArray(spec.run) || !spec.run.length) {
        return { failed: `${id}: run must be a non-empty array` }
      }
      const missing = (spec.needs ?? []).filter(
        needed => !fs.existsSync(path.join(ctx.root, needed))
      )
      if (missing.length) {
        return { skipped: `${id} needs ${missing.join(', ')}` }
      }
      const r = await run(ctx.root, spec.run[0], spec.run.slice(1))
      if (r.missing) {
        return { skipped: `${id} could not start ${spec.run[0]}` }
      }
      if (r.code === 0) return { violations: [] }
      const why = (r.err || r.out).trim().split('\n').filter(Boolean)
      const lines = why.length ? why.slice(-MAX_SHOWN) : [`exit ${r.code}`]
      return {
        violations: lines.map(msg => ({
          file: spec.run.slice(1).join(' '),
          line: 0,
          rule: id,
          msg,
        })),
      }
    },
  }
}

// --- tool adapters ---------------------------------------------------------------------------
