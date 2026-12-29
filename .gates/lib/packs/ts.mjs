import fs from 'node:fs'
import path from 'node:path'
import {
  CODE,
  bin,
  changedSince,
  git,
  isSourceFile,
  isTestFile,
  listFiles,
  readOrNull,
  reason,
  rel,
  run,
  runJson,
  signed,
  volume,
} from '../util.mjs'
import { GATE_META } from '../meta.mjs'

const SILENCER_WORDS = [
  ['eslint', 'disable'],
  ['oxlint', 'disable'],
  ['biome', 'ignore'],
  ['@ts', 'ignore'],
  ['@ts', 'nocheck'],
  ['c8', 'ignore'],
  ['istanbul', 'ignore'],
  ['v8', 'ignore'],
  ['Stryker', 'disable'],
]
const SILENCERS = new RegExp(
  `(${SILENCER_WORDS.map(parts => parts.join('-')).join('|')})`
)

// Keep only comment text, with code and string literals replaced by spaces so line numbers stay.
// A fixture quoting a suppression directive inside a test string is not a suppression; real comments match.
function commentText(text) {
  const chars = [...text]
  const out = Array(chars.length).fill(null)
  let state = 'code'
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i]
    const next = chars[i + 1]
    if (state === 'code') {
      if (c === '/' && next === '/') {
        state = 'line'
        out[i] = ' '
        out[i + 1] = ' '
        i += 1
      } else if (c === '/' && next === '*') {
        state = 'block'
        out[i] = ' '
        out[i + 1] = ' '
        i += 1
      } else if (c === "'" || c === '"' || c === '`') {
        state = c === "'" ? 'single' : c === '"' ? 'double' : 'template'
        out[i] = ' '
      } else {
        out[i] = c === '\n' ? '\n' : ' '
      }
      continue
    }
    if (state === 'line') {
      if (c === '\n') {
        state = 'code'
        out[i] = '\n'
      } else out[i] = c
      continue
    }
    if (state === 'block') {
      if (c === '*' && next === '/') {
        state = 'code'
        out[i] = ' '
        out[i + 1] = ' '
        i += 1
      } else {
        out[i] = c === '\n' ? '\n' : c
      }
      continue
    }
    // string / template literal: skip escapes and the closing quote
    if (c === '\\') {
      out[i] = ' '
      if (i + 1 < chars.length) {
        out[i + 1] = chars[i + 1] === '\n' ? '\n' : ' '
        i += 1
      }
    } else {
      out[i] = c === '\n' ? '\n' : ' '
      if (
        (state === 'single' && c === "'") ||
        (state === 'double' && c === '"') ||
        (state === 'template' && c === '`')
      ) {
        state = 'code'
      }
    }
  }
  return out.join('')
}

// Built-in gates. Each declares the phases it belongs to, what init/tools must install, and run(ctx).
// `unbaselined` gates (tests, size) never accept existing violations from the baseline.
export const tsGates = {
  types: {
    ...GATE_META.types,
    async run(ctx) {
      const tsc = bin(ctx.root, 'tsc')
      if (!tsc) return { skipped: 'typescript not installed' }
      const r = await run(ctx.root, tsc, ['--noEmit', '--pretty', 'false'])
      const violations = []
      for (const line of `${r.out}\n${r.err}`.split('\n')) {
        const match =
          line.match(/^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/) ??
          line.match(/^(.+?):(\d+):\d+ - error (TS\d+): (.*)$/)
        if (match) {
          violations.push({
            file: rel(ctx.root, match[1]),
            line: +match[2],
            rule: match[3],
            msg: match[4],
          })
        }
      }
      if (r.code && !violations.length) {
        return { failed: `tsc failed: ${reason(r)}` }
      }
      return { violations }
    },
  },

  format: {
    ...GATE_META.format,
    fileScoped: false,
    async run(ctx) {
      const oxfmt = bin(ctx.root, 'oxfmt')
      if (!oxfmt) return { skipped: 'oxfmt not installed' }
      if (!fs.existsSync(path.join(ctx.root, 'oxfmt.config.ts'))) {
        return { skipped: 'oxfmt.config.ts not configured' }
      }
      const args = ['--list-different']
      if (ctx.files?.length && !ctx.staged) args.push(...ctx.files)
      const r = await run(ctx.root, oxfmt, args)
      if (r.missing) return { skipped: 'oxfmt could not start' }
      if (r.code === 0) return { violations: [] }
      const files = [
        ...new Set(
          `${r.out}\n${r.err}`
            .split('\n')
            .map(line => line.trim())
            .filter(line => line && fs.existsSync(path.join(ctx.root, line)))
            .map(line => rel(ctx.root, line))
        ),
      ]
      if (!files.length) return { failed: `oxfmt failed: ${reason(r)}` }
      return {
        violations: files.map(file => ({
          file,
          line: 0,
          rule: 'format',
          msg: 'not formatted; run oxfmt',
        })),
      }
    },
  },

  lint: {
    ...GATE_META.lint,
    async run(ctx) {
      const oxlint = bin(ctx.root, 'oxlint')
      if (!oxlint) return { skipped: 'oxlint not installed' }
      // Without the type-aware backend oxlint silently skips rules like switch-exhaustiveness-check.
      if (!bin(ctx.root, 'tsgolint')) {
        return {
          skipped: 'oxlint-tsgolint not installed; type-aware rules would be silently off',
        }
      }
      const targets = ctx.files ?? ctx.config.src
      if (!targets.length) return { violations: [] }
      const { data, failed } = await runJson(ctx.root, oxlint, [
        '--type-aware',
        '-f',
        'json',
        ...targets,
      ])
      if (failed) return { failed }
      const diagnostics = Array.isArray(data)
        ? data
        : (data.diagnostics ?? [])
      return {
        violations: diagnostics.map(diagnostic => ({
          file: rel(ctx.root, diagnostic.filename ?? diagnostic.file ?? '?'),
          line: diagnostic.labels?.[0]?.span?.line ?? diagnostic.line ?? 0,
          rule: String(diagnostic.code ?? diagnostic.rule ?? 'lint').replace(
            /^eslint\((.*)\)$/,
            '$1'
          ),
          msg: diagnostic.message,
        })),
      }
    },
  },

  silence: {
    ...GATE_META.silence,
    async run(ctx) {
      const files = (ctx.files ?? listFiles(ctx.root, ctx.config.src)).filter(
        file => CODE.test(file)
      )
      const violations = []
      for (const file of files) {
        const abs = path.join(ctx.root, file)
        if (!fs.existsSync(abs)) continue
        commentText(fs.readFileSync(abs, 'utf8'))
          .split('\n')
          .forEach((text, index) => {
            const match = text.match(SILENCERS)
            if (match) {
              violations.push({
                file,
                line: index + 1,
                rule: match[1],
                msg: 'switches a check off (all of these are banned); fix the code instead',
              })
            }
          })
      }
      return { violations }
    },
  },

  // Less code for the same demands. A change that grows src volume must also change a test.
  size: {
    ...GATE_META.size,
    async run(ctx) {
      const base = ctx.base ?? 'HEAD'
      if (
        git(ctx.root, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${base}^{commit}`,
        ]) === null
      ) {
        return { skipped: `no commit ${base} to compare with` }
      }
      const changed = changedSince(
        ctx.root,
        ctx.base ?? 'HEAD',
        ctx.staged
      )
      const now = file =>
        ctx.staged
          ? git(ctx.root, ['show', `:${file}`])
          : readOrNull(path.join(ctx.root, file))
      const deltas = changed
        .filter(file => isSourceFile(ctx.config, file))
        .map(file => ({
          file,
          delta:
            volume(now(file) ?? '') -
            volume(git(ctx.root, ['show', `${base}:${file}`]) ?? ''),
        }))
      const total = deltas.reduce((sum, item) => sum + item.delta, 0)
      const note = `src volume ${signed(total)} since ${base}${total < 0 ? ' (less code)' : ''}`
      if (total <= 0 || changed.some(file => isTestFile(ctx.config, file))) {
        return { violations: [], note }
      }
      if (process.env.GATES_ALLOW_RAISE === '1') {
        return {
          violations: [],
          note: `${note}, no test change, accepted by GATES_ALLOW_RAISE`,
        }
      }
      return {
        violations: deltas
          .filter(item => item.delta > 0)
          .sort((a, b) => b.delta - a.delta)
          .map(item => ({
            file: item.file,
            line: 0,
            rule: 'size',
            msg: `volume ${signed(item.delta)} with no test change: shrink it, or test the behaviour it adds`,
          })),
      }
    },
  },
}
