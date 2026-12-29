import fs from 'node:fs'
import path from 'node:path'
import { MAX_SHOWN, run } from './util.mjs'
import { GATE_META } from './meta.mjs'

const PACK_EXPORTS = {
  ts: 'tsGates',
  quality: 'qualityGates',
  tests: 'testGates',
}

async function runBuiltin(id, meta, ctx) {
  try {
    const pack = await import(`./packs/${meta.pack}.mjs`)
    const descriptor = pack[PACK_EXPORTS[meta.pack]]?.[id]
    if (!descriptor?.run) {
      return { failed: `gate ${id} missing from pack ${meta.pack}` }
    }
    return await descriptor.run(ctx)
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      return {
        failed: `gate ${id} needs lib/packs/${meta.pack}.mjs: ${error.message}`,
      }
    }
    throw error
  }
}

function makeBuiltinGate(id, meta) {
  return {
    phases: meta.phases,
    needs: meta.needs ?? {},
    fileScoped: meta.fileScoped ?? true,
    unbaselined: meta.unbaselined ?? false,
    async run(ctx) {
      return runBuiltin(id, meta, ctx)
    },
  }
}

// Built-in gates load their pack on first run; metadata stays in lib/meta.mjs so init and phases
// work in projects that only vendored the packs their config enables.
export const BUILTIN_GATES = Object.fromEntries(
  Object.entries(GATE_META).map(([id, meta]) => [id, makeBuiltinGate(id, meta)])
)

export const PRESETS = {
  minimal: ['types', 'format', 'lint', 'silence', 'test'],
  standard: ['types', 'format', 'lint', 'silence', 'size', 'dead', 'deps', 'test'],
  strict: ['types', 'format', 'lint', 'silence', 'size', 'dead', 'deps', 'test', 'coverage', 'crap'],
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

