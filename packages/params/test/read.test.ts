import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DEMO, ONCHAIN, RISK, STARTING_VALUES } from '../src/index.ts'

/**
 * A parameter that nothing reads is a claim the code does not keep: a reader takes
 * "night stocks close only: true" for a switch, and it is not one. So every value of the
 * exported parameter objects must be read by code somewhere in the workspace. A value
 * that is only documentation belongs in the documents.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
/** Where code lives: every package, service and app, and the scripts that generate vectors or deploy. */
const CODE_DIRS = ['packages', 'services', 'apps', 'scripts']
const SKIP_DIRS = new Set([
  'node_modules',
  'test',
  'tests',
  'dist',
  'vectors',
  'lib',
  'out',
  'cache',
])
const CODE_FILE = /\.(?:ts|tsx|mts|mjs|js)$/
const TEST_FILE = /\.test\.[a-z]+$/

function codeFiles(dir: string): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : codeFiles(full)
    return CODE_FILE.test(entry.name) && !TEST_FILE.test(entry.name) ? [full] : []
  })
}

const CODE = CODE_DIRS.flatMap((dir) => codeFiles(path.join(ROOT, dir)))
  .map((file) => readFileSync(file, 'utf8'))
  .join('\n')

/** The keys of a parameter object that no code reads as `NAME.key`. */
function unread(name: string, parameters: object): string[] {
  return Object.keys(parameters).filter(
    (key) => !new RegExp(`\\b${name}\\s*\\.\\s*${key}\\b`).test(CODE),
  )
}

describe('every exported parameter is read by code', () => {
  it('finds the code of the workspace', () => {
    expect(CODE.length).toBeGreaterThan(100_000)
    // The check itself: a key that exists nowhere is reported.
    expect(unread('RISK', { noSuchParameter: 1 })).toEqual(['noSuchParameter'])
  })

  it.each([
    ['RISK', RISK],
    ['STARTING_VALUES', STARTING_VALUES],
    ['DEMO', DEMO],
    ['ONCHAIN', ONCHAIN],
  ] as const)('%s has no value that nothing reads', (name, parameters) => {
    expect(unread(name, parameters)).toEqual([])
  })
})
