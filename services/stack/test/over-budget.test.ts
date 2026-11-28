import { budgetShareUnits, BUDGET_CURE_SECONDS } from '@desk/params'
import { memoryStore, type Store } from '@desk/runtime'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
const YEN = 10_000n
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * A side that stands over its budget, and how the desk brings it back.
 *
 * Each side of a symbol is counted against the scenario it will meet. Here the shorts of a
 * stock fill their side's budget in the morning, at the day's base. In the afternoon the
 * stock rises 80 yen, which is less than what makes the kernel count again by day. Five
 * minutes before the close the kernel announces tomorrow's band from that price, and from
 * then on the side is counted against tomorrow's scenario, which lies 80 yen further away
 * for a short: the side stands over.
 *
 * Its clients have 75 seconds. One adds the margin the desk names, one buys back the shares
 * the desk names, and the others do nothing. When the time is over the desk reduces those
 * others, the one that owes most first, each by its share of what the side is over, at the
 * hedge's price and without a fee.
 *
 * The scenario is played three times. The second time the risk kernel is killed and started
 * again while the clients have their time. What it wrote down outlives it: it gives nobody
 * more time than was promised and none less, and takes from nobody what was given up already.
 *
 * The third time the kernel comes back with a record of another close than the one the count
 * was made from: to the kernel, somebody else named it. Whoever holds the risk signer's key
 * can name a close, and a side must not be reduced for a count that a false close started.
 * The kernel reduces nobody and says so, until it has named a close itself again: with its
 * next announcement, a minute and a half before the close.
 */
describe.each([
  { name: 'a side that stands over its budget before the close', restart: false, foreign: false },
  {
    name: 'a side that stands over its budget, and a risk kernel that starts again in the middle',
    restart: true,
    foreign: false,
  },
  {
    name: 'a side that stands over its budget by a count the risk kernel did not start',
    restart: true,
    foreign: true,
  },
])('$name', ({ restart, foreign }) => {
  let world: World
  /** Five accounts short 1,000 shares each, one short 500, and one that takes what is left. */
  let shorts: DeskClient[]
  let close: number
  let announcedAt: number

  const side = () => world.stack.reader.side(SYMBOL, false)
  const used = () => world.stack.reader.budgetUsed(SYMBOL, 'short')
  const over = () => world.stack.kernel.glance().over.find((one) => one.symbolId === TOYOTA)
  /** The desk's reductions for the budget: they carry no fee. */
  const forBudget = async () => (await world.forced()).filter((one) => one.fee === 0n)

  /** The kernel's store. The test can change what a kernel that starts again reads of the closes it named. */
  const kept = memoryStore()
  let another = false
  const volume: Store = {
    journal: (name) => kept.journal(name),
    segments: (name) => kept.segments(name),
    slot: <T>(name: string) => {
      const slot = kept.slot<T>(name)
      if (name !== 'day') return slot
      return {
        write: (value: T) => {
          slot.write(value)
        },
        read: () => {
          const value = slot.read()
          if (!another || value === undefined) return value
          another = false
          const named = (value as { named?: Record<string, bigint> }).named ?? {}
          return { ...value, named: { ...named, [TOYOTA]: (named[TOYOTA] ?? 0n) + YEN } }
        },
      }
    },
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, stores: { kernel: volume } })
    const { market } = world.stack.simulator
    shorts = []
    for (let index = 0; index < 11; index += 1) {
      shorts.push(await world.client(`bot: short ${index + 1}`, 10_000n))
    }
    close = world.at(1, 0.6)
    announcedAt = close - 300_000
    // Day 1 stands at the base until the afternoon, rises 80 yen in two minutes, and stays there from
    // five and a half minutes before the close.
    const base = market.dayOf(TOYOTA, 0).closePx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: base },
        { at: 0.35, px: base },
        { at: 0.415, px: base + 80n * YEN },
      ],
      quiet: true,
    })
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is full in the morning, and inside its budget', async () => {
    await world.goTo(world.at(1, 0.04))
    const sell = (client: DeskClient, size: bigint, marginBps?: bigint) =>
      world.during(
        client.order({
          symbolId: TOYOTA,
          isBuy: false,
          size,
          slippageBps: 60n,
          ...(marginBps === undefined ? {} : { marginBps }),
        }),
        2_500,
      )
    // One account's share of the budget is held against the scenario from the far end of the day's band: at
    // full leverage that is six board lots.
    for (const [index, client] of shorts.slice(0, 10).entries()) {
      const result = await sell(client, index < 9 ? 600n : 100n)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    // The eleventh takes what is left: board lots at full leverage while they fit, and a last one at the
    // leverage the desk says still fits.
    const last = shorts[10]
    if (!last) throw new Error('no eleventh account')
    let refused = await sell(last, 100n)
    for (let lots = 0; lots < 5 && refused.status === 'filled'; lots += 1) {
      refused = await sell(last, 100n)
    }
    expect(refused).toMatchObject({ status: 'rejected', reason: 'BUDGET_FULL' })
    if (refused.status !== 'rejected' || refused.minMarginBps === undefined) {
      throw new Error('the desk named no leverage that fits')
    }
    const fitted = await sell(last, 100n, refused.minMarginBps + 20n)
    expect(fitted.status, fitted.status === 'rejected' ? fitted.detail : '').toBe('filled')

    const terms = await world.stack.reader.terms(SYMBOL)
    expect(await used()).toBeLessThanOrEqual(terms.budget)
    expect(await used()).toBeGreaterThan((terms.budget * 99n) / 100n)
    expect(world.stack.kernel.glance().over).toEqual([])
  })

  it('stands over when tomorrow is announced, and each position is told what it owes and until when', async () => {
    await world.goTo(announcedAt + 20_000)
    const terms = await world.stack.reader.terms(SYMBOL)
    const onchain = await side()
    expect(onchain.complete).toBe(true)
    expect(await used()).toBeGreaterThan(terms.budget)
    // About 4.7% more for each position, on a side that was full.
    expect(onchain.giveUpBps).toBeGreaterThan(300)
    expect(onchain.giveUpBps).toBeLessThan(600)

    const found = over()
    if (!found) throw new Error('the kernel does not show the side as over')
    expect(found).toMatchObject({
      side: 'short',
      giveUpBps: BigInt(onchain.giveUpBps),
      foreignClose: false,
    })
    // The reductions wait for 75 seconds from the announcement. The kernel sent it within a few seconds.
    const waits = found.reducesAtMs - announcedAt
    expect(waits).toBeGreaterThanOrEqual(BUDGET_CURE_SECONDS * 1_000)
    expect(waits).toBeLessThan(BUDGET_CURE_SECONDS * 1_000 + 10_000)
    expect(await forBudget()).toEqual([])

    // The open API says the same to each account, and on the risk page.
    const api = apiOf(world.stack)
    const third = shorts[2]
    if (!third) throw new Error('no third account')
    const mine = found.cuts.find((one) => one.account === third.address)
    const shown = (await api.account(third.address)).positions.find(
      (position) => position.symbolId === TOYOTA,
    )
    expect(shown?.budgetCut).toEqual({
      units: mine?.units,
      margin: mine?.margin,
      atMs: found.reducesAtMs,
    })
    const line = (await api.risk()).symbols.find((one) => one.symbolId === TOYOTA)
    expect(line?.places).toEqual({ long: 0, short: 11, most: 700 })
    expect(line?.over).toEqual([
      { side: 'short', giveUpBps: found.giveUpBps, reducesAtMs: found.reducesAtMs, owing: 11 },
    ])

    // Every position owes the same share of its size, and for a stock the margin that stands for it.
    expect(found.cuts).toHaveLength(11)
    for (const client of shorts) {
      const cut = found.cuts.find((one) => one.account === client.address)
      const position = await client.position(TOYOTA)
      expect(cut?.units).toBe(budgetShareUnits(-position.size, found.giveUpBps))
      expect(cut?.margin).toBeGreaterThan((position.usage * (found.giveUpBps - 1n)) / 10_000n)
      expect(cut?.margin).toBeLessThanOrEqual((position.usage * found.giveUpBps) / 10_000n + 1n)
    }
  })

  it.runIf(foreign)('reduces nobody while the close is not its own, and says so', async () => {
    const found = over()
    if (!found) throw new Error('the side is not shown as over')
    world.stack.kill('kernel')
    another = true
    await world.chain.scheduler.advanceBy(3_000)
    await world.stack.start('kernel')
    // Half a minute after the clients' time is over, nobody is reduced.
    await world.goTo(found.reducesAtMs + 30_000)
    expect(over()).toMatchObject({ foreignClose: true })
    expect(await forBudget()).toEqual([])
    const { alarms } = await apiOf(world.stack).status()
    expect(
      alarms.filter((alarm) => alarm.includes('a close the risk kernel did not name')),
    ).toEqual([
      'A side of Toyota Motor stands over its budget by a count that was made from a close the risk kernel did not name: it reduces nobody for it until it has named one.',
    ])
    // The open API promises no account a reduction that will not come.
    const third = shorts[2]
    if (!third) throw new Error('no third account')
    const shown = (await apiOf(world.stack).account(third.address)).positions[0]
    expect(shown?.budgetCut).toBeNull()

    // A minute and a half before the close the kernel announces again, and the close is its own.
    await world.goTo(close - 40_000)
    const reduced = await forBudget()
    expect(reduced.length).toBeGreaterThanOrEqual(10)
    expect(new Set(reduced.map((one) => one.account)).size).toBe(reduced.length)
    for (const one of reduced) {
      expect(one.atSecond).toBeGreaterThanOrEqual(Math.floor((close - 95_000) / 1_000))
    }
  })

  it.skipIf(foreign)(
    'leaves alone who adds that margin and who buys those shares back, and reduces the others',
    async () => {
      const found = over()
      const [adds, buys] = shorts
      if (!found || !adds || !buys) throw new Error('the side is not shown as over')
      const cutOf = (client: DeskClient) => {
        const cut = found.cuts.find((one) => one.account === client.address)
        if (cut?.margin === undefined || cut.margin === null)
          throw new Error('no cut for the account')
        return { units: cut.units, margin: cut.margin }
      }
      const added = await world.during(adds.addMargin(TOYOTA, cutOf(adds).margin), 1_500)
      expect(added.status).toBe('success')
      const bought = await world.during(
        buys.order({
          symbolId: TOYOTA,
          isBuy: true,
          size: cutOf(buys).units,
          slippageBps: 60n,
          reduceOnly: true,
        }),
        2_500,
      )
      expect(bought.status, bought.status === 'rejected' ? bought.detail : '').toBe('filled')
      if (restart) {
        // The kernel that comes back has the side, the time it promised, and what each position was
        // counted for when the side was found over.
        world.stack.kill('kernel')
        await world.chain.scheduler.advanceBy(3_000)
        await world.stack.start('kernel')
        await world.chain.scheduler.advanceBy(8_000)
        expect(over()).toMatchObject({ giveUpBps: found.giveUpBps, reducesAtMs: found.reducesAtMs })
      }
      // Nothing is taken off anybody while the time runs.
      await world.goTo(found.reducesAtMs - 2_000)
      expect(await forBudget()).toEqual([])
      const sizes = new Map<string, bigint>()
      for (const client of shorts) sizes.set(client.address, -(await client.position(TOYOTA)).size)

      // A minute after it is over, the desk has reduced the others, the one that owes most first, until the
      // side is inside: every position of 600 shares, and the smaller ones as far as the side still needs.
      await world.goTo(found.reducesAtMs + 60_000)
      const reduced = await forBudget()
      expect(reduced.filter((one) => one.account === adds.address)).toEqual([])
      expect(reduced.filter((one) => one.account === buys.address)).toEqual([])
      const others = shorts.slice(2, 9)
      for (const [index, client] of others.entries()) {
        const mine = reduced.filter((one) => one.account === client.address)
        // Once, by no more than the share, at a price near the one the count was made from.
        expect(
          mine,
          `account ${index + 2} of ${sizes.get(client.address)} shares; reduced: ${reduced.map((one) => one.size).join(', ')}`,
        ).toHaveLength(1)
        const share = budgetShareUnits(sizes.get(client.address) ?? 0n, found.giveUpBps)
        expect(mine[0]?.size).toBeGreaterThan(0n)
        expect(mine[0]?.size).toBeLessThanOrEqual(share)
        expect(mine[0]?.atSecond).toBeGreaterThanOrEqual(Math.floor(found.reducesAtMs / 1_000))
      }
      // The one that owes most first: those with 600 shares before the smaller ones.
      const order = reduced.map((one) => one.size)
      expect([...order].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))).toEqual(order)
    },
  )

  it('is inside its budget again, and the reductions are in the clients’ history as what they were', async () => {
    const terms = await world.stack.reader.terms(SYMBOL)
    expect(await used()).toBeLessThanOrEqual(terms.budget)
    expect(over()).toBeUndefined()
    const reducedOne = shorts[2]
    if (!reducedOne) throw new Error('no third account')
    const { history } = await apiOf(world.stack).account(reducedOne.address)
    expect(history.filter((entry) => entry.kind === 'budget')).toHaveLength(1)
    expect(history.filter((entry) => entry.kind === 'forced')).toEqual([])
    expect(await world.booksBalance()).toBe(true)
    // The margin of what was reduced went back to its owner, in proportion, and nothing went to the fund.
    expect((await forBudget()).every((one) => one.fee === 0n)).toBe(true)
    expect(world.lines.filter((line) => line.level === 'error')).toEqual([])
  })
})
