import fs from 'node:fs'
import path from 'node:path'
import {
  CODE,
  COVERAGE_JSON,
  bin,
  rel,
  run,
  runJson,
} from '../util.mjs'
import { GATE_META } from '../meta.mjs'

const METRICS = ['lines', 'functions', 'branches', 'statements']

export const testGates = {
  test: {
    ...GATE_META.test,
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
      return tested.note ? { violations, note: tested.note } : { violations }
    },
  },

  coverage: {
    ...GATE_META.coverage,
    async run(ctx) {
      const tested = await vitest(ctx)
      if (!tested.data) {
        return { skipped: `no coverage: ${tested.skipped ?? tested.failed}` }
      }
      if (!tested.coverage) {
        return { skipped: 'coverage provider not installed (@vitest/coverage-v8)' }
      }
      const file = path.join(ctx.root, COVERAGE_JSON)
      if (!fs.existsSync(file)) {
        return tested.code
          ? { skipped: `no ${COVERAGE_JSON}: tests failed (see the test gate)` }
          : { failed: `vitest wrote no ${COVERAGE_JSON}` }
      }
      let data
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (error) {
        return { failed: `coverage report is not JSON: ${error.message}` }
      }
      const totals = coverageTotals(data)
      if (!totals.statements.total) {
        return { failed: `${COVERAGE_JSON} has no coverage entries` }
      }
      const thresholds = ctx.config.coverage.thresholds
      const violations = []
      for (const metric of METRICS) {
        const minimum = Number(thresholds[metric])
        if (!Number.isFinite(minimum) || minimum <= 0) continue
        const { covered, total } = totals[metric]
        const pct = (covered / total) * 100
        if (pct + 1e-9 < minimum) {
          violations.push({
            file: COVERAGE_JSON,
            line: 0,
            rule: `coverage:${metric}`,
            msg: `${metric} ${pct.toFixed(2)}% < ${minimum}%`,
          })
        }
      }
      return { violations }
    },
  },

  crap: {
    ...GATE_META.crap,
    async run(ctx) {
      const crapTs = bin(ctx.root, 'crap-ts')
      if (!crapTs) return { skipped: 'crap-ts not installed' }
      const tested = await vitest(ctx)
      if (!tested.data) {
        return { skipped: `no coverage: ${tested.skipped ?? tested.failed}` }
      }
      if (!tested.coverage) {
        return { skipped: 'coverage provider not installed (@vitest/coverage-v8)' }
      }
      if (!fs.existsSync(path.join(ctx.root, COVERAGE_JSON))) {
        return tested.code
          ? { skipped: `no ${COVERAGE_JSON}: tests failed (see the test gate)` }
          : { failed: `vitest wrote no ${COVERAGE_JSON}` }
      }
      const threshold = ctx.config.crap.threshold
      const { data, failed } = await runJson(ctx.root, crapTs, [
        'score',
        '--skip-coverage',
        '--report-only',
        '--coverage-file',
        COVERAGE_JSON,
        '--max',
        String(threshold),
        '--min-lines',
        '1',
        '--json',
        ...ctx.config.src.flatMap(dir => [
          '--include',
          `${dir.replace(/\/+$/, '')}/**`,
        ]),
        ...(ctx.config.crap.exclude ?? []).flatMap(pattern => [
          '--exclude',
          pattern,
        ]),
      ])
      if (failed) return { failed }
      const violations = (data.functions ?? [])
        .filter(fn => fn.level === 'fail')
        .map(fn => {
          const missing = fn.evidence === 'missing'
          return {
            file: namespace(fn.file),
            line: fn.line ?? 0,
            rule: `crap:${fn.name}`,
            msg: missing
              ? `no coverage evidence (CRAP ${fn.crap.toFixed(2)}, complexity ${fn.complexity})`
              : `CRAP ${fn.crap.toFixed(2)} (complexity ${fn.complexity}, coverage ${Number(fn.coverage).toFixed(1)}%) > ${threshold}`,
          }
        })
      return { violations }
    },
  },

}

function coverageTotals(data) {
  const totals = {
    lines: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    branches: { covered: 0, total: 0 },
    statements: { covered: 0, total: 0 },
  }
  const add = (metric, count) => {
    totals[metric].total += 1
    if (count > 0) totals[metric].covered += 1
  }
  for (const file of Object.values(data)) {
    const lines = new Map()
    for (const [id, location] of Object.entries(file.statementMap ?? {})) {
      const count = file.s?.[id] ?? 0
      add('statements', count)
      const line = location.start.line
      lines.set(line, Math.max(lines.get(line) ?? 0, count))
    }
    for (const count of lines.values()) add('lines', count)
    for (const count of Object.values(file.f ?? {})) add('functions', count)
    for (const counts of Object.values(file.b ?? {})) {
      for (const count of counts ?? []) add('branches', count)
    }
  }
  return totals
}

function needsCoverage(ctx) {
  const gates = ctx.config.gates ?? []
  return gates.includes('coverage') || gates.includes('crap')
}

function coverageProvider(root) {
  return ['coverage-v8', 'coverage-istanbul'].some(name =>
    fs.existsSync(path.join(root, 'node_modules', '@vitest', name))
  )
}

function namespace(file) {
  const parts = file.replace(/\.[^./]+$/, '').replace(/^\.?\//, '').split('/')
  if (parts[0] === 'src') parts.shift()
  return parts.join('.')
}

function affectedMode(ctx) {
  if (!ctx.affected) return null
  if (ctx.gateNames?.some(name => name === 'coverage' || name === 'crap')) {
    return null
  }
  const changed = ctx.affected.files ?? []
  const configChanged = changed.some(
    file =>
      !CODE.test(file) &&
      !file.endsWith('.md') &&
      !file.endsWith('.mdx') &&
      !file.startsWith('docs/')
  )
  if (configChanged) return null
  return { files: changed.filter(file => CODE.test(file)) }
}

export function vitest(ctx) {
  ctx.tested ??= vitestOnce(ctx)
  return ctx.tested
}

async function vitestOnce(ctx) {
  const vitestBin = bin(ctx.root, 'vitest')
  if (!vitestBin) return { skipped: 'vitest not installed' }
  const affected = affectedMode(ctx)
  const withCoverage =
    !affected && needsCoverage(ctx) && coverageProvider(ctx.root)
  const report = path.join(ctx.root, '.metrics', 'vitest.json')
  fs.rmSync(report, { force: true })
  if (withCoverage) {
    fs.rmSync(path.join(ctx.root, COVERAGE_JSON), { force: true })
  }
  fs.mkdirSync(path.dirname(report), { recursive: true })
  const targets = affected?.files ?? []
  if (affected && !targets.length) {
    return {
      data: { testResults: [] },
      code: 0,
      why: '',
      coverage: false,
      note: 'no affected code files; run the full test gate on main/PR',
    }
  }
  const r = await run(ctx.root, vitestBin, [
    ...(affected ? ['related', '--run', '--passWithNoTests', ...targets] : ['run']),
    ...(withCoverage ? ['--coverage', '--coverage.reporter=json'] : []),
    '--reporter=json',
    `--outputFile=${report}`,
  ])
  const why = (r.err || r.out).trim().split('\n').pop()
  try {
    return {
      data: JSON.parse(fs.readFileSync(report, 'utf8')),
      code: r.code,
      why,
      coverage: withCoverage,
      affected: Boolean(affected),
      note: affected ? `affected tests for ${targets.length} changed file(s)` : undefined,
    }
  } catch {
    return { failed: `vitest wrote no JSON report: ${why}` }
  }
}
