import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildDeployParams } from '../scripts/vectors.ts'
import { APP_NAME } from '../src/index.ts'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (file: string): string => readFileSync(path.join(root, file), 'utf8')

/**
 * Every file of the repository: what it tracks, and what is new and not ignored. A library
 * that is checked out as a module of its own is a directory here, and is not ours to read.
 */
const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  {
    cwd: root,
    encoding: 'utf8',
  },
)
  .split('\0')
  .filter(
    (file) => file !== '' && statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile(),
  )

/** The name as a word of its own, in either case: as a common word in lower case it is still the name. */
const escaped = APP_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const asAWord = new RegExp(`\\b${escaped}\\b`, 'i')

describe('the name of the service', () => {
  it('is written in one place of the code', () => {
    // Where the name is spelled out. A file that is not text, such as a font, cannot spell it. A name that only
    // begins a longer word, such as a domain's, is not the name.
    const named = files.filter((file) => asAWord.test(read(file)))
    // A deployment's record says the name that deployment was made with.
    const beyondRecords = named.filter((file) => !/^contracts\/deployments\/\d+\.json$/.test(file))
    expect(beyondRecords.sort()).toEqual([
      // The licence, which names its authors.
      'LICENSE',
      // The one document that names it, in its heading.
      'README.md',
      // The root package, which the owner named.
      'package.json',
      // The one place in the code.
      'packages/params/src/name.ts',
      // Written from there by `pnpm vectors`.
      'packages/params/vectors/deploy.generated.json',
    ])
  })

  it('heads the README, next to the line that says this is a testnet simulation', () => {
    const lines = read('README.md').split('\n')
    expect(lines[0]).toBe(`# ${APP_NAME}`)
    // Nothing stands between the name and the notice.
    const next = lines.slice(1).find((line) => line.trim() !== '')
    expect(next?.startsWith('> Testnet simulation.')).toBe(true)
  })

  it('is the name a new deployment is given, which a client sees when signing', () => {
    expect(buildDeployParams().name).toBe(APP_NAME)
    // A name a wallet can show on one line.
    expect(APP_NAME).toBe(APP_NAME.trim())
    expect(APP_NAME).toMatch(/^[^\r\n]{1,32}$/)
  })
})
