import { DIR } from './util.mjs'

// Gate metadata is always needed (presets, init, phase routing); implementations load on demand.
export const PACKS = {
  ts: ['types', 'format', 'lint', 'silence', 'size'],
  quality: ['dead', 'deps'],
  tests: ['test', 'coverage', 'crap'],
}

export const GATE_META = {
  types: {
    pack: 'ts',
    phases: ['precommit', 'prepush', 'ci'],
    needs: {},
  },
  format: {
    pack: 'ts',
    phases: ['edit', 'precommit', 'prepush', 'ci'],
    needs: { packages: ['oxfmt'], files: ['oxfmt.config.ts'] },
  },
  lint: {
    pack: 'ts',
    phases: ['edit', 'precommit', 'prepush', 'ci'],
    needs: {
      packages: ['oxlint', 'oxlint-tsgolint', 'ultracite'],
      files: ['oxlint.config.ts'],
    },
  },
  silence: {
    pack: 'ts',
    phases: ['edit', 'precommit', 'prepush', 'ci'],
    needs: {},
  },
  size: {
    pack: 'ts',
    phases: ['precommit', 'prepush', 'ci'],
    needs: {},
    unbaselined: true,
  },
  dead: {
    pack: 'quality',
    phases: ['precommit', 'prepush', 'ci'],
    needs: { packages: ['knip'], files: ['knip.json'] },
  },
  deps: {
    pack: 'quality',
    phases: ['precommit', 'prepush', 'ci'],
    needs: {
      packages: ['dependency-cruiser', '@swc/core'],
      files: [`${DIR}/depcruise.cjs`],
    },
  },
  test: {
    pack: 'tests',
    phases: ['prepush', 'ci'],
    needs: { packages: ['vitest'] },
    unbaselined: true,
  },
  coverage: {
    pack: 'tests',
    phases: ['prepush', 'ci'],
    needs: { packages: ['vitest', '@vitest/coverage-v8'] },
    unbaselined: true,
  },
  crap: {
    pack: 'tests',
    phases: ['prepush', 'ci'],
    needs: {
      packages: ['vitest', '@vitest/coverage-v8', 'crap-ts'],
    },
  },
}

export function packsFor(gateIds) {
  return Object.entries(PACKS)
    .filter(([, ids]) => ids.some(id => gateIds.includes(id)))
    .map(([pack]) => pack)
}
