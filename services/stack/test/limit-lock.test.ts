import { localAccount, startVirtualChain, type VirtualChain } from '@desk/localchain'
import { scenarioPrices, toUsdUp } from '@desk/params'
import { memoryLogger } from '@desk/runtime'
import { LOCK, settlementAbi, SYMBOL_STATE } from '@desk/sdk'
import { limitLockDrill } from '@desk/sim'
import { parseEventLogs } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  DeskClient,
  deskStatus,
  Operator,
  startStack,
  whileTimePasses,
  type Stack,
} from '../src/index.ts'
import { NO_LEAST_MARGIN } from './world.ts'

const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
/** What the operator is told of a freeze that outlasts its lock. */
const LOCK_ENDED =
  "Toyota Motor trades again away from the upper limit it is frozen locked at: its lock has ended and the freeze still stands. While it stands, a statement of the attestor's key alone that says it closed locked there sends a position's exit through the escape hatch to the far end of the band. Lift the freeze through the timelock today: pnpm reopen."

/**
 * The single-symbol scenario of the risk budget, played out on a local chain: a stock sits
 * at its upper limit with no trade for two days and opens on the third one and a half
 * limits higher.
 */
describe('a limit lock over three days', () => {
  let chain: VirtualChain
  let stack: Stack
  let alice: DeskClient
  let bob: DeskClient
  let base: bigint
  let usageAtEntry: bigint
  let marginAtEntry: bigint
  let insuranceAtStart: bigint
  const log = memoryLogger()
  const at = (day: number, share: number): number =>
    stack.clock.epochMs + Math.floor((day + share) * stack.clock.daySeconds * 1_000)

  /** Lets virtual time pass while something is under way. */
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)
  /** What the status says of a lock that has ended. */
  const lockEnded = async (): Promise<string[]> =>
    (await deskStatus(stack)).alarms.filter((alarm) => alarm.includes('its lock has ended'))

  /** Every bad debt the contract has booked so far. */
  async function badDebts(): Promise<
    { account: string; amount: bigint; paidByInsurance: bigint }[]
  > {
    const logs = await chain.public.getLogs({
      address: chain.deployment.contracts.settlement,
      fromBlock: BigInt(chain.deployment.deployedAtBlock),
    })
    return parseEventLogs({ abi: settlementAbi, logs, eventName: 'BadDebt' }).map((entry) => ({
      account: entry.args.account,
      amount: entry.args.amount,
      paidByInsurance: entry.args.paidByInsurance,
    }))
  }

  beforeAll(async () => {
    chain = await startVirtualChain(NO_LEAST_MARGIN)
    stack = await startStack(chain, chain.scheduler, { logger: log.logger })
    alice = new DeskClient(stack, localAccount('trader: alice'))
    bob = new DeskClient(stack, localAccount('trader: bob'))
    await during(Promise.all([alice.onboard(), bob.onboard()]), 4_000)
    insuranceAtStart = await stack.reader.insuranceFund()

    // Day 1 is flat at the close of day 0. Days 2 and 3 are locked at the upper limit. Day 4 opens with the gap.
    const { market } = stack.simulator
    base = market.dayOf(TOYOTA, 0).closePx
    stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [{ at: 0, px: base }],
      quiet: true,
    })
    for (const event of limitLockDrill(market, TOYOTA, 2, 'up')) stack.simulator.addEvent(event)
  }, 60_000)

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it('day 1: a short and a long are opened at full leverage', async () => {
    await chain.scheduler.advanceTo(at(1, 0.1))
    const short = await during(bob.order({ symbolId: TOYOTA, isBuy: false, size: 100n }))
    const long = await during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
    expect(short.status).toBe('filled')
    expect(long.status).toBe('filled')
    const position = await bob.position(TOYOTA)
    expect(position.size).toBe(-100n)
    usageAtEntry = position.usage
    marginAtEntry = position.margin
    // About 1,057 of budget on about 476 of margin, as the risk document says for this stock.
    expect(usageAtEntry).toBeGreaterThan(1_000_000_000n)
    expect(usageAtEntry).toBeLessThan(1_100_000_000n)
    expect(await stack.reader.budgetUsed(SYMBOL, 'short')).toBe(usageAtEntry)
  })

  it('day 2, locked at the limit: the stock is frozen, nobody is taken over, and there is no bad debt', async () => {
    await chain.scheduler.advanceTo(at(2, 0.05))
    const terms = await stack.reader.terms(SYMBOL)
    expect(terms.state).toBe(SYMBOL_STATE.frozen)
    expect(terms.lock).toBe(LOCK.up)
    expect(stack.simulator.market.priceAt(TOYOTA, chain.scheduler.now())).toBe(terms.high)
    // The lock holds: the freeze is what it should be, and the operator is told of nothing to lift.
    expect(await lockEnded()).toEqual([])

    // One limit day costs a stock position no more than its margin: the short's reaches the limit, and a little further.
    expect((await bob.position(TOYOTA)).size).toBe(-100n)
    expect(await badDebts()).toEqual([])
    expect(await stack.reader.insuranceFund()).toBe(insuranceAtStart)

    // Nothing trades in a frozen stock, not even to close.
    const close = await during(
      bob.order({
        symbolId: TOYOTA,
        isBuy: true,
        size: 100n,
        reduceOnly: true,
        worstPrice: terms.high,
      }),
    )
    expect(close).toMatchObject({ status: 'rejected' })
    await chain.scheduler.advanceTo(at(2, 0.9))
    expect((await bob.position(TOYOTA)).size).toBe(-100n)
    expect(await badDebts()).toEqual([])
  }, 60_000)

  it('day 3, locked again: the short is taken over, loses its margin and no more, and the rest is bad debt at once', async () => {
    const freeBefore = await bob.free()
    await chain.scheduler.advanceTo(at(3, 0.05))
    const terms = await stack.reader.terms(SYMBOL)
    const limit = terms.high
    expect(limit).toBe(scenarioPrices(base, 'narrow', 'tick').sameDirection.up)

    expect((await bob.position(TOYOTA)).size).toBe(0n)
    expect(await stack.reader.locked(bob.address)).toBe(0n)
    // The margin is gone, and the interest of the night the short was carried through. Nothing else of Bob's is.
    const [night] = stack.engine.financing.charges.filter(
      (charge) => charge.day === 3 && charge.account === bob.address,
    )
    expect(night?.amount).toBeGreaterThan(0n)
    expect(await bob.free()).toBe(freeBefore - (night?.amount ?? 0n))

    const book = await stack.reader.takeoverBook(SYMBOL, false)
    expect(book).toMatchObject({ size: 100n, mark: limit })
    // The desk carries the position now, and the contract counts it against the scenario it would meet from
    // here, with nothing behind it: more than the position counted on the day it was opened.
    expect(book.usage).toBeGreaterThan(usageAtEntry)
    expect(await stack.reader.budgetUsed(SYMBOL, 'short')).toBe(book.usage)
    const [first] = await badDebts()
    expect(first?.account).toBe(bob.address)
    expect(first?.amount).toBeGreaterThan(300_000_000n)
    expect(first?.paidByInsurance).toBe(first?.amount)
    expect(await stack.reader.insuranceFund()).toBe(insuranceAtStart - (first?.amount ?? 0n))

    // The hedge that covered Bob is now the desk's own, in the takeover book.
    expect(stack.engine.books.of(TOYOTA).own.takeover).toBe(-100n)
    expect(stack.engine.books.balances(TOYOTA, 100n, 0n)).toBe(true)
    // Alice, on the other side, is untouched.
    expect((await alice.position(TOYOTA)).size).toBe(100n)
    expect(await lockEnded()).toEqual([])
  }, 60_000)

  it('day 4: the limit is four times as wide, the stock opens with the gap, and the takeover book is closed', async () => {
    await chain.scheduler.advanceTo(at(4, 0.05))
    const terms = await stack.reader.terms(SYMBOL)
    const scenario = scenarioPrices(base, 'narrow', 'tick')
    expect(terms.high).toBeGreaterThan(scenario.single.up)
    expect(stack.simulator.market.dayOf(TOYOTA, 4).openPx).toBe(scenario.single.up)

    expect((await stack.reader.takeoverBook(SYMBOL, false)).size).toBe(0n)
    expect(await stack.reader.budgetUsed(SYMBOL, 'short')).toBe(0n)
    expect(stack.engine.books.of(TOYOTA).own.takeover).toBe(0n)
    // The stock trades again inside its band and the freeze with its lock still stands: the operator is
    // told to lift it the same day, since while it stands the attestor's key alone sets an exit's price.
    expect(terms.state).toBe(SYMBOL_STATE.frozen)
    expect(await lockEnded()).toEqual([LOCK_ENDED])
    expect(
      stack.simulator.venue.positionOf('LP-S1', TOYOTA) +
        stack.simulator.venue.positionOf('LP-S2', TOYOTA),
    ).toBe(100n)

    const debts = await badDebts()
    expect(debts).toHaveLength(2)
    const total = debts.reduce((sum, debt) => sum + debt.amount, 0n)
    // The whole scenario cost what the position counted when it was opened, give or take the spread it was
    // hedged at. The count holds half a per cent of the shares' worth for the cost of closing, about 1.7% of
    // itself, and the desk bought back for less than that.
    expect(total).toBeGreaterThan((usageAtEntry * 96n) / 100n)
    expect(total).toBeLessThan((usageAtEntry * 101n) / 100n)
    // And far less than the budget of the symbol's side.
    expect(total).toBeLessThan((await stack.reader.terms(SYMBOL)).budget)
    // The insurance fund paid all of it.
    expect(await stack.reader.insuranceFund()).toBe(insuranceAtStart - total)
    expect(toUsdUp(100n * (scenario.single.up - base), terms.fxHigh)).toBeLessThan(
      marginAtEntry + total,
    )
  }, 60_000)

  it("leaves the desk's capital where it was: the loss was the insurance fund's to pay", async () => {
    const capital = await stack.recon.capital()
    const drift = capital.total - 2_000_000_000_000n
    expect(drift > -30_000_000n && drift < 30_000_000n).toBe(true)
  })

  it('stays frozen until a person reopens it through the timelock', async () => {
    expect((await stack.reader.terms(SYMBOL)).state).toBe(SYMBOL_STATE.frozen)
    const operator = new Operator(stack)
    const reopened = await during(operator.reopen(TOYOTA), 130_000)
    expect(reopened.scheduled.status).toBe('success')
    expect(reopened.executed.status).toBe('success')
    expect(reopened.delaySeconds).toBe(120n)
    const terms = await stack.reader.terms(SYMBOL)
    expect(terms.state).toBe(SYMBOL_STATE.open)
    expect(terms.lock).toBe(LOCK.none)
    expect(await lockEnded()).toEqual([])

    // Alice takes her profit: the desk pays it out of capital, and its own hedge made the same.
    const before = await alice.free()
    const closed = await during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 100n,
        reduceOnly: true,
        slippageBps: 100n,
      }),
    )
    expect(closed.status).toBe('filled')
    expect((await alice.free()) - before).toBeGreaterThan(1_500_000_000n)
    expect(stack.engine.books.balances(TOYOTA, 0n, 0n)).toBe(true)
  }, 60_000)
})
