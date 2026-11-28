import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { contractSourcesId } from './contract-sources.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
/** The commit of the first deployment to Base Sepolia, of 15 November 2026. */
const FIRST_DEPLOYMENT = '8edc3eaaf08259db6d02afa7782d59dbe8f4e4bd'

describe("the name of the contracts' sources", () => {
  const made: string[] = []
  const directory = (files: Record<string, string>): string => {
    const root = mkdtempSync(path.join(tmpdir(), 'sources-'))
    made.push(root)
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
      writeFileSync(path.join(root, name), content)
    }
    return root
  }

  afterAll(() => {
    for (const root of made) rmSync(root, { recursive: true, force: true })
  })

  it('is one value for the names and the contents of the files, whatever order they were written in', () => {
    const one = directory({ 'A.sol': 'contract A {}', 'interfaces/IA.sol': 'interface IA {}' })
    const other = directory({ 'interfaces/IA.sol': 'interface IA {}', 'A.sol': 'contract A {}' })
    expect(contractSourcesId(one)).toBe(contractSourcesId(other))
    expect(contractSourcesId(one)).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('is another value after a byte has changed, a file was added, or one was renamed', () => {
    const files = { 'A.sol': 'contract A {}', 'interfaces/IA.sol': 'interface IA {}' }
    const before = contractSourcesId(directory(files))
    expect(contractSourcesId(directory({ ...files, 'A.sol': 'contract A { }' }))).not.toBe(before)
    expect(contractSourcesId(directory({ ...files, 'B.sol': '' }))).not.toBe(before)
    const renamed = directory(files)
    renameSync(path.join(renamed, 'A.sol'), path.join(renamed, 'B.sol'))
    expect(contractSourcesId(renamed)).not.toBe(before)
  })
})

describe('the record of the deployment to Base Sepolia', () => {
  const record = JSON.parse(
    readFileSync(path.join(here, '..', 'contracts', 'deployments', '84532.json'), 'utf8'),
  ) as { commit: string; sources?: string }

  it('names the sources it was built from, and they are the sources in the repository', () => {
    if (record.commit === FIRST_DEPLOYMENT) {
      // The first deployment was recorded before a record named its sources. The contracts have changed
      // since, and the README says so: it is there for review, and the second deployment replaces it.
      expect(record.sources).toBeUndefined()
      return
    }
    expect(
      record.sources,
      `contracts/src is not what was deployed from ${record.commit}: deploy again, or take the change back`,
    ).toBe(contractSourcesId())
  })
})
