#!/usr/bin/env node
// @ts-check
/**
 * Fails if the contracts' test coverage is below the floor. Run after
 * `forge coverage --report lcov` in `contracts/`:
 *
 *   node scripts/coverage-floor/check.mjs contracts/lcov.info
 */
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { percent, shortfalls, summarise } from './lcov.mjs'

/** Every contract in `src/` stays at or above this. The aim of the build was 90% of lines on two of them. */
const RULE = { prefix: 'src/', minLines: 98, minBranches: 95 }

const path = process.argv[2]
if (!path) {
  console.error('usage: node scripts/coverage-floor/check.mjs <lcov file>')
  process.exit(2)
}

const files = summarise(readFileSync(path, 'utf8'))
for (const entry of files.filter((item) => item.file.startsWith(RULE.prefix))) {
  const lines = percent(entry.linesHit, entry.lines).toFixed(2).padStart(6)
  const branches = percent(entry.branchesHit, entry.branches).toFixed(2).padStart(6)
  console.log(`${entry.file.padEnd(28)} lines ${lines}%   branches ${branches}%`)
}

const problems = shortfalls(files, RULE)
if (problems.length > 0) {
  console.error('coverage is below the floor:')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
