import { clockAt, INSTRUMENTS, NO_EXPANSION, type ClockConfig } from '@desk/params'
import { memoryLogger, memoryStore, VirtualScheduler, type Store } from '@desk/runtime'
import { WouldRevertError, type SendRequest, type TxOutcome } from '@desk/sdk'
import { describe, expect, it } from 'vitest'
import { DayKeeper } from '../src/index.ts'

const CLOCK: ClockConfig = { epochMs: 1_700_000_000_000, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const STOCKS = INSTRUMENTS.filter((instrument) => instrument.kind === 'stock')
const [TOYOTA] = STOCKS
if (!TOYOTA) throw new Error('no stock')
/** The band of every symbol on day 1 in this test: 2,500 to 3,500 yen around 3,000. */
const BAND = { day: 1, base: 30_000_000n, low: 25_000_000n, high: 35_000_000n }

interface Kept {
  readonly announcedDay: number
  readonly secondAnnouncedDay: number
  readonly lateAnnouncedDay: number
  readonly finalAnnouncedDay: number
  readonly stocks: Record<
    string,
    { readonly frozenFor: string | null; readonly expandedOn: number }
  >
}

/**
 * The repository's day keeper, with a chain, a market and a sender that a test decides. From a
 * script of the independent review: no socket is opened, and a moment of the day is where the
 * test puts the clock.
 */
function world(share: number, store: Store = memoryStore()) {
  const scheduler = new VirtualScheduler(CLOCK.epochMs + DAY_MS + Math.floor(share * DAY_MS))
  const log = memoryLogger()
  /** What the sender was handed, by label and by how many symbols it carried. */
  const sent: string[] = []
  /** Every roll that was built: its day, and the close it names for each symbol. */
  const rolled: { day: number; closes: Map<number, bigint> }[] = []
  const state = {
    /** What happens to the next transactions of a label: thrown by the node, or reverted in the block. */
    fail: new Map<string, ('throw' | 'revert')[]>(),
    /** A stock whose official close the market does not show yet. */
    noClose: new Set<number>(),
    /** The price every symbol shows, and the close of every stock. Null: the market has not been heard. */
    markPx: 31_000_000n as bigint | null,
    /** The day each symbol's band is of onchain, where it is not day 1. */
    bandDay: new Map<number, number>(),
    /** Whether anybody sells at the upper limit: nobody does in a lock. */
    asks: 1,
    upStreak: 0,
    /** The day of the chain's latest block, where it is behind the clock's. */
    chainDay: null as number | null,
  }
  const chainDay = (): number => state.chainDay ?? clockAt(scheduler.now(), CLOCK).day
  const outcome = (request: SendRequest, status: TxOutcome['status']): TxOutcome => ({
    status,
    hash: '0x',
    label: request.label,
    blockNumber: 1n,
    gasUsed: 1n,
  })
  const options = {
    reader: { currentDay: () => Promise.resolve(BigInt(chainDay())) },
    limits: {
      symbol: (symbolId: bigint) =>
        Promise.resolve({
          config: {},
          day: {
            ...BAND,
            day: state.bandDay.get(Number(symbolId)) ?? BAND.day,
            upStreak: state.upStreak,
            downStreak: 0,
          },
        }),
      // A band of another day: the keeper takes no step of the count's base in this test.
      terms: () => Promise.resolve({ bandDay: -1n, countClose: 31_000_000n }),
    },
    sender: {
      sendAndWait: (request: SendRequest) => {
        const fate = state.fail.get(request.label)?.shift()
        if (fate === 'throw') return Promise.reject(new Error('HTTP request failed.'))
        // The contract refuses the roll of a day that the time of its latest block has not reached.
        if (request.label === 'roll' && (rolled.at(-1)?.day ?? 0) > chainDay()) {
          return Promise.reject(new WouldRevertError('roll', new Error('DayNotStarted()')))
        }
        sent.push(request.label)
        // A roll that a block takes sets the day of every band it names.
        const roll = request.label === 'roll' && fate !== 'revert' ? rolled.at(-1) : undefined
        for (const symbolId of roll?.closes.keys() ?? [])
          state.bandDay.set(symbolId, roll?.day ?? 0)
        return Promise.resolve(outcome(request, fate === 'revert' ? 'reverted' : 'success'))
      },
    },
    calls: {
      rollDay: (day: bigint, rolls: readonly { symbolId: bigint; close: bigint }[]) => {
        rolled.push({
          day: Number(day),
          closes: new Map(rolls.map((roll) => [Number(roll.symbolId), roll.close])),
        })
        return { label: 'roll' }
      },
      announceNextBand: (items: readonly unknown[]) => ({ label: `announce ${items.length}` }),
      setExpandedLimit: () => ({ label: 'expand' }),
      tightenState: () => ({ label: 'freeze' }),
      markStep: () => ({ label: 'step' }),
    },
    view: {
      officialClose: (symbolId: number) => (state.noClose.has(symbolId) ? null : state.markPx),
      mark: () => ({ px: state.markPx }),
      look: () => ({
        mark: { px: state.markPx },
        books: [{ book: { asks: Array.from({ length: state.asks }), bids: [1] } }],
      }),
      exDividend: () => 0n,
    },
    scheduler,
    clock: CLOCK,
    logger: log.logger,
  }
  const counter = {
    pending: false,
    quiet: () => Promise.resolve(),
    count: () => Promise.resolve(),
    lookAtAll: () => undefined,
  }
  const keeper = (): DayKeeper => new DayKeeper(options as never, store, counter as never)
  const kept = (): Kept | undefined => store.slot<Kept>('day').read()
  const announcements = (): string[] => sent.filter((label) => label.startsWith('announce'))
  return { scheduler, log, sent, rolled, state, store, keeper, kept, announcements }
}

/**
 * What the keeper writes down as done is done: a block has taken it.
 *
 * From a finding of the independent review. The keeper wrote an announcement of tomorrow's band
 * down as made before it sent it. One request that the node failed at the first look after the
 * close left the announcement written down, and the kernel that started again sent none for the
 * rest of the day: the positions that tomorrow's band leaves short of margin are reduced at
 * night by that announcement, and by nothing else. The freeze of a stock that is locked at its
 * limit and the wider limit of an expansion day were written down the same way.
 */
describe('what the day keeper writes down as done', () => {
  it('makes the announcement after the close again when the node failed it and the kernel started again', async () => {
    // Day 1, just after the stock market's close.
    const first = world(0.62)
    expect(clockAt(first.scheduler.now(), CLOCK)).toMatchObject({ day: 1, phase: 'afterClose' })
    first.state.fail.set(`announce ${INSTRUMENTS.length}`, ['throw'])
    const keeper = first.keeper()
    keeper.start()
    // A task that fails ends the process. Here the scheduler throws what would have ended it.
    await expect(first.scheduler.advanceBy(2_000)).rejects.toThrow('HTTP request failed.')
    keeper.stop()
    expect(first.announcements()).toEqual([])
    expect(first.kept()?.finalAnnouncedDay ?? -1).toBeLessThan(1)

    // The host starts the process again, on the same store. The node answers now.
    const second = world(0.62, first.store)
    const again = second.keeper()
    again.start()
    await second.scheduler.advanceBy(10_000)
    expect(second.announcements()).toEqual([`announce ${INSTRUMENTS.length}`])
    expect(second.kept()?.finalAnnouncedDay).toBe(1)
    // And it is made once: the rest of the night sends no other.
    await second.scheduler.advanceBy(Math.floor(0.3 * DAY_MS))
    again.stop()
    expect(second.announcements()).toHaveLength(1)
  })

  it('makes an announcement again half a minute after one that reverted in its block', async () => {
    const { scheduler, state, keeper, kept, announcements, log } = world(0.62)
    state.fail.set(`announce ${INSTRUMENTS.length}`, ['revert'])
    const one = keeper()
    one.start()
    await scheduler.advanceBy(10_000)
    expect(announcements()).toHaveLength(1)
    expect(kept()?.finalAnnouncedDay ?? -1).toBeLessThan(1)
    expect(one.nextDayCheckDue(TOYOTA.id)).toBe(false)
    expect(
      log.lines.filter(
        (line) => line.event === 'an announcement of the next band did not go out for every symbol',
      ),
    ).toHaveLength(1)
    await scheduler.advanceBy(30_000)
    one.stop()
    expect(announcements()).toHaveLength(2)
    expect(kept()?.finalAnnouncedDay).toBe(1)
    expect(one.nextDayCheckDue(TOYOTA.id)).toBe(true)
  })

  it('does not hold the other symbols up for one that shows no close, and announces that one when it does', async () => {
    const { scheduler, state, keeper, kept, announcements } = world(0.62)
    state.noClose.add(TOYOTA.id)
    const one = keeper()
    one.start()
    await scheduler.advanceBy(10_000)
    // Eleven of twelve went out, and the check against tomorrow's band is due for those.
    expect(announcements()).toEqual([`announce ${INSTRUMENTS.length - 1}`])
    expect(kept()?.finalAnnouncedDay ?? -1).toBeLessThan(1)
    const other = STOCKS.find((stock) => stock.id !== TOYOTA.id)
    expect(other && one.nextDayCheckDue(other.id)).toBe(true)
    expect(one.nextDayCheckDue(TOYOTA.id)).toBe(false)
    // While the close is missing nothing is sent for it.
    await scheduler.advanceBy(60_000)
    expect(announcements()).toHaveLength(1)
    // The market shows the close: the one symbol is announced by itself, and the day's last is made.
    state.noClose.clear()
    await scheduler.advanceBy(31_000)
    one.stop()
    expect(announcements()).toEqual([`announce ${INSTRUMENTS.length - 1}`, 'announce 1'])
    expect(kept()?.finalAnnouncedDay).toBe(1)
    expect(one.nextDayCheckDue(TOYOTA.id)).toBe(true)
  })

  it('makes one announcement for the two whose time has come, in a kernel that was away for the first', async () => {
    // Ten seconds before the close: the second announcement and the last one before the close are both due.
    const { scheduler, keeper, kept, announcements } = world(0.6 - 10 / 1_800)
    expect(clockAt(scheduler.now(), CLOCK)).toMatchObject({ phase: 'afternoon', preClose: true })
    const one = keeper()
    one.start()
    await scheduler.advanceBy(3_000)
    one.stop()
    expect(
      announcements().filter((label) => label === `announce ${INSTRUMENTS.length}`),
    ).toHaveLength(1)
    expect(kept()).toMatchObject({ announcedDay: 1, secondAnnouncedDay: 1, lateAnnouncedDay: 1 })
    expect(kept()?.finalAnnouncedDay ?? -1).toBeLessThan(1)
  })

  it('freezes a stock at its limit at the next look, when the first freeze reverted', async () => {
    // Day 1, in the morning session. Every stock stands at its upper limit with nobody selling.
    const { scheduler, state, keeper, kept, sent } = world(0.1)
    state.markPx = BAND.high
    state.asks = 0
    state.fail.set('freeze', ['revert'])
    const one = keeper()
    one.start()
    // Two looks find a stock locked. The first freeze of the first stock reverts.
    await scheduler.advanceBy(7_000)
    const frozen = () =>
      Object.values(kept()?.stocks ?? {}).filter((stock) => stock.frozenFor === 'up').length
    expect(sent.filter((label) => label === 'freeze')).toHaveLength(STOCKS.length)
    expect(frozen()).toBe(STOCKS.length - 1)
    // The next look sends it again, and then it is written down.
    await scheduler.advanceBy(5_000)
    one.stop()
    expect(sent.filter((label) => label === 'freeze')).toHaveLength(STOCKS.length + 1)
    expect(frozen()).toBe(STOCKS.length)
  })

  it('sets the wider limit of an expansion day again, when the first setting reverted', async () => {
    const { scheduler, state, keeper, kept, sent, store } = world(0.1)
    // The keeper before this one closed two days at the upper limit for one stock.
    store.slot('day').write({
      announcedDay: 0,
      secondAnnouncedDay: 0,
      lateAnnouncedDay: 0,
      finalAnnouncedDay: 0,
      lookedAtMs: 0,
      stocks: {
        [String(TOYOTA.id)]: {
          day: 1,
          expansion: { ...NO_EXPANSION, expandedSide: 'up' },
          expandedOn: -1,
          watched: false,
          away: false,
          frozenFor: null,
          earlyCheckDone: false,
          earlyCheckSide: null,
          earlyCheckAtBps: 0n,
        },
      },
    })
    state.upStreak = 2
    state.fail.set('expand', ['revert'])
    const one = keeper()
    one.start()
    await scheduler.advanceBy(500)
    expect(sent.filter((label) => label === 'expand')).toHaveLength(1)
    expect(kept()?.stocks[String(TOYOTA.id)]?.expandedOn).toBe(-1)
    // The keeper's next look, a second later, sets it again.
    await scheduler.advanceBy(2_000)
    one.stop()
    expect(sent.filter((label) => label === 'expand')).toHaveLength(2)
    expect(kept()?.stocks[String(TOYOTA.id)]?.expandedOn).toBe(1)
  })
})

/**
 * The day's roll by a kernel that does not know the market.
 *
 * From a finding of the independent review. A kernel that started across a day's turn, before
 * its copy of the market had heard the simulator, rolled every band from yesterday's base and
 * said nothing: the close it gave was 3,000 yen where the exchange had closed at 3,360. A band
 * cannot be rolled into the same day twice, so the margin rule tested a band that was not the
 * exchange's for a whole day, and only the timelock could set it right.
 */
describe('the roll of a day by a kernel that has not seen the close', () => {
  /** Three seconds into day 2. The chain has the bands of day 1. */
  const atTheTurn = () => world(1 + 3 / 1_800)
  const said = (lines: readonly { level: string; event: string }[]): string[] =>
    lines.filter((line) => line.level === 'error').map((line) => line.event)

  it('rolls nothing while the market shows no price, and rolls from the exchange’s close once it does', async () => {
    const { scheduler, state, keeper, rolled, log } = atTheTurn()
    expect(clockAt(scheduler.now(), CLOCK)).toMatchObject({ day: 2, phase: 'morning' })
    // Yesterday every stock closed 12% above its base of 3,000 yen. The kernel's copy of the market has
    // heard nothing yet.
    state.markPx = null
    const one = keeper()
    one.start()
    await scheduler.advanceBy(2_500)
    expect(rolled).toEqual([])
    expect(one.rolledDay).toBe(1)
    // Said once, though the keeper looks every second.
    expect(said(log.lines)).toEqual(['the day is not rolled: the market shows no price'])

    // The simulator answers.
    state.markPx = 33_600_000n
    await scheduler.advanceBy(2_000)
    one.stop()
    expect(rolled).toHaveLength(1)
    expect(rolled[0]?.day).toBe(2)
    expect(rolled[0]?.closes.size).toBe(INSTRUMENTS.length)
    expect(rolled[0]?.closes.get(TOYOTA.id)).toBe(33_600_000n)
    expect(one.rolledDay).toBe(2)
  })

  it('leaves a stock that shows no close where it was, and rolls it half a minute later when it shows one', async () => {
    const { scheduler, state, keeper, rolled, log } = atTheTurn()
    state.markPx = 33_600_000n
    state.noClose.add(TOYOTA.id)
    const one = keeper()
    one.start()
    await scheduler.advanceBy(2_500)
    // Every other symbol is rolled. This one keeps the band of day 1, in which nothing opens.
    expect(rolled).toHaveLength(1)
    expect(rolled[0]?.closes.size).toBe(INSTRUMENTS.length - 1)
    expect(rolled[0]?.closes.has(TOYOTA.id)).toBe(false)
    expect(state.bandDay.get(TOYOTA.id) ?? 1).toBe(1)
    expect(said(log.lines)).toEqual([
      'a symbol is not rolled into the day: it shows no close to roll it from',
    ])
    // It is not rolled from yesterday's base while the close is missing, however often the keeper looks.
    await scheduler.advanceBy(60_000)
    expect(rolled).toHaveLength(1)
    expect(said(log.lines)).toHaveLength(1)

    state.noClose.clear()
    await scheduler.advanceBy(31_000)
    one.stop()
    expect(rolled).toHaveLength(2)
    expect([...(rolled[1]?.closes ?? [])]).toEqual([[TOYOTA.id, 33_600_000n]])
    expect(state.bandDay.get(TOYOTA.id)).toBe(2)
  })

  it('rolls a day that is long over from where the band was, and today from the close it sees', async () => {
    // Day 3. The kernel was away since day 1. Its market shows no close for one stock for now: day 2 is over,
    // and nothing was opened or held against its band.
    const { scheduler, state, keeper, rolled } = world(2 + 3 / 1_800)
    state.markPx = 32_000_000n
    state.noClose.add(TOYOTA.id)
    const one = keeper()
    one.start()
    await scheduler.advanceBy(500)
    // Day 2 is rolled from the base for the stock without a close, and day 3 waits for the close of day 2.
    expect(rolled.map((roll) => roll.day)).toEqual([2, 3])
    expect(rolled[0]?.closes.get(TOYOTA.id)).toBe(BAND.base)
    expect(rolled[1]?.closes.has(TOYOTA.id)).toBe(false)
    expect(rolled[1]?.closes.size).toBe(INSTRUMENTS.length - 1)
    state.noClose.clear()
    await scheduler.advanceBy(31_000)
    one.stop()
    expect(rolled.at(-1)?.day).toBe(3)
    expect([...(rolled.at(-1)?.closes ?? [])]).toEqual([[TOYOTA.id, 32_000_000n]])
  })
})

/**
 * The contract knows the day by the time of its latest block. At the turn of a day that block can
 * be a second behind the kernel's clock, and on a chain that makes a block a second it often is. A
 * rehearsal of a deployment on such a chain had the kernel send the roll at the turn: the contract
 * refused it, and each symbol alone, twelve errors in the log, and nothing opened for the half
 * minute until the roll was tried again.
 */
describe('the roll at the turn of a day', () => {
  it('waits for a block of the new day, and rolls every symbol at the first look after one', async () => {
    // Half a second into day 2 by the kernel's clock. The chain's latest block is still of day 1.
    const { scheduler, state, keeper, rolled, log } = world(1 + 0.5 / 1_800)
    state.markPx = 33_600_000n
    state.chainDay = 1
    const one = keeper()
    one.start()
    await scheduler.advanceBy(1_500)
    expect(rolled).toEqual([])
    expect(one.rolledDay).toBe(1)

    // A block of day 2.
    state.chainDay = 2
    await scheduler.advanceBy(1_500)
    one.stop()
    expect(rolled).toHaveLength(1)
    expect(rolled[0]?.day).toBe(2)
    expect(rolled[0]?.closes.size).toBe(INSTRUMENTS.length)
    expect(one.rolledDay).toBe(2)
    expect(log.lines.filter((line) => line.level === 'error')).toEqual([])
    expect(log.lines.map((line) => line.event)).not.toContain('day rolled one symbol at a time')
  })
})

/**
 * How a stock stood at the session's last look outlives a kernel that starts again.
 *
 * From a finding of the independent review. The keeper looks at the stocks against their limits only in the two
 * sessions, and over lunch and through the night a kernel that runs on holds what the session's last look found: a
 * stock near its limit takes no new position, and what was taken over in a stock locked at the close waits for the
 * next session. The keeper did not write that down, and a kernel that started again outside a session took every stock
 * for one away from its limit: it signed an opening that the kernel before it refused, and bought a takeover book back
 * in the night. Now the keeper writes it down, once more when a session ends, and a kernel that starts again holds a
 * look that a kernel which ran on would hold: one of the last two of the session that ended. A look from earlier in
 * the session, of a kernel that stopped before the session ended, may be of a price the stock has left: such a stock,
 * and one of which nothing was written down, is not known, and is held to the strictest until a look of the session.
 */
describe("how a stock stood at the session's last look, when the kernel starts again", () => {
  /** Nine tenths of the room between the base and the upper limit: level 2, where nothing new opens. */
  const NEAR = BAND.base + ((BAND.high - BAND.base) * 9n) / 10n

  it('is held over lunch as the kernel before it held it, for a stock near its limit', async () => {
    // The keeper runs until the morning ends, at 0.2667 of the day, and a little after.
    const morning = world(0.26)
    morning.state.markPx = NEAR
    const one = morning.keeper()
    one.start()
    await morning.scheduler.advanceBy(Math.ceil(0.01 * DAY_MS))
    one.stop()
    expect(clockAt(morning.scheduler.now(), CLOCK).phase).toBe('lunch')
    expect(one.watchOf(TOYOTA.id)).toMatchObject({ stressLevel: 2, side: 'up', known: true })
    // Killed, and started over lunch of the same day, on the same store.
    const lunch = world(0.3, morning.store)
    expect(clockAt(lunch.scheduler.now(), CLOCK)).toMatchObject({ day: 1, phase: 'lunch' })
    expect(lunch.keeper().watchOf(TOYOTA.id)).toMatchObject({
      stressLevel: 2,
      side: 'up',
      known: true,
    })
  })

  it('is held through the night for a stock locked at the close, so that what was taken over in it waits', async () => {
    // The keeper runs until the afternoon ends, at 0.6 of the day, and a little after.
    const afternoon = world(0.58)
    afternoon.state.markPx = BAND.high
    afternoon.state.asks = 0
    const one = afternoon.keeper()
    one.start()
    await afternoon.scheduler.advanceBy(Math.ceil(0.025 * DAY_MS))
    one.stop()
    expect(clockAt(afternoon.scheduler.now(), CLOCK).phase).not.toBe('afternoon')
    expect(one.watchOf(TOYOTA.id).stressLevel).toBe(3)
    const night = world(0.75, afternoon.store)
    expect(clockAt(night.scheduler.now(), CLOCK)).toMatchObject({ day: 1, phase: 'night' })
    expect(night.keeper().watchOf(TOYOTA.id)).toMatchObject({ stressLevel: 3, known: true })
  })

  it('is not known over lunch where the kernel before it stopped before the morning ended', async () => {
    // Killed at 0.17 of the day, with the stock at three quarters of its limit: it may walk on to its limit before lunch,
    // and nobody looks.
    const morning = world(0.17)
    morning.state.markPx = BAND.base + ((BAND.high - BAND.base) * 3n) / 4n
    const one = morning.keeper()
    one.start()
    await morning.scheduler.advanceBy(7_000)
    one.stop()
    expect(one.watchOf(TOYOTA.id)).toMatchObject({ stressLevel: 0, known: true })
    const lunch = world(0.275, morning.store)
    expect(clockAt(lunch.scheduler.now(), CLOCK)).toMatchObject({ day: 1, phase: 'lunch' })
    expect(lunch.keeper().watchOf(TOYOTA.id).known).toBe(false)
  })

  it('is written once more when the session ends, with the time of its last look', async () => {
    const inner = memoryStore()
    let writes = 0
    const store: Store = {
      ...inner,
      slot: <T>(name: string) => {
        const slot = inner.slot<T>(name)
        if (name !== 'day') return slot
        return {
          read: () => slot.read(),
          write: (value: T) => {
            writes += 1
            slot.write(value)
          },
        }
      },
    }
    // Twelve seconds before the morning ends, with the stock away from its limit and still: after the first look,
    // nothing the keeper decides by changes.
    const morning = world(0.26, store)
    const one = morning.keeper()
    one.start()
    await morning.scheduler.advanceBy(10_000)
    expect(clockAt(morning.scheduler.now(), CLOCK).phase).toBe('morning')
    const inTheSession = writes
    await morning.scheduler.advanceBy(8_000)
    one.stop()
    expect(clockAt(morning.scheduler.now(), CLOCK).phase).toBe('lunch')
    expect(writes).toBeGreaterThan(inTheSession)
    // Without that, the time written down would be of the first look, twelve seconds before the end, and not held.
    expect(world(0.3, store).keeper().watchOf(TOYOTA.id)).toMatchObject({
      stressLevel: 0,
      known: true,
    })
  })

  it('is not known from a store of an earlier day, from one with no standing in it, or from nothing', async () => {
    const morning = world(0.2)
    morning.state.markPx = NEAR
    const one = morning.keeper()
    one.start()
    await morning.scheduler.advanceBy(7_000)
    one.stop()
    // The next day's lunch: what the morning of the day before found says nothing of today.
    const nextLunch = world(1.3, morning.store)
    expect(clockAt(nextLunch.scheduler.now(), CLOCK)).toMatchObject({ day: 2, phase: 'lunch' })
    expect(nextLunch.keeper().watchOf(TOYOTA.id).known).toBe(false)
    // A store that a keeper of before wrote: the same day, and no standing of any stock in it.
    const written = structuredClone(
      morning.store.slot<{ stocks: Record<string, Record<string, unknown>> }>('day').read(),
    )
    if (!written) throw new Error('the morning wrote nothing down')
    for (const stock of Object.values(written.stocks)) {
      delete stock.watch
      delete stock.lockedLooks
      delete stock.lookedAtMs
    }
    const before = memoryStore()
    before.slot('day').write(written)
    expect(world(0.3, before).keeper().watchOf(TOYOTA.id).known).toBe(false)
    // And nothing written down at all.
    expect(world(0.3).keeper().watchOf(TOYOTA.id).known).toBe(false)
  })

  it('is written when its level changes, and not at every look of a price that moves', async () => {
    const inner = memoryStore()
    let writes = 0
    const store: Store = {
      ...inner,
      slot: <T>(name: string) => {
        const slot = inner.slot<T>(name)
        if (name !== 'day') return slot
        return {
          read: () => slot.read(),
          write: (value: T) => {
            writes += 1
            slot.write(value)
          },
        }
      },
    }
    const morning = world(0.1, store)
    const one = morning.keeper()
    one.start()
    await morning.scheduler.advanceBy(7_000)
    const first = writes
    // The price moves at every look and stays away from the limit: written once at the most in twenty seconds.
    for (let look = 1; look <= 4; look += 1) {
      morning.state.markPx = BAND.base + BigInt(look) * 100_000n
      await morning.scheduler.advanceBy(5_000)
    }
    expect(writes - first).toBeLessThanOrEqual(1)
    // At the next look the stock is near its limit. That is written at once: a kernel that starts at that instant
    // holds it, with the share of the limit it has used.
    morning.state.markPx = NEAR
    await morning.scheduler.advanceBy(5_000)
    one.stop()
    const seen = one.watchOf(TOYOTA.id)
    expect(seen.stressLevel).toBe(2)
    const again = world(0.1 + 32_000 / DAY_MS, store).keeper()
    expect(again.watchOf(TOYOTA.id)).toEqual(seen)
    expect(typeof again.watchOf(TOYOTA.id).usedBps).toBe('bigint')
  })

  it('is known again at the first look of the session', async () => {
    const lunch = world(0.3)
    const one = lunch.keeper()
    one.start()
    await lunch.scheduler.advanceBy(10_000)
    // Over lunch the keeper has nothing to look at, and the stock stays not known.
    expect(one.warm).toBe(true)
    expect(one.watchOf(TOYOTA.id).known).toBe(false)
    // The afternoon session begins at a third of the day: its first look knows the stock.
    await lunch.scheduler.advanceBy(Math.ceil((1 / 3 - 0.3) * DAY_MS) + 10_000)
    one.stop()
    expect(one.watchOf(TOYOTA.id)).toMatchObject({ stressLevel: 0, known: true })
  })
})
