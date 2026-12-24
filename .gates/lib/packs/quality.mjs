import {
  DIR,
  bin,
  clearMetrics,
  pythonTool,
  readMetrics,
  run,
  runJson,
} from '../util.mjs'
import { cruise } from '../graph.mjs'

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

  dup: {
    phases: ['ci'],
    needs: { tools: ['dryer'] },
    async run(ctx) {
      const dryer = pythonTool('dryer')
      if (!dryer) return { skipped: 'dryer not fetched (gates tools)' }
      clearMetrics(ctx.root, 'dry.edn')
      const r = await run(ctx.root, dryer, [
        '--threshold',
        String(ctx.config.dup.threshold),
        ...ctx.config.src,
      ])
      const edn = readMetrics(ctx.root, 'dry.edn')
      if (edn === null) {
        return {
          failed: `dryer wrote no .metrics/dry.edn: ${(r.err || r.out).trim().split('\n').pop()}`,
        }
      }
      const violations = []
      for (const chunk of edn.split(/\{:score /).slice(1)) {
        const score = parseFloat(chunk)
        const [left, right] = [
          ...chunk.matchAll(/:file "([^"]+)", :start-line (\d+), :end-line (\d+)/g),
        ]
        if (!left || !right) continue
        violations.push({
          file: left[1],
          line: +left[2],
          rule: `dup:${right[1]}`,
          msg: `${score.toFixed(2)} similar to ${right[1]}:${right[2]}-${right[3]}`,
        })
      }
      return { violations }
    },
  },

}
