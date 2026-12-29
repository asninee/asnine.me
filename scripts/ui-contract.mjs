import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = process.cwd()

const voidTags = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])
const headingTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const forbiddenComponentDirectories = new Set([
  'atoms',
  'molecules',
  'organisms',
  'templates',
])

const parseAttributes = source => {
  const attributes = {}
  const pattern =
    /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

  for (const match of source.matchAll(pattern)) {
    const name = match[1].toLowerCase()
    attributes[name] = match[2] ?? match[3] ?? match[4] ?? ''
  }

  return attributes
}

export const parseHtml = html => {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(
      /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,
      (match, tag) => `<${tag}></${tag}>`
    )
  const root = { tag: '#root', attributes: {}, children: [] }
  const stack = [root]
  const pattern = /<\/?([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g

  for (const match of cleaned.matchAll(pattern)) {
    const raw = match[0]
    const tag = match[1].toLowerCase()

    if (raw.startsWith('</')) {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if (stack[index].tag === tag) {
          stack.length = index
          break
        }
      }
      continue
    }

    const node = {
      tag,
      attributes: parseAttributes(match[2] ?? ''),
      children: [],
    }
    stack.at(-1).children.push(node)

    if (!voidTags.has(tag) && !raw.endsWith('/>')) stack.push(node)
  }

  return root
}

const walkFiles = (directory, matches) => {
  if (!existsSync(directory)) return []

  const files = []
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) {
      files.push(...walkFiles(path, matches))
    } else if (matches(entry)) {
      files.push(path)
    }
  }

  return files
}

const walkDirectories = directory => {
  if (!existsSync(directory)) return []

  const directories = []
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    if (!statSync(path).isDirectory()) continue
    directories.push(path, ...walkDirectories(path))
  }

  return directories
}

const walkNodes = (node, visit) => {
  for (const child of node.children) {
    visit(child)
    walkNodes(child, visit)
  }
}

const hasOwnHeading = node => {
  for (const child of node.children) {
    if (headingTags.has(child.tag)) return true
    if (child.tag === 'section') continue
    if (hasOwnHeading(child)) return true
  }

  return false
}

const hasAccessibleName = node => {
  const { attributes } = node
  if (attributes['aria-label']?.trim()) return true
  if (attributes['aria-labelledby']?.trim()) return true
  return hasOwnHeading(node)
}

const checkPage = (path, html) => {
  const errors = []
  const page = relative(projectRoot, path)
  const document = parseHtml(html)
  const nodes = []
  walkNodes(document, node => nodes.push(node))

  const htmlNode = nodes.find(node => node.tag === 'html')
  if (!htmlNode?.attributes.lang?.trim()) {
    errors.push(`${page}: <html> is missing lang`)
  }

  if (!/<title[^>]*>\s*\S/i.test(html)) {
    errors.push(`${page}: missing non-empty <title>`)
  }

  const mainCount = nodes.filter(node => node.tag === 'main').length
  if (mainCount !== 1) {
    errors.push(`${page}: expected exactly one <main>, found ${mainCount}`)
  }

  const headings = nodes.filter(node => headingTags.has(node.tag))
  const levels = headings.map(node => Number(node.tag[1]))

  if (levels.filter(level => level === 1).length !== 1) {
    errors.push(
      `${page}: expected exactly one <h1>, found ${levels.filter(level => level === 1).length}`
    )
  }
  if (levels[0] && levels[0] !== 1) {
    errors.push(`${page}: first heading is h${levels[0]}, expected h1`)
  }
  for (let index = 1; index < levels.length; index += 1) {
    if (levels[index] > levels[index - 1] + 1) {
      errors.push(
        `${page}: heading order skips from h${levels[index - 1]} to h${levels[index]}`
      )
    }
  }

  for (const section of nodes.filter(node => node.tag === 'section')) {
    if (!hasAccessibleName(section)) {
      errors.push(`${page}: <section> has no heading or accessible name`)
    }
  }

  for (const image of nodes.filter(node => node.tag === 'img')) {
    if (!Object.hasOwn(image.attributes, 'alt')) {
      errors.push(`${page}: <img> is missing alt`)
    }
  }

  for (const link of nodes.filter(node => node.tag === 'a')) {
    if (link.attributes.target?.toLowerCase() !== '_blank') continue
    const rel = (link.attributes.rel ?? '').toLowerCase().split(/\s+/)
    if (!rel.includes('noopener') || !rel.includes('noreferrer')) {
      errors.push(
        `${page}: target="_blank" link needs rel="noopener noreferrer"`
      )
    }
  }

  return errors
}

export const checkProject = root => {
  const errors = []
  const sourceRoot = join(root, 'src')
  const componentsRoot = join(sourceRoot, 'components')
  const uiDirectories = [
    componentsRoot,
    join(sourceRoot, 'pages'),
    join(sourceRoot, 'layouts'),
  ]

  for (const directory of walkDirectories(componentsRoot)) {
    if (forbiddenComponentDirectories.has(directory.split(sep).at(-1))) {
      errors.push(
        `${relative(root, directory)}: layer taxonomy folders (atoms/molecules/organisms/templates) are not allowed`
      )
    }
  }

  const uiFiles = uiDirectories.flatMap(directory =>
    walkFiles(directory, file => /\.(astro|tsx|jsx|vue|svelte)$/.test(file))
  )
  for (const path of uiFiles) {
    const source = readFileSync(path, 'utf8')
    if (/#[0-9a-fA-F]{3,8}\b/.test(source)) {
      errors.push(
        `${relative(root, path)}: raw hex color; use a semantic token`
      )
    }
  }

  const distRoot = join(root, 'dist')
  const pages = walkFiles(distRoot, file => file.endsWith('.html'))

  if (pages.length === 0) {
    errors.push('dist: no built HTML found; run `pnpm build` first')
  }

  for (const path of pages) {
    errors.push(...checkPage(path, readFileSync(path, 'utf8')))
  }

  return { errors, pages: pages.length, components: uiFiles.length }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const result = checkProject(projectRoot)

  if (result.errors.length > 0) {
    console.error(`ui-contract: ${result.errors.length} issue(s)`)
    for (const error of result.errors) console.error(`- ${error}`)
    process.exitCode = 1
  } else {
    console.log(
      `ui-contract: ok (${result.pages} pages, ${result.components} UI files)`
    )
  }
}
