import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readDeployment } from '@desk/sdk'
import { describe, expect, it } from 'vitest'
import { PINNED } from './pinned.ts'

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8')

/** A whole amount as the documents write it: 58,267. */
const shown = (amount: bigint): string => amount.toLocaleString('en-US')

/** The one row of a table that holds these cells in this order, with any cells between them. */
function row(text: string, cells: readonly string[]): string[] {
  const escaped = cells.map((cell) => cell.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(`^\\| ${escaped.join('[^\\n]*\\| ')}[^\\n]*$`, 'gm')
  return text.match(pattern) ?? []
}

/**
 * The README and docs/RISK.md quote what the scenario tests came to, to the dollar. The tests
 * pin those figures in `pinned.ts`, and this holds the documents to the same file. A figure
 * that moves fails its scenario first, and then this, until the documents say the new one.
 */
describe('the documents quote the figures that the scenario tests pin', () => {
  const readme = read('README.md')
  const risk = read('docs/RISK.md')
  const { g1, g2, g3, sameDirection } = PINNED

  it('the README: what each budget scenario cost, and what the kernel held in G2', () => {
    expect(row(readme, ['G2', `${shown(g2.badDebt)} against a budget of`])).toHaveLength(1)
    expect(row(readme, ['G3', `${shown(g3.badDebt)} against a budget of`])).toHaveLength(1)
    expect(
      row(readme, ['Same direction', `${shown(sameDirection.badDebt)} against a budget of`]),
    ).toHaveLength(1)
    expect(readme).toContain(
      `In G2 the kernel held ${shown(g2.heldAgainstTheBudget)} against the budget: ${shown(g2.countedAtTheScenarioPrice)} at the scenario price and ${shown(g2.allowance)} for closing. Buying back cost ${shown(g2.costBeyondTheScenarioPrice)} beyond that price.`,
    )
  })

  it('docs/RISK.md: the table of what the contracts did', () => {
    expect(row(risk, ['G2', `Bad debt ${shown(g2.badDebt)} against a budget of`])).toHaveLength(1)
    expect(row(risk, ['G3', `Bad debt ${shown(g3.badDebt)} against a budget of`])).toHaveLength(1)
    expect(
      row(risk, ['Same direction', `Bad debt ${shown(sameDirection.badDebt)} against a budget of`]),
    ).toHaveLength(1)
  })

  it('docs/RISK.md: the table of what was counted, what was held and what it cost', () => {
    // Scenario, counted at the scenario prices, allowance for closing, held against the budget, budget, bad debt.
    const line = (
      name: string,
      figures: { counted: bigint; held: bigint; badDebt: bigint },
    ): string[] =>
      row(risk, [
        name,
        shown(figures.counted),
        shown(figures.held - figures.counted),
        shown(figures.held),
        '',
        shown(figures.badDebt),
      ])
    expect(
      line('G2', {
        counted: g2.countedAtTheScenarioPrice,
        held: g2.heldAgainstTheBudget,
        badDebt: g2.badDebt,
      }),
    ).toHaveLength(1)
    expect(g2.heldAgainstTheBudget - g2.countedAtTheScenarioPrice).toBe(g2.allowance)
    expect(
      line('G3', {
        counted: g3.countedAtTheScenarioPrices,
        held: g3.heldAgainstTheBudget,
        badDebt: g3.badDebt,
      }),
    ).toHaveLength(1)
    expect(
      line('Same direction', {
        counted: sameDirection.countedAtTheScenarioPrices,
        held: sameDirection.heldAgainstTheBudget,
        badDebt: sameDirection.badDebt,
      }),
    ).toHaveLength(1)
  })

  it('docs/RISK.md: the sentences that name a figure of a scenario', () => {
    expect(risk).toContain(
      `the desk bought ${shown(g2.shares)} shares back for ${shown(g2.costBeyondTheScenarioPrice)} more`,
    )
    expect(risk).toContain(`against an allowance of ${shown(g2.allowance)}`)
    const [stronger, over] = g2.withTheYenStronger
    expect(risk).toContain(
      `the same scenario would have cost ${shown(stronger)} at the scenario price. That is ${shown(over)} more than the`,
    )
    expect(risk).toContain(`holds ${shown(g1.sharesLeft)} shares when the stock reaches its limit`)
  })
})

/**
 * The README lists the deployment on Base Sepolia: six addresses, when simulated day 0 opened, how
 * long a simulated day takes, and that the contracts deployed are those of `contracts/src`. All of it is the record's,
 * `contracts/deployments`,
 * which the services read. A new deployment writes a new record, and this fails until the README
 * says the same: the two move in one step.
 */
describe("the README's deployment is the record's", () => {
  const readme = read('README.md')
  const record = readDeployment(84_532)

  it('names each contract at the address the record gives it, with the explorer link to that address', () => {
    const { contracts } = record
    for (const [name, address] of [
      ['`DeskSettlement`', contracts.settlement],
      ['`DeskLimits`', contracts.limits],
      ['`MarginVault`', contracts.vault],
      ['`ReconAttestor`', contracts.recon],
      ['`TestUSDC`', contracts.collateral],
      ['Timelock', contracts.timelock],
    ] as const) {
      expect(
        row(readme, [name, `[\`${address}\`](https://sepolia.basescan.org/address/${address})`]),
        name,
      ).toHaveLength(1)
    }
  })

  it("says when the record's day 0 opened, how long a day takes, and that the contracts deployed are those published", () => {
    const opened = new Date(record.epoch * 1_000).toISOString()
    const day0 = `${opened.slice(0, 10)} ${opened.slice(11, 16)} UTC`
    expect(readme).toContain(
      `Simulated day 0 opened at ${day0}. A simulated day takes ${record.daySeconds} seconds. The contracts deployed are those of [\`contracts/src\`](contracts/src) as published here, unchanged since the deployment and verified on the explorer.`,
    )
    // What makes it so is a value of the files, which scripts/contract-sources.test.ts holds the repository to. A commit
    // would not do: the repository is published as one commit, without the history the deployment was made in.
    expect(record.sources).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(readme).not.toContain(record.commit.slice(0, 7))
  })
})
