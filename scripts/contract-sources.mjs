#!/usr/bin/env node
// @ts-check
/**
 * Names the contracts' sources as they stand: one value for everything under `contracts/src`.
 *
 *   node scripts/contract-sources.mjs
 *
 * A deployment's record carries the value of the sources it was built from, beside the commit.
 * A test holds the repository against the record: once contracts are deployed, `contracts/src`
 * changes with a new deployment or not at all. The value is worked out from the files and
 * needs no history, so it is the same in a clone, in an export of one commit and in CI.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

/** Where the contracts' sources are. */
export const CONTRACT_SOURCES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'contracts',
  'src',
)

/**
 * Every file under a directory, by its path from there, in the order of the paths.
 * @param {string} directory
 * @param {string} [from]
 * @returns {string[]}
 */
function filesOf(directory, from = '') {
  const found = []
  for (const entry of readdirSync(path.join(directory, from), { withFileTypes: true })) {
    const name = from === '' ? entry.name : `${from}/${entry.name}`
    if (entry.isDirectory()) found.push(...filesOf(directory, name))
    else if (entry.isFile()) found.push(name)
  }
  return found.sort()
}

/**
 * One value for the names and the contents of every file under a directory. A byte changed, a
 * file added, taken away or renamed gives another value. The order the files were written in
 * and their dates do not.
 * @param {string} [directory]
 * @returns {string}
 */
export function contractSourcesId(directory = CONTRACT_SOURCES) {
  const all = createHash('sha256')
  for (const name of filesOf(directory)) {
    const content = createHash('sha256').update(readFileSync(path.join(directory, name)))
    all.update(`${name}\n${content.digest('hex')}\n`)
  }
  return `sha256:${all.digest('hex')}`
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(contractSourcesId())
}
