// @ts-check
/**
 * Reads an lcov report and says, per source file, how much of it the tests ran.
 * Nothing here touches the disk, so it can be unit-tested.
 */

/**
 * @typedef {object} FileCoverage
 * @property {string} file
 * @property {number} lines Lines the report knows.
 * @property {number} linesHit
 * @property {number} branches
 * @property {number} branchesHit
 */

/**
 * @param {string} lcov The text of an lcov report.
 * @returns {FileCoverage[]} One entry per source file, in the order of the report.
 */
export function summarise(lcov) {
  /** @type {FileCoverage[]} */
  const files = []
  /** @type {FileCoverage | null} */
  let current = null
  for (const raw of lcov.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('SF:')) {
      current = { file: line.slice(3), lines: 0, linesHit: 0, branches: 0, branchesHit: 0 }
      files.push(current)
    } else if (current && line.startsWith('DA:')) {
      const hits = Number(line.slice(3).split(',')[1] ?? '0')
      current.lines += 1
      if (hits > 0) current.linesHit += 1
    } else if (current && line.startsWith('BRDA:')) {
      const taken = line.slice(5).split(',')[3] ?? '-'
      current.branches += 1
      if (taken !== '-' && Number(taken) > 0) current.branchesHit += 1
    } else if (line === 'end_of_record') {
      current = null
    }
  }
  return files
}

/**
 * @param {number} hit
 * @param {number} total
 * @returns {number} The share in percent. A file with nothing to cover counts as fully covered.
 */
export function percent(hit, total) {
  return total === 0 ? 100 : (100 * hit) / total
}

/**
 * @param {readonly FileCoverage[]} files
 * @param {{ prefix: string, minLines: number, minBranches: number }} rule
 * @returns {string[]} What is below the rule, one sentence per finding. Empty if all is well.
 */
export function shortfalls(files, rule) {
  const subject = files.filter((entry) => entry.file.startsWith(rule.prefix))
  if (subject.length === 0) return [`the report holds no file under ${rule.prefix}`]
  /** @type {string[]} */
  const problems = []
  for (const entry of subject) {
    const lines = percent(entry.linesHit, entry.lines)
    const branches = percent(entry.branchesHit, entry.branches)
    if (lines < rule.minLines) {
      problems.push(`${entry.file}: ${lines.toFixed(2)}% of lines, below ${String(rule.minLines)}%`)
    }
    if (branches < rule.minBranches) {
      problems.push(
        `${entry.file}: ${branches.toFixed(2)}% of branches, below ${String(rule.minBranches)}%`,
      )
    }
  }
  return problems
}
