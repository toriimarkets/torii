import { localAccount, startVirtualChain, type VirtualChain } from '@desk/localchain'
import { memoryLogger } from '@desk/runtime'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeskClient, Operator, startStack, whileTimePasses, type Stack } from '../src/index.ts'
import { NO_LEAST_MARGIN } from './world.ts'

const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)

/**
 * The budget-full drill. Labelled bot accounts fill most of one stock's budget on one side.
 * A client's order at full leverage is then refused, with the leverage that still fits, and
 * the same order with that much margin is accepted.
 */
describe('a full budget', () => {
  let chain: VirtualChain
  let stack: Stack
  let alice: DeskClient
  let bots: DeskClient[]
  const log = memoryLogger()

  /** Lets virtual time pass while something is under way. */
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)

  beforeAll(async () => {
    chain = await startVirtualChain(NO_LEAST_MARGIN)
    stack = await startStack(chain, chain.scheduler, { logger: log.logger })
    alice = new DeskClient(stack, localAccount('trader: alice'))
    // Team accounts, labelled as bots. No public statistic counts them.
    bots = [1, 2, 3, 4, 5, 6, 7].map(
      (number) => new DeskClient(stack, localAccount(`bot ${number}`), 'bot'),
    )
    await during(Promise.all([alice.onboard(), ...bots.map((bot) => bot.onboard())]), 6_000)
    // Eight hundred shares at full leverage take more than the faucet gives. The bots get the rest from the treasury.
    const operator = new Operator(stack)
    for (const bot of bots) {
      await during(operator.fundTeamAccount(bot.address, 5_000_000_000n), 1_500)
      await during(bot.deposit(5_000_000_000n), 1_500)
    }
    const start = stack.clock.epochMs + 90_400
    if (chain.scheduler.now() < start) await chain.scheduler.advanceTo(start)
  })

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it('is nearly filled by seven bot accounts: six with eight hundred shares, one with five hundred', async () => {
    // The cap is 55 board lots by the count of the risk kernel, which has the cost of closing in it. One
    // account's share is held against the scenario from the far end of the day's band: at full leverage
    // that is eight board lots of a long.
    for (const [index, bot] of bots.entries()) {
      const size = index < 6 ? 800n : 500n
      const result = await during(
        bot.order({ symbolId: TOYOTA, isBuy: true, size, slippageBps: 60n }),
        2_500,
      )
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    const terms = await stack.reader.terms(SYMBOL)
    const used = await stack.reader.budgetUsed(SYMBOL, 'long')
    // About ten thousand of budget for each thousand shares: some 55,000 of the 60,000 are used.
    expect(terms.budget).toBe(60_000_000_000n)
    expect(used).toBeGreaterThan(52_000_000_000n)
    expect(used).toBeLessThan(57_500_000_000n)
  })

  it('refuses an order that does not fit at full leverage, and says what leverage does', async () => {
    const result = await during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 500n, slippageBps: 60n }),
      2_500,
    )
    expect(result).toMatchObject({ status: 'rejected', reason: 'BUDGET_FULL' })
    if (result.status !== 'rejected') return
    expect(result.detail).toMatch(/Max leverage now \d\.\d\dx\./)
    // Full leverage is about 4.5 times. What fits now is less, and still more than twice.
    expect(result.maxLeverageX100).toBeGreaterThan(200n)
    expect(result.maxLeverageX100).toBeLessThan(430n)
    expect(result.minMarginBps).toBeGreaterThan(2_300n)
    expect((await alice.position(TOYOTA)).size).toBe(0n)
  })

  it('accepts the same order with the margin that fits', async () => {
    const refused = await during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 500n, slippageBps: 60n }),
      2_500,
    )
    if (refused.status !== 'rejected' || refused.minMarginBps === undefined)
      throw new Error('expected a refusal with a margin')
    // A little over what was named, for the tick the price may move by before the fill.
    const result = await during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: true,
        size: 500n,
        slippageBps: 60n,
        marginBps: refused.minMarginBps + 40n,
      }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    expect((await alice.position(TOYOTA)).size).toBe(500n)
    const terms = await stack.reader.terms(SYMBOL)
    expect(await stack.reader.budgetUsed(SYMBOL, 'long')).toBeLessThanOrEqual(terms.budget)
  })

  it('leaves the other side of the stock and the other stocks open at full leverage', async () => {
    const bob = new DeskClient(stack, localAccount('trader: bob'))
    await during(bob.onboard(), 4_000)
    const short = await during(
      bob.order({ symbolId: TOYOTA, isBuy: false, size: 200n, slippageBps: 60n }),
      2_500,
    )
    expect(short.status, short.status === 'rejected' ? short.detail : '').toBe('filled')
    const other = await during(
      bob.order({ symbolId: 4, isBuy: true, size: 100n, slippageBps: 60n }),
      2_500,
    )
    expect(other.status, other.status === 'rejected' ? other.detail : '').toBe('filled')
  })

  it('knows what the worst case would cost right now, and that it is inside the budgets', async () => {
    const view = await stack.kernel.budgets()
    const toyota = view.figures.bySymbol.get(TOYOTA)
    // The long side carries what the contract counted, to within the tick the stock has moved since.
    const counted = await stack.reader.budgetUsed(SYMBOL, 'long')
    const exact = toyota?.down.single ?? 0n
    expect(exact).toBeGreaterThan((counted * 97n) / 100n)
    expect(exact).toBeLessThan((counted * 103n) / 100n)
    expect(exact).toBeLessThanOrEqual(60_000_000_000n)
    expect(view.disasterBudget).toBe(600_000_000_000n)
    expect(view.figures.disaster).toBeLessThan(view.disasterBudget)
    expect(view.figures.sameDirection.down).toBeLessThan(view.disasterBudget)
    expect(view.figures.worstCase).toBeGreaterThanOrEqual(view.figures.worstSingle)
    // The worst case here is the disaster scenario of the one crowded stock: its longs to the floor of the four-times limit.
    expect(view.figures.worstCase).toBe(view.figures.disaster)
  })
})
