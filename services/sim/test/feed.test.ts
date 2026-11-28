import { DEFAULT_VIEW, hedgeLevels, MarketView, sweep, unitCost } from '@desk/marketdata'
import { JAPAN_225, USD_JPY, type ClockConfig } from '@desk/params'
import { VirtualScheduler } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import { instrumentOf, limitLockDrill, simFeed, Simulator } from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const TOYOTA = 3
const at = (day: number, share: number): number => EPOCH + day * DAY_MS + Math.floor(share * DAY_MS)

function world(startMs: number) {
  const scheduler = new VirtualScheduler(startMs)
  const sim = new Simulator({ seed: 'desk', clock }, scheduler)
  const view = new MarketView(
    simFeed(sim, scheduler),
    scheduler,
    (symbolId) => DEFAULT_VIEW[instrumentOf(symbolId).kind],
  )
  return { scheduler, sim, view }
}

describe('the simulator as a market feed', () => {
  it('gives the currency pair and the index twelve sources of two kinds, ten of which make the mark', () => {
    const { sim, view, scheduler } = world(at(0, 0.1))
    for (const instrument of [USD_JPY, JAPAN_225]) {
      const { mark, books } = view.look(instrument.id)
      expect(view.sourcesFor(instrument.id)).toHaveLength(12)
      expect(mark.adopted).toHaveLength(10)
      expect(mark.classes).toBe(2)
      expect(mark.silent).toEqual([])
      expect(books).toHaveLength(12)
      const fair = Number(sim.market.priceAt(instrument.id, scheduler.now()))
      expect(Math.abs(Number(mark.px) / fair - 1)).toBeLessThan(0.0003)
    }
  })

  it('is not moved by one provider that quotes 1.5% off, and does not trade with it', () => {
    const calm = world(at(0, 0.1))
    const drill = world(at(0, 0.1))
    drill.sim.addEvent({
      kind: 'lpOutlier',
      lpId: 'LP-03',
      fromMs: at(0, 0.1),
      toMs: at(0, 0.1) + 20_000,
      offsetBps: 150,
    })
    const { mark, books } = drill.view.look(USD_JPY.id)
    expect(mark.outliers).toEqual(['LP-03'])
    expect(books.map((entry) => entry.source.id)).not.toContain('LP-03')
    const undisturbed = Number(calm.view.mark(USD_JPY.id).px)
    expect(Math.abs(Number(mark.px) / undisturbed - 1)).toBeLessThan(0.00002)
  })

  it('gives a stock three kinds of source in exchange hours and one over lunch and at night', async () => {
    const { view, scheduler } = world(at(0, 0.1))
    expect(view.sourcesFor(TOYOTA).map((source) => source.id)).toEqual([
      'EXCHANGE',
      'LP-S1',
      'LP-S2',
    ])
    expect(view.mark(TOYOTA)).toMatchObject({ classes: 3, silent: [], held: false })

    await scheduler.advanceTo(at(0, 0.3))
    expect(view.mark(TOYOTA)).toMatchObject({
      classes: 1,
      adopted: ['LP-S2'],
      silent: ['EXCHANGE', 'LP-S1'],
    })
    expect(view.mark(TOYOTA).px).not.toBeNull()

    // Stocks are paused after the close: nobody quotes.
    await scheduler.advanceTo(at(0, 0.61))
    expect(view.mark(TOYOTA)).toMatchObject({ px: null, adopted: [] })

    await scheduler.advanceTo(at(0, 0.8))
    expect(view.mark(TOYOTA)).toMatchObject({ classes: 1, adopted: ['LP-S2'] })
  })

  it('prices a hedge of 350 shares off the exchange book and the second provider, commission in', () => {
    const { view } = world(at(0, 0.1))
    const { books, mark } = view.look(TOYOTA)
    const swept = sweep(hedgeLevels('buy', books), 350n)
    expect(swept.size).toBe(350n)
    expect(swept.legs.map((leg) => [leg.sourceId, leg.size])).toEqual([
      ['LP-S1', 300n],
      ['LP-S2', 50n],
    ])
    // Dearer than the mark, by less than half a percent.
    const cost = Number(unitCost('buy', swept))
    expect(cost).toBeGreaterThan(Number(mark.px))
    expect(cost / Number(mark.px) - 1).toBeLessThan(0.005)
  })

  it('shows a locked stock at its limit, with nothing to buy', async () => {
    const { sim, view, scheduler } = world(at(0, 0.5))
    for (const event of limitLockDrill(sim.market, TOYOTA, 1, 'up')) sim.addEvent(event)
    await scheduler.advanceTo(at(1, 0.1))
    const { mark, books } = view.look(TOYOTA)
    expect(mark.px).toBe(sim.market.dayOf(TOYOTA, 1).band.highPx)
    expect(sweep(hedgeLevels('buy', books), 100n).size).toBe(0n)
    expect(sweep(hedgeLevels('sell', books), 100n).size).toBe(100n)
  })

  it('says that a stock closed locked at its limit once its session is over, and of nothing else', async () => {
    const { sim, view, scheduler } = world(at(0, 0.5))
    for (const event of limitLockDrill(sim.market, TOYOTA, 1, 'up')) sim.addEvent(event)
    await scheduler.advanceTo(at(1, 0.1))
    // Nothing is said of a day before its close.
    expect(view.closedLocked(TOYOTA, 1)).toBeNull()
    await scheduler.advanceTo(at(2, 0.61))
    // The drill locks the stock at its upper limit on two days in a row.
    for (const day of [1, 2]) {
      expect(view.officialClose(TOYOTA, day)).toBe(sim.market.dayOf(TOYOTA, day).band.highPx)
      expect(view.closedLocked(TOYOTA, day)).toBe('up')
    }
    // A close inside the band says nothing, and neither do the currency pair and the index.
    expect(view.closedLocked(TOYOTA, 0)).toBeNull()
    expect(view.closedLocked(USD_JPY.id, 1)).toBeNull()
    expect(view.closedLocked(JAPAN_225.id, 1)).toBeNull()
  })

  it('carries on with the second stock provider when the first is down', () => {
    const { sim, view } = world(at(0, 0.1))
    sim.addEvent({
      kind: 'lpDisconnect',
      lpId: 'LP-S1',
      fromMs: at(0, 0.1),
      toMs: at(0, 0.1) + 180_000,
    })
    const { mark, books } = view.look(TOYOTA)
    expect(mark.silent).toEqual(['LP-S1'])
    expect(mark.classes).toBe(2)
    expect(sweep(hedgeLevels('buy', books), 350n).legs).toMatchObject([
      { sourceId: 'LP-S2', size: 350n },
    ])
  })
})
