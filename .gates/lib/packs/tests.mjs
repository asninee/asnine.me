import fs from 'node:fs'
import path from 'node:path'
import {
  LCOV,
  bin,
  clearMetrics,
  pythonTool,
  readMetrics,
  rel,
  run,
} from '../util.mjs'

export const testGates = {
  test: {
    phases: ['prepush', 'ci'],
    needs: { packages: ['vitest', '@vitest/coverage-v8'] },
    unbaselined: true,
    async run(ctx) {
      const tested = await vitest(ctx)
      if (!tested.data) return tested
      const first = text => (text ?? '').trim().split('\n')[0]
      const violations = []
      for (const file of tested.data.testResults ?? []) {
        const pathName = rel(ctx.root, file.name)
        const failing = (file.assertionResults ?? []).filter(
          assertion => assertion.status === 'failed'
        )
        for (const assertion of failing) {
          violations.push({
            file: pathName,
            line: assertion.location?.line ?? 0,
            rule: `test:${assertion.fullName}`,
            msg: first(assertion.failureMessages?.[0]),
          })
        }
        if (file.status === 'failed' && !failing.length) {
          violations.push({
            file: pathName,
            line: 0,
            rule: 'test:file',
            msg: first(file.message),
          })
        }
      }
      if (tested.code && !violations.length) {
        return {
          failed: `vitest exited ${tested.code} with no failing test: ${tested.why}`,
        }
      }
      return { violations }
    },
  },

  crap: {
    phases: ['prepush', 'ci'],
    needs: {
      packages: ['vitest', '@vitest/coverage-v8'],
      tools: ['crapper'],
    },
    async run(ctx) {
      const crapper = pythonTool('crapper')
      if (!crapper) return { skipped: 'crapper not fetched (gates tools)' }
      const tested = await vitest(ctx)
      if (!tested.data) {
        return {
          skipped: `no coverage: ${tested.skipped ?? tested.failed}`,
        }
      }
      if (!fs.existsSync(path.join(ctx.root, LCOV))) {
        return {
          skipped: `no ${LCOV}: tests failed (see the test gate)`,
        }
      }
      clearMetrics(ctx.root, 'crap.edn')
      const r = await run(ctx.root, crapper, [
        '--use-existing-coverage',
        ...ctx.config.src,
      ])
      const edn = readMetrics(ctx.root, 'crap.edn')
      if (edn === null) {
        return {
          failed: `crapper wrote no .metrics/crap.edn: ${(r.err || r.out).trim().split('\n').pop()}`,
        }
      }
      const violations = []
      for (const entry of edn.split(/\{:name /).slice(1)) {
        const name = entry.match(/^"([^"]*)"/)?.[1]
        const namespace = entry.match(/:namespace "([^"]*)"/)?.[1]
        const crap = parseFloat(entry.match(/:crap ([\d.]+)/)?.[1] ?? 'NaN')
        if (!(crap > ctx.config.crap.threshold)) continue
        const complexity = entry.match(/:complexity (\d+)/)?.[1]
        const coverage = entry.match(/:coverage ([\d.]+)/)?.[1] ?? '0'
        violations.push({
          file: namespace,
          line: 0,
          rule: `crap:${name}`,
          msg: `CRAP ${crap} (complexity ${complexity}, coverage ${coverage}%) > ${ctx.config.crap.threshold}`,
        })
      }
      return { violations }
    },
  },

}


export function vitest(ctx) {
  ctx.tested ??= vitestOnce(ctx)
  return ctx.tested
}

async function vitestOnce(ctx) {
  const vitestBin = bin(ctx.root, 'vitest')
  if (!vitestBin) return { skipped: 'vitest not installed' }
  if (
    !['coverage-v8', 'coverage-istanbul'].some(packageName =>
      fs.existsSync(path.join(ctx.root, 'node_modules', '@vitest', packageName))
    )
  ) {
    return { skipped: '@vitest/coverage-v8 not installed' }
  }
  const report = path.join(ctx.root, '.metrics', 'vitest.json')
  fs.rmSync(report, { force: true })
  fs.rmSync(path.join(ctx.root, LCOV), { force: true })
  fs.mkdirSync(path.dirname(report), { recursive: true })
  const r = await run(ctx.root, vitestBin, [
    'run',
    '--coverage',
    '--coverage.reporter=lcov',
    '--reporter=json',
    `--outputFile=${report}`,
  ])
  const why = (r.err || r.out).trim().split('\n').pop()
  try {
    return { data: JSON.parse(fs.readFileSync(report, 'utf8')), code: r.code, why }
  } catch {
    return { failed: `vitest wrote no JSON report: ${why}` }
  }
}
