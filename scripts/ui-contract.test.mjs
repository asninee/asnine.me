import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const script = new URL('./ui-contract.mjs', import.meta.url)
const temporaryDirectories = []

const write = (root, path, content) => {
  const destination = join(root, path)
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, content)
}

const createProject = () => {
  const root = mkdtempSync(join(tmpdir(), 'asnine-ui-contract-'))
  temporaryDirectories.push(root)
  write(
    root,
    'src/components/Card.astro',
    '<div class="bg-bg text-pri"><slot /></div>\n'
  )
  write(
    root,
    'dist/index.html',
    `<!doctype html>
<html lang="en">
  <head><title>Home</title></head>
  <body>
    <main>
      <h1>Home</h1>
      <section>
        <h2>About</h2>
        <img src="/photo.png" alt="" />
        <a href="https://example.com" target="_blank" rel="noopener noreferrer">Example</a>
      </section>
    </main>
  </body>
</html>
`
  )

  return root
}

const runCheck = root =>
  spawnSync(process.execPath, [script.pathname], {
    cwd: root,
    encoding: 'utf8',
  })

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('ui-contract', () => {
  it('accepts a valid project', () => {
    const result = runCheck(createProject())

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('ui-contract: ok')
  })

  it('rejects a section without a heading or accessible name', () => {
    const root = createProject()
    write(
      root,
      'dist/index.html',
      '<!doctype html><html lang="en"><head><title>Home</title></head><body><main><h1>Home</h1><section><p>No heading</p></section></main></body></html>'
    )

    const result = runCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      '<section> has no heading or accessible name'
    )
  })

  it('rejects raw hex colors in UI sources', () => {
    const root = createProject()
    write(
      root,
      'src/components/Card.astro',
      "<div class='text-[#fff]'><slot /></div>\n"
    )

    const result = runCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('raw hex color')
  })

  it('rejects layer taxonomy folders', () => {
    const root = createProject()
    write(root, 'src/components/atoms/Card.astro', '<div><slot /></div>\n')

    const result = runCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('layer taxonomy folders')
  })

  it('rejects unsafe blank links and images without alt', () => {
    const root = createProject()
    write(
      root,
      'dist/index.html',
      '<!doctype html><html lang="en"><head><title>Home</title></head><body><main><h1>Home</h1><img src="/photo.png"><a href="https://example.com" target="_blank">Example</a></main></body></html>'
    )

    const result = runCheck(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('<img> is missing alt')
    expect(result.stderr).toContain('target="_blank" link needs rel')
  })
})
