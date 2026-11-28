import { describe, expect, it } from 'vitest'
import { percent, shortfalls, summarise } from './lcov.mjs'

const REPORT = [
  'TN:',
  'SF:src/Vault.sol',
  'DA:10,4',
  'DA:11,0',
  'DA:12,1',
  'BRDA:10,0,0,2',
  'BRDA:10,0,1,-',
  'BRDA:12,1,0,0',
  'BRDA:12,1,1,7',
  'end_of_record',
  'SF:test/Vault.t.sol',
  'DA:5,0',
  'end_of_record',
  'SF:src/Pure.sol',
  'DA:3,9',
  'end_of_record',
].join('\n')

describe('summarise', () => {
  it('counts lines and branches per file', () => {
    expect(summarise(REPORT)).toEqual([
      { file: 'src/Vault.sol', lines: 3, linesHit: 2, branches: 4, branchesHit: 2 },
      { file: 'test/Vault.t.sol', lines: 1, linesHit: 0, branches: 0, branchesHit: 0 },
      { file: 'src/Pure.sol', lines: 1, linesHit: 1, branches: 0, branchesHit: 0 },
    ])
  })

  it('reads Windows line endings and an empty report', () => {
    expect(summarise(REPORT.replaceAll('\n', '\r\n'))).toHaveLength(3)
    expect(summarise('')).toEqual([])
  })
})

describe('percent', () => {
  it('counts a file with nothing to cover as covered', () => {
    expect(percent(0, 0)).toBe(100)
    expect(percent(1, 4)).toBe(25)
  })
})

describe('shortfalls', () => {
  const files = summarise(REPORT)

  it('names each file below the floor and what it misses', () => {
    const problems = shortfalls(files, { prefix: 'src/', minLines: 90, minBranches: 60 })
    expect(problems).toEqual([
      'src/Vault.sol: 66.67% of lines, below 90%',
      'src/Vault.sol: 50.00% of branches, below 60%',
    ])
  })

  it('looks only at files under the prefix', () => {
    expect(shortfalls(files, { prefix: 'src/', minLines: 60, minBranches: 50 })).toEqual([])
  })

  it('does not pass a report that holds none of the files', () => {
    expect(shortfalls(files, { prefix: 'contracts/', minLines: 0, minBranches: 0 })).toEqual([
      'the report holds no file under contracts/',
    ])
  })
})
