import { DIR, bin, runJson } from '../util.mjs'

function cruise(ctx) {
  ctx.cruised ??= cruiseOnce(ctx)
  return ctx.cruised
}

async function cruiseOnce(ctx) {
  const depcruise = bin(ctx.root, 'depcruise')
  if (!depcruise) return { skipped: 'dependency-cruiser not installed' }
  const result = await runJson(ctx.root, depcruise, [
    '--config',
    `${DIR}/depcruise.cjs`,
    '--output-type',
    'json',
    ...ctx.config.src,
  ])
  // With an unsupported TypeScript (7.x) depcruise parses nothing and reports no violations.
  if (result.data && !result.data.modules?.length) {
    return {
      failed: 'depcruise parsed no modules; check its parser and config src',
    }
  }
  return result
}

export const qualityGates = {
  dead: {
    phases: ['precommit', 'prepush', 'ci'],
    needs: { packages: ['knip'], files: ['knip.json'] },
    async run(ctx) {
      const knip = bin(ctx.root, 'knip')
      if (!knip) return { skipped: 'knip not installed' }
      const { data, failed } = await runJson(ctx.root, knip, [
        '--reporter',
        'json',
        '--no-progress',
      ])
      if (failed) return { failed }
      const violations = (data.files ?? []).map(file => ({
        file,
        line: 0,
        rule: 'unused-file',
        msg: 'file is not imported',
      }))
      for (const issue of data.issues ?? []) {
        for (const [kind, items] of Object.entries(issue)) {
          const list = Array.isArray(items)
            ? items
            : items && typeof items === 'object'
              ? Object.values(items)
              : []
          for (const item of list) {
            if (!item || typeof item !== 'object' || !('name' in item)) continue
            violations.push({
              file: issue.file,
              line: item.line ?? 0,
              rule: `unused-${kind}`,
              msg: item.name,
            })
          }
        }
      }
      return { violations }
    },
  },

  deps: {
    phases: ['precommit', 'prepush', 'ci'],
    needs: {
      packages: ['dependency-cruiser', '@swc/core'],
      files: [`${DIR}/depcruise.cjs`],
    },
    async run(ctx) {
      const graph = await cruise(ctx)
      if (!graph.data) return graph
      return {
        violations: (graph.data.summary?.violations ?? []).map(violation => ({
          file: violation.from,
          line: 0,
          rule: violation.rule?.name ?? 'deps',
          msg: violation.cycle
            ? `cycle: ${violation.cycle.map(item => item.name ?? item).join(' -> ')}`
            : `-> ${violation.to}`,
        })),
      }
    },
  },

}
