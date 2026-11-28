import { startVirtualChain, type VirtualChain } from '@desk/localchain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runDemo, type DemoResult } from '../src/demo/steps.ts'
import { startStack, type Stack } from '../src/index.ts'

/** The demo path is run here as `pnpm demo` runs it, so that it cannot stop working unnoticed. */
describe('the demo path', () => {
  let chain: VirtualChain
  let stack: Stack
  let result: DemoResult
  const steps: string[] = []
  const lines: string[] = []

  beforeAll(async () => {
    chain = await startVirtualChain()
    stack = await startStack(chain, chain.scheduler)
    result = await runDemo(chain, stack, {
      step: (number, title) => steps.push(`${number}. ${title}`),
      line: (text) => lines.push(text),
    })
  }, 300_000)

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it('goes through all thirteen steps, over six simulated days', () => {
    expect(steps).toHaveLength(13)
    expect(steps[0]).toContain('Faucet, session key, deposit')
    expect(steps[12]).toContain('locks at its upper limit')
    expect(result.daysSimulated).toBe(6)
  })

  it('shows each path once, and each refusal for its reason', () => {
    const text = lines.join('\n')
    for (const path of ['inventory buffer', 'hedge-first', 'internal offset'])
      expect(text).toContain(path)
    expect(text).toContain('REJECTED HEDGE_UNAVAILABLE')
    expect(text).toContain('REJECTED BUDGET_FULL')
    expect(text).toMatch(/Max leverage now \d\.\d\dx/)
    expect(text).toContain('REJECTED RISK_KERNEL_UNAVAILABLE')
    expect(text).toContain('refuses with BadRiskSignature')
    expect(text).toContain('REJECTED CLOSE_ONLY')
    expect(text).toContain('Statement of day 0')
    expect(text).toContain('coverage 100.00%')
    expect(text).toMatch(
      /Overnight interest on the \d+ positions carried through the night: \d\.\d\d in all/,
    )
  })

  it("reduces before the close what would not reach tomorrow's band, and leaves what does", () => {
    // Day 0 goes against the short of 300 shares at full leverage. It is reduced: by the shares that
    // bring the rest back inside the rule, not by the position. The two who hold 20 shares carry the
    // least margin of a position, which is more than the shares are worth: nothing is taken from them.
    const first = result.forcedReductions.filter((one) => one.day === 0 && !one.forBudget)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ symbolId: 4, who: 'Carol' })
    expect(first[0]?.size).toBeGreaterThan(0n)
    expect(first[0]?.size).toBeLessThan(100n)
    expect(lines.join('\n')).toMatch(
      /would not have reached tomorrow's (upper|lower) limit of [\d,.]+ with the margin it had/,
    )
  })

  it('reduces the side the bots filled, once tomorrow is counted and its clients had their time', () => {
    // The drill of step 7 left the short side of a stock full. Counted against tomorrow's scenario it
    // stands over, and nobody adds margin: each bot gives up its share, without a fee. On a later day the
    // side is counted anew, and may ask a share again; within one count nobody is reduced twice.
    const forBudget = result.forcedReductions.filter((one) => one.forBudget)
    for (const one of forBudget) {
      expect(one).toMatchObject({ symbolId: 3, feeUsd: 0n })
      expect(one.who).toMatch(/^Bot \d$/)
    }
    const atTheFirstClose = forBudget.filter((one) => one.day === 0)
    expect(atTheFirstClose.length).toBeGreaterThan(0)
    expect(new Set(atTheFirstClose.map((one) => one.who)).size).toBe(atTheFirstClose.length)
    expect(lines.join('\n')).toMatch(
      /stood over its budget once it was counted against tomorrow's scenario\. Its accounts had 75 s/,
    )
  })

  it('keeps a position whole that its owner added margin to, with her session key', () => {
    const text = lines.join('\n')
    expect(text).toMatch(/She adds [\d,.]+ from her free collateral, signed by her session key/)
    expect(text).toContain('At the close the desk reduced nothing of hers.')
    expect(result.forcedReductions.filter((one) => one.day === 1 && one.who === 'Alice')).toEqual(
      [],
    )
    expect(
      result.transactions.some((transaction) => transaction.what.startsWith('margin added')),
    ).toBe(true)
  })

  it('settles every transaction but the one that is meant to revert', async () => {
    const reverted = result.transactions.filter((transaction) => transaction.reverted)
    expect(reverted).toHaveLength(1)
    expect(result.transactions.length).toBeGreaterThanOrEqual(18)
    expect(new Set(result.transactions.map((transaction) => transaction.hash)).size).toBe(
      result.transactions.length,
    )
    for (const transaction of result.transactions) {
      const receipt = await chain.public.getTransactionReceipt({ hash: transaction.hash })
      expect(receipt.status, transaction.what).toBe(transaction.reverted ? 'reverted' : 'success')
    }
  })

  it('keeps the limit lock inside the budget, paid by the insurance fund, with capital where it was', () => {
    expect(result.badDebtUsd).toBeGreaterThan(0n)
    expect(result.badDebtUsd).toBeLessThan(result.singleSymbolBudgetUsd)
    // Nothing but the lock leaves bad debt: not a forced reduction, not a day of full leverage.
    expect(result.badDebtElsewhereUsd).toBe(0n)
    // The fund pays the bad debt and takes in the fee of every forced reduction. Nothing else moves it.
    const fees = result.forcedReductions.reduce((sum, one) => sum + one.feeUsd, 0n)
    expect(result.insuranceBefore - result.insuranceAfter).toBe(result.badDebtUsd - fees)
    const drift = result.capitalAfter - result.capitalBefore
    expect(drift > -100_000_000n && drift < 300_000_000n).toBe(true)
  })

  it('ends with books that balance against the chain and the providers', () => {
    expect(result.booksBalance).toBe(true)
  })
})
