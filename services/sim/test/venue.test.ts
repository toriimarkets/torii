import { isOnTick, JAPAN_225, tickSize, USD_JPY, yen, type ClockConfig } from '@desk/params'
import { VirtualScheduler } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import {
  BORROW,
  financingOf,
  instrumentOf,
  limitLockDrill,
  lpOf,
  LPS,
  lpsFor,
  Simulator,
  type ExecutionReport,
  type HedgeOrder,
} from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const TOYOTA = 3
const at = (day: number, share: number): number => EPOCH + day * DAY_MS + Math.floor(share * DAY_MS)

function world(startMs = EPOCH + 60_000, seed = 'desk') {
  const scheduler = new VirtualScheduler(startMs)
  const sim = new Simulator({ seed, clock }, scheduler)
  let orders = 0
  /** Sends an order and lets time pass until its report is back. */
  const execute = async (
    order: Omit<HedgeOrder, 'orderId'> & { orderId?: string },
  ): Promise<ExecutionReport> => {
    const report = sim.venue.execute({ orderId: `order-${(orders += 1)}`, ...order })
    await scheduler.advanceBy(1_100)
    return report
  }
  return { scheduler, sim, execute }
}

const toyota = instrumentOf(TOYOTA)
if (toyota.kind !== 'stock') throw new Error('not a stock')

describe('the simulated exchange', () => {
  it('shows a book of five levels a tick apart, in board lots, while it trades', () => {
    const { sim } = world()
    const book = sim.exchange.bookOf(toyota, at(0, 0.1))
    if (!book) throw new Error('no book')
    const tick = tickSize(book.lastPx, toyota.tickTable)
    expect(book.bids).toHaveLength(5)
    expect(book.asks).toHaveLength(5)
    expect((book.asks[0]?.px ?? 0n) - (book.bids[0]?.px ?? 0n)).toBe(tick)
    expect([book.bids[0]?.px, book.asks[0]?.px]).toContain(book.lastPx)
    for (const [index, level] of book.asks.entries()) {
      expect(level.px).toBe((book.asks[0]?.px ?? 0n) + BigInt(index) * tick)
      expect(isOnTick(level.px, toyota.tickTable)).toBe(true)
      expect(level.size % 100n).toBe(0n)
      expect(level.size).toBeGreaterThanOrEqual(2_000n)
    }
  })

  it('is closed over lunch, after the close and at night', () => {
    const { sim } = world()
    expect(sim.exchange.bookOf(toyota, at(0, 0.2))).not.toBeNull()
    expect(sim.exchange.bookOf(toyota, at(0, 0.3))).toBeNull()
    expect(sim.exchange.bookOf(toyota, at(0, 0.5))).not.toBeNull()
    expect(sim.exchange.bookOf(toyota, at(0, 0.61))).toBeNull()
    expect(sim.exchange.bookOf(toyota, at(0, 0.8))).toBeNull()
    expect(sim.exchange.bookOf(toyota, at(0, 0.95))).toBeNull()
  })

  it('shows no book for a stock it has halted, and takes no order in it, at either provider', async () => {
    const { sim, execute, scheduler } = world(at(0, 0.05))
    sim.addEvent({ kind: 'halt', symbolId: TOYOTA, fromMs: at(0, 0.1), toMs: at(0, 0.15) })
    await scheduler.advanceTo(at(0, 0.12))
    expect(sim.exchange.bookOf(toyota, scheduler.now())).toBeNull()
    expect(sim.venue.bookOf('LP-S1', TOYOTA)).toBeNull()
    expect(sim.venue.bookOf('LP-S2', TOYOTA)).toBeNull()
    // Another stock trades on.
    expect(sim.venue.bookOf('LP-S1', 4)).not.toBeNull()
    for (const lpId of ['LP-S1', 'LP-S2']) {
      const report = await execute({
        lpId,
        symbolId: TOYOTA,
        side: 'buy',
        size: 100n,
        limitPx: yen(9_999),
      })
      expect(report).toMatchObject({ status: 'rejected', reason: 'CLOSED' })
    }
    await scheduler.advanceTo(at(0, 0.15))
    expect(sim.exchange.bookOf(toyota, scheduler.now())).not.toBeNull()
    expect(sim.venue.bookOf('LP-S2', TOYOTA)).not.toBeNull()
  })

  it('has buyers and no seller at the upper limit', () => {
    const { sim } = world()
    for (const event of limitLockDrill(sim.market, TOYOTA, 1, 'up')) sim.addEvent(event)
    const book = sim.exchange.bookOf(toyota, at(1, 0.1))
    expect(book?.asks).toEqual([])
    expect(book?.bids).toHaveLength(1)
    expect(book?.bids[0]?.px).toBe(sim.market.dayOf(TOYOTA, 1).band.highPx)
  })
})

describe('the quotes of the liquidity providers', () => {
  it('come from twelve providers for the currency pair and the index, and two for stocks', () => {
    expect(lpsFor(USD_JPY).map((lp) => lp.id)).toEqual(LPS.slice(0, 12).map((lp) => lp.id))
    expect(lpsFor(JAPAN_225)).toHaveLength(12)
    expect(lpsFor(toyota).map((lp) => lp.id)).toEqual(['LP-S1', 'LP-S2'])
    expect(() => lpOf('LP-99')).toThrow(RangeError)
    for (const lp of LPS) {
      expect(lp.id).toMatch(/^LP-(?:\d{2}|S\d)$/)
      expect(lp.latencyMs).toBeGreaterThanOrEqual(5)
      expect(lp.latencyMs).toBeLessThanOrEqual(150)
    }
  })

  it('are two-way, on the grid, around the market, and wider for more size', () => {
    const { sim } = world()
    const now = at(0, 0.1)
    for (const instrument of [USD_JPY, JAPAN_225]) {
      const fair = sim.market.priceAt(instrument.id, now)
      const grid = instrument.kind === 'fx' ? 10n : yen(5)
      for (const lp of lpsFor(instrument)) {
        const book = sim.quotes.bookOf(lp, instrument, now)
        if (!book) throw new Error('no quote')
        expect(book.bids).toHaveLength(3)
        for (let level = 0; level < 3; level += 1) {
          const bid = book.bids[level]?.px ?? 0n
          const ask = book.asks[level]?.px ?? 0n
          expect(ask).toBeGreaterThan(bid)
          expect(bid % grid).toBe(0n)
          expect(ask % grid).toBe(0n)
          if (level > 0) {
            expect(bid).toBeLessThanOrEqual(book.bids[level - 1]?.px ?? 0n)
            expect(ask).toBeGreaterThanOrEqual(book.asks[level - 1]?.px ?? 0n)
          }
        }
        // Within a few spreads of the market.
        const mid = ((book.bids[0]?.px ?? 0n) + (book.asks[0]?.px ?? 0n)) / 2n
        const off = Number(mid - fair) / Number(fair)
        expect(Math.abs(off)).toBeLessThan(0.0015)
      }
    }
  })

  it('stop for the index and the currency pair during their daily pause', () => {
    const { sim } = world()
    const lp = lpOf('LP-01')
    // The pause is 30 s long and starts 120 s into the last phase, which starts at 1,620 s.
    expect(sim.quotes.bookOf(lp, USD_JPY, EPOCH + 1_739_000)).not.toBeNull()
    expect(sim.quotes.bookOf(lp, USD_JPY, EPOCH + 1_740_000)).toBeNull()
    expect(sim.quotes.bookOf(lp, JAPAN_225, EPOCH + 1_769_000)).toBeNull()
    expect(sim.quotes.bookOf(lp, USD_JPY, EPOCH + 1_770_000)).not.toBeNull()
    expect(sim.quotes.bookOf(lp, toyota, at(0, 0.1))).toBeNull()
  })

  it('for stocks: the exchange book at one provider in exchange hours, a wider price at the other all day', () => {
    const { sim } = world()
    const dma = lpOf('LP-S1')
    const synthetic = lpOf('LP-S2')
    const spreadBps = (share: number): number => {
      const book = sim.quotes.bookOf(synthetic, toyota, at(0, share))
      if (!book) return Number.NaN
      const bid = Number(book.bids[0]?.px)
      const ask = Number(book.asks[0]?.px)
      return ((ask - bid) / ((ask + bid) / 2)) * 10_000
    }
    expect(sim.quotes.bookOf(dma, toyota, at(0, 0.1))?.asks).toEqual(
      sim.exchange.bookOf(toyota, at(0, 0.1))?.asks,
    )
    expect(sim.quotes.bookOf(dma, toyota, at(0, 0.3))).toBeNull()
    expect(sim.quotes.bookOf(dma, toyota, at(0, 0.8))).toBeNull()

    expect(spreadBps(0.1)).toBeGreaterThan(20)
    expect(spreadBps(0.1)).toBeLessThan(30)
    expect(spreadBps(0.3)).toBeGreaterThan(45)
    expect(spreadBps(0.8)).toBeGreaterThan(75)
    // Three levels, each further from the price than the last, that hold together what one level held before: 3,000
    // shares by day, 1,000 over lunch and 500 at night.
    for (const [share, sizes] of [
      [0.1, [200n, 800n, 2_000n]],
      [0.3, [100n, 300n, 600n]],
      [0.8, [100n, 100n, 300n]],
    ] as const) {
      const book = sim.quotes.bookOf(synthetic, toyota, at(0, share))
      const asks = book?.asks ?? []
      const bids = book?.bids ?? []
      expect(asks.map((level) => level.size)).toEqual(sizes)
      expect(bids.map((level) => level.size)).toEqual(sizes)
      for (let level = 1; level < 3; level += 1) {
        expect((asks[level]?.px ?? 0n) > (asks[level - 1]?.px ?? 0n)).toBe(true)
        expect((bids[level]?.px ?? 0n) < (bids[level - 1]?.px ?? 0n)).toBe(true)
      }
      // The third is two and a half times as far from the price as the first, less what rounding each level away from
      // the price to a whole tick adds to the first.
      const wide = Number((asks[2]?.px ?? 0n) - (bids[2]?.px ?? 0n))
      const first = Number((asks[0]?.px ?? 0n) - (bids[0]?.px ?? 0n))
      expect(wide / first).toBeGreaterThanOrEqual(2)
      expect(wide / first).toBeLessThan(3)
    }
    // Stocks are paused after the close.
    expect(sim.quotes.bookOf(synthetic, toyota, at(0, 0.61))).toBeNull()
    expect(sim.quotes.bookOf(synthetic, USD_JPY, at(0, 0.1))).toBeNull()
  })

  it('follow the drills: one provider far off the market, one unreachable', () => {
    const { sim } = world()
    const now = at(0, 0.1)
    const lp = lpOf('LP-03')
    const before = sim.quotes.bookOf(lp, USD_JPY, now)
    sim.addEvent({
      kind: 'lpOutlier',
      lpId: 'LP-03',
      fromMs: now,
      toMs: now + 20_000,
      offsetBps: 150,
    })
    const during = sim.quotes.bookOf(lp, USD_JPY, now)
    const ratio = Number(during?.bids[0]?.px) / Number(before?.bids[0]?.px)
    expect(ratio).toBeGreaterThan(1.0149)
    expect(ratio).toBeLessThan(1.0151)
    expect(sim.quotes.bookOf(lp, USD_JPY, now + 20_000)?.bids[0]?.px).toBeLessThan(
      during?.bids[0]?.px ?? 0n,
    )
    expect(sim.quotes.bookOf(lpOf('LP-04'), USD_JPY, now)).toEqual(
      world().sim.quotes.bookOf(lpOf('LP-04'), USD_JPY, now),
    )

    sim.addEvent({ kind: 'lpDisconnect', lpId: 'LP-S1', fromMs: now, toMs: now + 180_000 })
    expect(sim.quotes.bookOf(lpOf('LP-S1'), toyota, now + 1_000)).toBeNull()
    expect(sim.quotes.bookOf(lpOf('LP-S2'), toyota, now + 1_000)).not.toBeNull()
    expect(sim.quotes.bookOf(lpOf('LP-S1'), toyota, now + 180_000)).not.toBeNull()
    expect(sim.events).toHaveLength(2)
  })
})

describe('an order to a liquidity provider', () => {
  it("fills at the quote after the provider's round trip, and the report can be looked up", async () => {
    const { sim, scheduler } = world()
    const sentAt = scheduler.now()
    const ask = sim.venue.bookOf('LP-04', USD_JPY.id)?.asks[0]?.px ?? 0n
    const pending = sim.venue.execute({
      lpId: 'LP-04',
      symbolId: USD_JPY.id,
      side: 'buy',
      size: 10_000n,
      limitPx: ask + yen('0.05'),
      orderId: 'a',
    })
    await scheduler.advanceBy(7)
    expect(sim.venue.positionOf('LP-04', USD_JPY.id)).toBe(0n)
    await scheduler.advanceBy(1)
    const report = await pending
    expect(report).toMatchObject({
      status: 'filled',
      filledSize: 10_000n,
      lpId: 'LP-04',
      orderId: 'a',
    })
    expect(report.timeMs).toBe(sentAt + 8)
    expect(report.notionalPx).toBe(report.fills[0]?.px ? report.fills[0].px * 10_000n : -1n)
    expect(Number(report.fills[0]?.px) / Number(ask)).toBeCloseTo(1, 4)
    expect(sim.venue.reportOf(report.reportId)).toBe(report)
    expect(sim.venue.positionOf('LP-04', USD_JPY.id)).toBe(10_000n)
  })

  it('is rejected when the price is past its limit, and for a size that is no board lot', async () => {
    const { sim, execute } = world()
    const ask = sim.venue.bookOf('LP-01', USD_JPY.id)?.asks[0]?.px ?? 0n
    expect(
      await execute({
        lpId: 'LP-01',
        symbolId: USD_JPY.id,
        side: 'buy',
        size: 1_000n,
        limitPx: ask - yen(1),
      }),
    ).toMatchObject({
      status: 'rejected',
      reason: 'PRICE',
      filledSize: 0n,
    })
    const stockAsk = sim.venue.bookOf('LP-S1', TOYOTA)?.asks[0]?.px ?? 0n
    expect(
      await execute({
        lpId: 'LP-S1',
        symbolId: TOYOTA,
        side: 'buy',
        size: 150n,
        limitPx: stockAsk,
      }),
    ).toMatchObject({
      status: 'rejected',
      reason: 'LOT_SIZE',
    })
    expect(
      await execute({ lpId: 'LP-S2', symbolId: TOYOTA, side: 'buy', size: 0n, limitPx: stockAsk }),
    ).toMatchObject({
      status: 'rejected',
      reason: 'LOT_SIZE',
    })
  })

  it('takes an order id once', async () => {
    const { sim, execute } = world()
    const ask = sim.venue.bookOf('LP-01', USD_JPY.id)?.asks[2]?.px ?? 0n
    const order = {
      lpId: 'LP-01',
      symbolId: USD_JPY.id,
      side: 'buy',
      size: 1_000n,
      limitPx: ask,
      orderId: 'same',
    } as const
    expect((await execute(order)).status).toBe('filled')
    expect(await execute(order)).toMatchObject({ status: 'rejected', reason: 'DUPLICATE' })
    expect(sim.venue.positionOf('LP-01', USD_JPY.id)).toBe(1_000n)
  })

  it('sweeps the exchange book level by level, pays commission, and leaves less for the next order', async () => {
    const { sim, scheduler } = world(at(0, 0.1))
    const book = sim.venue.bookOf('LP-S1', TOYOTA)
    if (!book) throw new Error('no book')
    const [first, second] = book.asks
    if (!first || !second) throw new Error('no levels')
    const size = first.size + 300n

    const pending = sim.venue.execute({
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'buy',
      size,
      limitPx: second.px,
      orderId: 'sweep',
    })
    // Stay inside one price step, so that the book the order meets is the one that was read.
    await scheduler.advanceBy(45)
    const report = await pending
    // 45 ms later the market is still in the price step the book was read in.
    expect(sim.market.priceAt(TOYOTA, scheduler.now())).toBe(sim.market.priceAt(TOYOTA, at(0, 0.1)))
    expect(report.status).toBe('filled')
    expect(report.fills).toEqual([
      { px: first.px, size: first.size },
      { px: second.px, size: 300n },
    ])
    expect(report.notionalPx).toBe(first.px * first.size + second.px * 300n)
    // Three basis points, rounded up.
    expect(report.commissionPx).toBe((report.notionalPx * 3n + 9_999n) / 10_000n)

    const after = sim.venue.bookOf('LP-S1', TOYOTA)
    expect(after?.asks[0]).toEqual({ px: first.px, size: 0n })
    expect(after?.asks[1]).toEqual({ px: second.px, size: second.size - 300n })
  })

  it('cannot buy a stock that is locked at its upper limit, and can sell it there', async () => {
    const { sim, scheduler, execute } = world()
    for (const event of limitLockDrill(sim.market, TOYOTA, 1, 'up')) sim.addEvent(event)
    await scheduler.advanceTo(at(1, 0.1))
    const limit = sim.market.dayOf(TOYOTA, 1).band.highPx
    for (const lpId of ['LP-S1', 'LP-S2']) {
      expect(
        await execute({ lpId, symbolId: TOYOTA, side: 'buy', size: 100n, limitPx: limit }),
      ).toMatchObject({
        status: 'rejected',
        reason: 'NO_LIQUIDITY',
      })
    }
    const sold = await execute({
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'sell',
      size: 100n,
      limitPx: limit,
    })
    expect(sold).toMatchObject({ status: 'filled', fills: [{ px: limit, size: 100n }] })
  })

  it('finds one stock provider closed at night and the other open', async () => {
    const { sim, scheduler, execute } = world()
    await scheduler.advanceTo(at(0, 0.8))
    const px = sim.market.priceAt(TOYOTA, scheduler.now())
    expect(
      await execute({ lpId: 'LP-S1', symbolId: TOYOTA, side: 'buy', size: 100n, limitPx: px * 2n }),
    ).toMatchObject({
      status: 'rejected',
      reason: 'CLOSED',
    })
    const report = await execute({
      lpId: 'LP-S2',
      symbolId: TOYOTA,
      side: 'buy',
      size: 37n,
      limitPx: px * 2n,
    })
    expect(['filled', 'rejected']).toContain(report.status)
    if (report.status === 'rejected') expect(report.reason).toBe('LAST_LOOK')
  })

  it('is rejected on last look about as often as the provider says, and never by a firm one', async () => {
    const { sim, execute } = world()
    const count = async (lpId: string): Promise<number> => {
      let rejected = 0
      for (let index = 0; index < 300; index += 1) {
        const ask = sim.venue.bookOf(lpId, USD_JPY.id)?.asks[2]?.px ?? 0n
        const report = await execute({
          lpId,
          symbolId: USD_JPY.id,
          side: index % 2 ? 'sell' : 'buy',
          size: 100n,
          limitPx: index % 2 ? 1n : ask + yen(1),
        })
        if (report.status === 'rejected') {
          expect(report.reason).toBe('LAST_LOOK')
          rejected += 1
        }
      }
      return rejected
    }
    // LP-07 rejects 12%.
    const loose = await count('LP-07')
    expect(loose).toBeGreaterThan(18)
    expect(loose).toBeLessThan(60)
    expect(await count('LP-01')).toBe(0)
  }, 60_000)

  it('is rejected half the time in the hedge-reject drill, by firm providers too', async () => {
    const { sim, scheduler, execute } = world()
    sim.addEvent({
      kind: 'hedgeReject',
      fromMs: scheduler.now(),
      toMs: scheduler.now() + 400_000,
      rejectRate: 0.5,
    })
    let rejected = 0
    for (let index = 0; index < 200; index += 1) {
      const ask = sim.venue.bookOf('LP-01', USD_JPY.id)?.asks[2]?.px ?? 0n
      const report = await execute({
        lpId: 'LP-01',
        symbolId: USD_JPY.id,
        side: 'buy',
        size: 100n,
        limitPx: ask + yen(1),
      })
      if (report.status === 'rejected') rejected += 1
    }
    expect(rejected).toBeGreaterThan(70)
    expect(rejected).toBeLessThan(130)
  }, 60_000)

  it('does not trade with a provider that quotes away from the market, nor reach one that is down', async () => {
    const { sim, scheduler, execute } = world()
    const now = scheduler.now()
    sim.addEvent({
      kind: 'lpOutlier',
      lpId: 'LP-02',
      fromMs: now,
      toMs: now + 20_000,
      offsetBps: -150,
    })
    const ask = sim.venue.bookOf('LP-02', USD_JPY.id)?.asks[0]?.px ?? 0n
    expect(
      await execute({ lpId: 'LP-02', symbolId: USD_JPY.id, side: 'buy', size: 100n, limitPx: ask }),
    ).toMatchObject({
      status: 'rejected',
      reason: 'LAST_LOOK',
    })

    sim.addEvent({
      kind: 'lpDisconnect',
      lpId: 'LP-05',
      fromMs: scheduler.now(),
      toMs: scheduler.now() + 180_000,
    })
    const sent = scheduler.now()
    const report = await execute({
      lpId: 'LP-05',
      symbolId: USD_JPY.id,
      side: 'buy',
      size: 100n,
      limitPx: ask * 2n,
    })
    expect(report).toMatchObject({ status: 'rejected', reason: 'DISCONNECTED' })
    expect(report.timeMs).toBe(sent + 1_000)
  })

  it('honours a firm quote at the price the desk saw', async () => {
    const { sim, scheduler } = world()
    const quotedAt = scheduler.now()
    const seen = sim.venue.bookOf('LP-06', USD_JPY.id)?.asks[0]
    if (!seen) throw new Error('no quote')
    const pending = sim.venue.execute({
      lpId: 'LP-06',
      symbolId: USD_JPY.id,
      side: 'buy',
      size: seen.size,
      limitPx: seen.px,
      orderId: 'firm',
      quotedAtMs: quotedAt,
    })
    await scheduler.advanceBy(90)
    expect(await pending).toMatchObject({
      status: 'filled',
      fills: [{ px: seen.px, size: seen.size }],
    })
  })
})

describe("the desk's account with a provider", () => {
  it('closes the oldest lots first', async () => {
    const { sim, scheduler, execute } = world()
    const buy = async (): Promise<bigint> => {
      const ask = sim.venue.bookOf('LP-01', JAPAN_225.id)?.asks[0]?.px ?? 0n
      const report = await execute({
        lpId: 'LP-01',
        symbolId: JAPAN_225.id,
        side: 'buy',
        size: 10n,
        limitPx: ask + yen(100),
      })
      return report.fills[0]?.px ?? 0n
    }
    const first = await buy()
    await scheduler.advanceBy(120_000)
    const second = await buy()
    const bid = sim.venue.bookOf('LP-01', JAPAN_225.id)?.bids[0]?.px ?? 0n
    const sold = await execute({
      lpId: 'LP-01',
      symbolId: JAPAN_225.id,
      side: 'sell',
      size: 15n,
      limitPx: bid - yen(100),
    })
    const exit = sold.fills[0]?.px ?? 0n
    expect(sim.venue.positionOf('LP-01', JAPAN_225.id)).toBe(5n)

    await scheduler.advanceTo(at(1, 0.01))
    const statement = sim.venue.statementOf('LP-01', 0)
    expect(statement.realisedPx).toBe((exit - first) * 10n + (exit - second) * 5n)
    expect(statement.trades.map((trade) => [trade.side, trade.size])).toEqual([
      ['buy', 10n],
      ['buy', 10n],
      ['sell', 15n],
    ])
    const mark = sim.market.dayOf(JAPAN_225.id, 0).nextOpenPx
    expect(statement.positions).toEqual([
      { symbolId: JAPAN_225.id, size: 5n, costPx: second * 5n, markPx: mark },
    ])
    // A long pays the benchmark rate plus the markup for one day of 365: 1.25% a year.
    expect(statement.financingPx).toBe((5n * mark * 125n + 3_649_999n) / 3_650_000n)
    expect(statement.balancePx).toBe(statement.realisedPx - statement.financingPx)
    expect(statement.marginPx).toBe((5n * mark * 400n + 9_999n) / 10_000n)
    expect(() => sim.venue.statementOf('LP-01', 1)).toThrow('no statement')
  })

  it('charges a short stock position the borrow fee, and pays a short in the currency pair', () => {
    const dma = lpOf('LP-S1')
    const synthetic = lpOf('LP-S2')
    const bank = lpOf('LP-01')
    const notional = 1_000n * yen(3_418)
    // 0.75% less 0.50% less the borrow fee of 0.40%: the short pays 0.15% a year.
    expect(financingOf(dma, toyota, -1_000n, yen(3_418))).toBe(
      (notional * 15n + 3_649_999n) / 3_650_000n,
    )
    expect(financingOf(synthetic, toyota, -1_000n, yen(3_418))).toBe(
      (notional * 125n + 3_649_999n) / 3_650_000n,
    )
    // No borrow fee on the currency pair: the short receives 0.25% a year.
    expect(financingOf(bank, USD_JPY, -1_000n, yen(160))).toBe(
      -((1_000n * yen(160) * 25n) / 3_650_000n),
    )
    expect(financingOf(dma, toyota, 1_000n, yen(3_418))).toBe(
      (notional * 125n + 3_649_999n) / 3_650_000n,
    )
    expect(financingOf(dma, toyota, 0n, yen(3_418))).toBe(0n)
  })

  it('lends no more shares than the provider has', async () => {
    const { sim, execute } = world(at(0, 0.1))
    const lendable = BORROW['LP-S2']?.shares ?? 0n
    let sold = 0n
    let last: ExecutionReport | undefined
    for (let attempt = 0; attempt < 40 && sold < lendable; attempt += 1) {
      const bid = sim.venue.bookOf('LP-S2', TOYOTA)?.bids[0]?.px ?? 1n
      last = await execute({
        lpId: 'LP-S2',
        symbolId: TOYOTA,
        side: 'sell',
        size: 2_000n,
        limitPx: bid - yen(100),
      })
      sold += last.filledSize
    }
    expect(sold).toBe(lendable)
    expect(last).toMatchObject({ status: 'partial', filledSize: 1_000n, reason: 'NO_BORROW' })
    const bid = sim.venue.bookOf('LP-S2', TOYOTA)?.bids[0]?.px ?? 1n
    expect(
      await execute({
        lpId: 'LP-S2',
        symbolId: TOYOTA,
        side: 'sell',
        size: 1n,
        limitPx: bid - yen(100),
      }),
    ).toMatchObject({
      status: 'rejected',
      reason: 'NO_BORROW',
    })
    expect(sim.venue.positionOf('LP-S2', TOYOTA)).toBe(-lendable)
  }, 60_000)

  it('restricts a short hedge at the exchange once a stock is down 10%, until the next close', async () => {
    const { sim, scheduler, execute } = world()
    const base = sim.market.dayOf(TOYOTA, 1).basePx
    const down11 = (base * 89n) / 100n
    sim.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0.2, px: down11 },
        { at: 0.5, px: down11 },
      ],
      quiet: false,
    })
    await scheduler.advanceTo(at(1, 0.05))
    expect(sim.venue.shortSaleRestricted(TOYOTA)).toBe(false)
    const early = await execute({
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'buy',
      size: 200n,
      limitPx: base * 2n,
    })
    expect(early.status).toBe('filled')

    await scheduler.advanceTo(at(1, 0.25))
    expect(sim.venue.shortSaleRestricted(TOYOTA)).toBe(true)
    expect(sim.venue.shortSaleRestricted(4)).toBe(false)
    expect(sim.venue.shortSaleRestricted(USD_JPY.id)).toBe(false)
    // Selling what the desk holds is no short sale. Selling more is, and only the first part fills.
    const sell = await execute({
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'sell',
      size: 500n,
      limitPx: 1n,
    })
    expect(sell).toMatchObject({
      status: 'partial',
      filledSize: 200n,
      reason: 'SHORT_SALE_RESTRICTED',
    })
    expect(
      await execute({ lpId: 'LP-S1', symbolId: TOYOTA, side: 'sell', size: 100n, limitPx: 1n }),
    ).toMatchObject({
      status: 'rejected',
      reason: 'SHORT_SALE_RESTRICTED',
    })
    // The other provider is not an exchange member's desk and takes the short.
    const elsewhere = await execute({
      lpId: 'LP-S2',
      symbolId: TOYOTA,
      side: 'sell',
      size: 100n,
      limitPx: 1n,
    })
    if (elsewhere.status === 'rejected') expect(elsewhere.reason).toBe('LAST_LOOK')

    // Still restricted the next morning, and free again after that day's close.
    await scheduler.advanceTo(at(2, 0.1))
    expect(sim.venue.shortSaleRestricted(TOYOTA)).toBe(true)
    await scheduler.advanceTo(at(2, 0.7))
    expect(sim.venue.shortSaleRestricted(TOYOTA)).toBe(false)
  })

  it('refuses a position that needs more margin than the provider allows', async () => {
    const { sim, execute } = world()
    const ask = sim.venue.bookOf('LP-01', USD_JPY.id)?.asks[2]?.px ?? 0n
    const limit = sim.venue.marginOf('LP-01').limitPx
    expect(limit).toBe(400_000_000n * 10_000n)
    // 400 million yen of margin at 4% is 10 billion yen of position: about 62 million dollars.
    let report = await execute({
      lpId: 'LP-01',
      symbolId: USD_JPY.id,
      side: 'buy',
      size: 3_000_000n,
      limitPx: ask + yen(1),
    })
    expect(report.status).toBe('filled')
    for (let index = 0; index < 30 && report.status !== 'rejected'; index += 1) {
      const price = sim.venue.bookOf('LP-01', USD_JPY.id)?.asks[2]?.px ?? 0n
      report = await execute({
        lpId: 'LP-01',
        symbolId: USD_JPY.id,
        side: 'buy',
        size: 3_000_000n,
        limitPx: price + yen(1),
      })
    }
    expect(report).toMatchObject({ status: 'rejected', reason: 'MARGIN' })
    expect(sim.venue.marginOf('LP-01').usedPx).toBeLessThanOrEqual(limit)
    // Reducing is always allowed.
    const bid = sim.venue.bookOf('LP-01', USD_JPY.id)?.bids[2]?.px ?? 0n
    expect(
      (
        await execute({
          lpId: 'LP-01',
          symbolId: USD_JPY.id,
          side: 'sell',
          size: 3_000_000n,
          limitPx: bid - yen(1),
        })
      ).status,
    ).toBe('filled')
  }, 60_000)
})
