import { VirtualScheduler } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_VIEW,
  MarketView,
  type MarketFeed,
  type PriceSource,
  type SourceBook,
  type ViewConfig,
} from '../src/index.ts'

/** A feed the test moves by hand: each source shows a bid and an ask around its own price. */
function handFeed(classes: Record<string, string>) {
  const mids = new Map<string, bigint | null>()
  const sources: PriceSource[] = Object.entries(classes).map(([id, sourceClass]) => ({
    id,
    sourceClass,
    tradable: true,
    commissionBps: 0n,
    lotSize: 1n,
    firm: false,
    latencyMs: 10,
  }))
  const feed: MarketFeed = {
    officialClose: () => null,
    closedLocked: () => null,
    exDividend: () => 0n,
    sourcesFor: () => sources,
    bookOf: (sourceId, symbolId): SourceBook | null => {
      const mid = mids.get(sourceId)
      if (mid === null || mid === undefined) return null
      return {
        sourceId,
        symbolId,
        timeMs: 0,
        bids: [{ px: mid - 10n, size: 100n }],
        asks: [{ px: mid + 10n, size: 100n }],
      }
    },
  }
  return {
    feed,
    set: (price: bigint | null, ...ids: string[]): void => {
      for (const id of ids.length > 0 ? ids : Object.keys(classes)) mids.set(id, price)
    },
  }
}

const SYMBOL = 1
const fx = (): ViewConfig => DEFAULT_VIEW.fx

describe('a view of the market', () => {
  it('marks a symbol at the reference price of its sources', () => {
    const hand = handFeed({ A: 'bank', B: 'bank', C: 'nonbank', D: 'nonbank' })
    const view = new MarketView(hand.feed, new VirtualScheduler(0), fx)
    hand.set(1_597_300n)
    hand.set(1_597_340n, 'D')
    const { mark, books } = view.look(SYMBOL)
    expect(mark).toMatchObject({
      px: 1_597_300n,
      held: false,
      classes: 2,
      outliers: [],
      silent: [],
    })
    expect(mark.adopted).toHaveLength(4)
    expect(books).toHaveLength(4)
  })

  it('leaves out a source that is off the market, from the mark and from the books', () => {
    const hand = handFeed({ A: 'bank', B: 'bank', C: 'nonbank', D: 'nonbank' })
    const view = new MarketView(hand.feed, new VirtualScheduler(0), fx)
    hand.set(1_597_300n)
    hand.set((1_597_300n * 10_150n) / 10_000n, 'B')
    const { mark, books } = view.look(SYMBOL)
    expect(mark.outliers).toEqual(['B'])
    expect(mark.px).toBe(1_597_300n)
    expect(books.map((entry) => entry.source.id)).toEqual(['A', 'C', 'D'])
  })

  it('has no mark when too few sources show a price', () => {
    const hand = handFeed({ A: 'bank', B: 'bank', C: 'nonbank' })
    const view = new MarketView(hand.feed, new VirtualScheduler(0), fx)
    hand.set(1_597_300n)
    hand.set(null, 'B', 'C')
    expect(view.mark(SYMBOL)).toMatchObject({ px: null, silent: ['B', 'C'], held: false })
    hand.set(1_597_300n, 'B', 'C')
    expect(view.mark(SYMBOL).px).toBe(1_597_300n)
  })

  it('holds the mark through a jump that only one kind of source shows', async () => {
    const scheduler = new VirtualScheduler(0)
    const hand = handFeed({ A: 'bank', B: 'bank', C: 'bank', D: 'nonbank', E: 'nonbank' })
    const view = new MarketView(hand.feed, scheduler, fx)
    hand.set(1_597_300n)
    expect(view.mark(SYMBOL).px).toBe(1_597_300n)

    // The banks jump 1%. The others stay, and now look like outliers: they still have a say.
    await scheduler.advanceBy(500)
    hand.set(1_613_273n, 'A', 'B', 'C')
    expect(view.mark(SYMBOL)).toMatchObject({ px: 1_597_300n, held: true })
    await scheduler.advanceBy(1_000)
    expect(view.mark(SYMBOL)).toMatchObject({ px: 1_597_300n, held: true })

    // The other kind follows: the move is real.
    hand.set(1_613_200n, 'D', 'E')
    expect(view.mark(SYMBOL)).toMatchObject({ px: 1_613_273n, held: false })
  })

  it('lets a held mark go after a while, whatever the sources say', async () => {
    const scheduler = new VirtualScheduler(0)
    const hand = handFeed({ A: 'bank', B: 'bank', C: 'bank', D: 'nonbank', E: 'nonbank' })
    const view = new MarketView(hand.feed, scheduler, fx)
    hand.set(1_597_300n)
    view.mark(SYMBOL)
    await scheduler.advanceBy(500)
    hand.set(1_613_273n, 'A', 'B', 'C')
    expect(view.mark(SYMBOL).held).toBe(true)
    await scheduler.advanceBy(4_999)
    expect(view.mark(SYMBOL).held).toBe(true)
    await scheduler.advanceBy(1)
    expect(view.mark(SYMBOL)).toMatchObject({ px: 1_613_273n, held: false })
  })

  it('follows a slow move without holding, and a jump back to where it was', async () => {
    const scheduler = new VirtualScheduler(0)
    const hand = handFeed({ A: 'bank', B: 'bank', C: 'bank', D: 'nonbank', E: 'nonbank' })
    const view = new MarketView(hand.feed, scheduler, fx)
    let price = 1_597_300n
    hand.set(price)
    view.mark(SYMBOL)
    // Ten steps of 0.1% add up to 1%, but no single step is a jump.
    for (let step = 0; step < 10; step += 1) {
      await scheduler.advanceBy(250)
      price += 1_597n
      hand.set(price)
      expect(view.mark(SYMBOL)).toMatchObject({ px: price, held: false })
    }
    // One kind of source jumps and comes back before anything is confirmed.
    await scheduler.advanceBy(250)
    hand.set(price + 16_000n, 'A', 'B', 'C')
    expect(view.mark(SYMBOL).held).toBe(true)
    hand.set(price, 'A', 'B', 'C')
    expect(view.mark(SYMBOL)).toMatchObject({ px: price, held: false })
  })

  it('moves at once when there is only one kind of source, and says so', async () => {
    const scheduler = new VirtualScheduler(0)
    const hand = handFeed({ A: 'synthetic' })
    const view = new MarketView(hand.feed, scheduler, () => DEFAULT_VIEW.stock)
    hand.set(34_180_000n)
    view.mark(SYMBOL)
    await scheduler.advanceBy(500)
    hand.set(35_000_000n)
    expect(view.mark(SYMBOL)).toMatchObject({ px: 35_000_000n, held: false, classes: 1 })
  })

  it('scores a source by what it has seen of it, and the ten best make the price', async () => {
    const scheduler = new VirtualScheduler(0)
    const classes = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`LP-${index + 1}`, index % 2 ? 'bank' : 'nonbank']),
    )
    const hand = handFeed(classes)
    const view = new MarketView(hand.feed, scheduler, fx)
    expect(view.qualityOf('LP-1')).toBe(0.5)
    hand.set(1_597_300n)
    for (let tick = 0; tick < 60; tick += 1) {
      // One source keeps dropping out, one is often off the market, one fails to fill.
      hand.set(tick % 2 ? null : 1_597_300n, 'LP-3')
      hand.set(tick % 3 ? 1_597_300n : 1_650_000n, 'LP-7')
      view.recordFill('LP-9', false)
      view.recordFill('LP-1', true)
      view.mark(SYMBOL)
      await scheduler.advanceBy(1_000)
    }
    hand.set(1_597_300n)
    const good = view.qualityOf('LP-1')
    for (const weak of ['LP-3', 'LP-7', 'LP-9']) expect(view.qualityOf(weak)).toBeLessThan(good)
    const { adopted } = view.mark(SYMBOL)
    expect(adopted).toHaveLength(10)
    expect(adopted).not.toContain('LP-3')
    expect(adopted).not.toContain('LP-9')
    expect(view.sourcesFor(SYMBOL)).toHaveLength(12)
  })

  it('takes one look a second into a score, however often it is asked', async () => {
    const scheduler = new VirtualScheduler(0)
    const hand = handFeed({ A: 'bank', B: 'nonbank', C: 'bank' })
    const busy = new MarketView(hand.feed, scheduler, fx)
    const quiet = new MarketView(hand.feed, scheduler, fx)
    hand.set(1_597_300n)
    for (let second = 0; second < 30; second += 1) {
      // One source is down every other second. One view is asked twenty times a second, the other once.
      hand.set(second % 2 ? null : 1_597_300n, 'C')
      for (let ask = 0; ask < 20; ask += 1) busy.mark(SYMBOL)
      quiet.mark(SYMBOL)
      await scheduler.advanceBy(1_000)
    }
    expect(busy.qualityOf('C')).toBe(quiet.qualityOf('C'))
    expect(busy.qualityOf('C')).toBeLessThan(busy.qualityOf('A'))
    // The price itself is always the one of this moment.
    hand.set(1_600_000n)
    expect(busy.mark(SYMBOL).px).toBe(1_600_000n)
  })
})
