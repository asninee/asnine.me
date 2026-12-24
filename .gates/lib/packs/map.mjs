import fs from 'node:fs'
import path from 'node:path'
import { DIR, git } from '../util.mjs'
import { MAP_FILE, buildMap, refreshMap } from '../graph.mjs'

// The module map in kb/ must match the import graph; projects without kb/ have no map to check.
export const mapGates = {
  map: {
    phases: ['precommit', 'ci'],
    fileScoped: false,
    needs: {
      packages: ['dependency-cruiser', '@swc/core'],
      files: [`${DIR}/depcruise.cjs`],
    },
    async run(ctx) {
      if (!fs.existsSync(path.join(ctx.root, 'kb'))) {
        return { violations: [] }
      }
      if (ctx.staged) {
        const result = await refreshMap(ctx.root, ctx.config)
        if (typeof result !== 'string') return result
        if (result === 'wrote') git(ctx.root, ['add', MAP_FILE, 'kb/INDEX.md'])
        return {
          violations: [],
          note: result === 'wrote' ? 'regenerated and staged' : undefined,
        }
      }
      const built = await buildMap(ctx)
      if (!built.text) return built
      const target = path.join(ctx.root, MAP_FILE)
      if (!fs.existsSync(target)) {
        return {
          violations: [
            { file: MAP_FILE, line: 0, rule: 'map-missing', msg: 'run gates map' },
          ],
        }
      }
      if (fs.readFileSync(target, 'utf8') !== built.text) {
        return {
          violations: [
            {
              file: MAP_FILE,
              line: 0,
              rule: 'map-stale',
              msg: 'imports changed; run gates map',
            },
          ],
        }
      }
      return { violations: [] }
    },
  },
}
