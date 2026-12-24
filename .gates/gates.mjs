#!/usr/bin/env node
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main } from './lib/cli.mjs'

export { BUILTIN_GATES as GATES, makeCommandGate, PRESETS } from './lib/gates.mjs'
export { moduleGraph, renderMap } from './lib/graph.mjs'
export { counts, newViolations, raised } from './lib/baseline.mjs'
export { volume } from './lib/util.mjs'
export { check } from './lib/runner.mjs'

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main()
}
