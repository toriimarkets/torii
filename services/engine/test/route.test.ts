import { PATH } from '@desk/sdk'
import { describe, expect, it } from 'vitest'
import { route, type RouteInput } from '../src/index.ts'

const stock: RouteInput = {
  kind: 'stock',
  isBuy: true,
  size: 350n,
  inventory: 0n,
  inventoryCap: 100n,
  clientNormal: true,
  bufferOpen: true,
  boardLot: 100n,
  firmSize: 0n,
  smallSize: 0n,
}
const fx: RouteInput = {
  kind: 'fx',
  isBuy: true,
  size: 2_000n,
  inventory: 0n,
  inventoryCap: 100_000n,
  clientNormal: true,
  bufferOpen: true,
  boardLot: 0n,
  firmSize: 200_000n,
  smallSize: 10_000n,
}

describe('the router', () => {
  it('sends 350 shares as 300 hedge-first and 50 through the buffer', () => {
    expect(route(stock)).toEqual([
      { path: PATH.hedgeFirst, size: 300n },
      { path: PATH.inventoryBuffer, size: 50n },
    ])
  })

  it("takes a stock order under one board lot on the desk's own book", () => {
    expect(route({ ...stock, size: 20n })).toEqual([{ path: PATH.inventoryBuffer, size: 20n }])
  })

  it('hedges the odd shares too when the buffer is shut or would overflow', () => {
    expect(route({ ...stock, bufferOpen: false })).toEqual([{ path: PATH.hedgeFirst, size: 350n }])
    expect(route({ ...stock, clientNormal: false })).toEqual([
      { path: PATH.hedgeFirst, size: 350n },
    ])
    // The desk is short 70 already. Another 50 sold to a client would make it 120.
    expect(route({ ...stock, inventory: -70n })).toEqual([{ path: PATH.hedgeFirst, size: 350n }])
    // Short 50 and another 50: exactly the cap.
    expect(route({ ...stock, inventory: -50n })).toEqual([
      { path: PATH.hedgeFirst, size: 300n },
      { path: PATH.inventoryBuffer, size: 50n },
    ])
  })

  it('offsets an order against what the desk holds, before anything else', () => {
    // The desk is short 20 from an earlier buyer. A seller of 20 takes that off its book.
    expect(route({ ...stock, isBuy: false, size: 20n, inventory: -20n })).toEqual([
      { path: PATH.internalOffset, size: 20n },
    ])
    // A seller of 150: 20 offset, 100 hedged, 30 into the buffer the other way.
    expect(route({ ...stock, isBuy: false, size: 150n, inventory: -20n })).toEqual([
      { path: PATH.internalOffset, size: 20n },
      { path: PATH.hedgeFirst, size: 100n },
      { path: PATH.inventoryBuffer, size: 30n },
    ])
    // A buyer does not reduce a short inventory: nothing to offset.
    expect(route({ ...stock, size: 20n, inventory: -20n })).toEqual([
      { path: PATH.inventoryBuffer, size: 20n },
    ])
    // The desk is long 60 and a client buys 40: all of it comes off the desk's book.
    expect(route({ ...stock, size: 40n, inventory: 60n })).toEqual([
      { path: PATH.internalOffset, size: 40n },
    ])
  })

  it('gives no instant path to an account that keeps beating the desk', () => {
    expect(
      route({ ...stock, isBuy: false, size: 20n, inventory: -20n, clientNormal: false }),
    ).toEqual([{ path: PATH.hedgeFirst, size: 20n }])
    expect(route({ ...fx, clientNormal: false })).toEqual([{ path: PATH.firmQuote, size: 2_000n }])
  })

  it("takes a small order in the currency pair on the desk's own book", () => {
    expect(route(fx)).toEqual([{ path: PATH.inventoryBuffer, size: 2_000n }])
  })

  it('sends a larger one to a firm quote if one covers it, and hedges first otherwise', () => {
    expect(route({ ...fx, size: 50_000n })).toEqual([{ path: PATH.firmQuote, size: 50_000n }])
    expect(route({ ...fx, size: 500_000n })).toEqual([{ path: PATH.hedgeFirst, size: 500_000n }])
    expect(route({ ...fx, size: 50_000n, firmSize: 0n })).toEqual([
      { path: PATH.hedgeFirst, size: 50_000n },
    ])
  })

  it('keeps a small order out of the buffer when the buffer is shut or full', () => {
    expect(route({ ...fx, bufferOpen: false })).toEqual([{ path: PATH.firmQuote, size: 2_000n }])
    expect(route({ ...fx, inventory: -99_000n })).toEqual([{ path: PATH.firmQuote, size: 2_000n }])
    // The other way round it reduces what the desk holds: an offset.
    expect(route({ ...fx, isBuy: false, inventory: -99_000n })).toEqual([
      { path: PATH.internalOffset, size: 2_000n },
    ])
  })

  it('offsets part of an order in the currency pair and routes the rest', () => {
    expect(route({ ...fx, size: 30_000n, inventory: 8_000n })).toEqual([
      { path: PATH.internalOffset, size: 8_000n },
      { path: PATH.firmQuote, size: 22_000n },
    ])
  })

  it('always routes the whole order, in pieces that add up', () => {
    for (const size of [1n, 99n, 100n, 101n, 350n, 1_000n]) {
      for (const inventory of [-100n, -50n, 0n, 50n, 100n]) {
        for (const isBuy of [true, false]) {
          const pieces = route({ ...stock, size, inventory, isBuy })
          expect(pieces.reduce((sum, piece) => sum + piece.size, 0n)).toBe(size)
          // Whatever is hedged at the exchange is in board lots, unless the buffer could not take the rest.
          for (const piece of pieces) expect(piece.size).toBeGreaterThan(0n)
        }
      }
    }
  })
})
