import { describe, expect, it } from 'vitest'
import { minutesToOpen, stocksShut } from '../src/opens.ts'
import { spreadText, widerWhy } from '../src/spread.ts'

const usual = { pct: '100', volPct: '100', sessionPct: '100', eventPct: '100' }

describe('a spread', () => {
  it('is the amount first, with the price’s own decimals, and then the share of the middle', () => {
    // A stock: 3,450.0 and 3,460.0.
    expect(spreadText('34500000', '34600000', 'stock')).toBe('10.0 JPY · 0.29%')
    // The currency pair: 160.105 and 160.139.
    expect(spreadText('1601050', '1601390', 'fx')).toBe('0.034 JPY · 0.02%')
    // The index, in whole yen.
    expect(spreadText('667500000', '667900000', 'index')).toBe('40 JPY · 0.06%')
    expect(spreadText(null, '34600000', 'stock')).toBe('—')
    expect(spreadText('0', '34600000', 'stock')).toBe('—')
  })

  it('is wider than usual for a reason the line names, and the usual spread says nothing', () => {
    expect(widerWhy({ spread: usual }, 'morning')).toBeNull()
    expect(widerWhy({ spread: { ...usual, pct: '150', sessionPct: '150' } }, 'night')).toBe(
      'Night: wider spread.',
    )
    // An alert of the desk's is not named: the line says what it does.
    expect(widerWhy({ spread: { ...usual, pct: '150', eventPct: '150' } }, 'morning')).toBe(
      'Wider spread and fewer sizes for now.',
    )
    expect(
      widerWhy({ spread: { ...usual, pct: '200', sessionPct: '150', eventPct: '150' } }, 'night'),
    ).toBe('Night: wider spread, and fewer sizes for now.')
    expect(
      widerWhy({ spread: { ...usual, pct: '240', sessionPct: '125', volPct: '190' } }, 'lunch'),
    ).toBe('Lunch break, a fast market: wider spread.')
  })
})

describe('when stocks open', () => {
  const clock = { epochMs: Date.UTC(2026, 10, 27, 14), daySeconds: 1_800 }

  it('is shut from the close until the next morning’s open', () => {
    expect(['morning', 'lunch', 'afternoon'].map(stocksShut)).toEqual([false, false, false])
    expect(['afterClose', 'night', 'lateNight'].map(stocksShut)).toEqual([true, true, true])
  })

  it('is the start of the next simulated day, in real minutes rounded up', () => {
    // Twenty-two minutes and a half into a day of half an hour: seven and a half minutes to go.
    expect(minutesToOpen(clock, clock.epochMs + 3 * 1_800_000 + 1_350_000)).toBe(8)
    expect(minutesToOpen(clock, clock.epochMs + 1_800_000 - 1)).toBe(1)
    expect(minutesToOpen(clock, clock.epochMs - 1)).toBeNull()
  })
})
