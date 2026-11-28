import { describe, expect, it } from 'vitest'
import { Books, IdentityBrokenError } from '../src/index.ts'

const SYMBOL = 3
const base = { timeMs: 0, symbolId: SYMBOL } as const

describe('the books', () => {
  it('move the client book and a hedge book together for a hedged fill', () => {
    const books = new Books()
    books.post({ ...base, kind: 'clientHedged', client: 300n, hedge: 300n, venue: 'LP-S1' })
    expect(books.of(SYMBOL).client).toBe(300n)
    expect(books.hedgeTotal(SYMBOL)).toBe(300n)
    expect(books.ownTotal(SYMBOL)).toBe(0n)
    expect(books.balances(SYMBOL, 300n, 300n)).toBe(true)
    // Against figures from outside that differ, they do not balance.
    expect(books.balances(SYMBOL, 200n, 300n)).toBe(false)
    expect(books.balances(SYMBOL, 300n, 200n)).toBe(false)
  })

  it('put what the desk takes itself into the book that says why', () => {
    const books = new Books()
    // A client buys 50 and the desk does not hedge: the desk is short 50 in its inventory.
    books.post({ ...base, kind: 'clientInternal', client: 50n, hedge: 0n, own: 'inventory' })
    expect(books.of(SYMBOL).own.inventory).toBe(-50n)
    // The inventory reaches its trigger and is hedged with one board lot: now long 50.
    books.post({
      ...base,
      kind: 'ownHedge',
      client: 0n,
      hedge: 100n,
      venue: 'LP-S1',
      own: 'inventory',
    })
    expect(books.of(SYMBOL).own.inventory).toBe(50n)
    expect(books.balances(SYMBOL, 50n, 100n)).toBe(true)
  })

  it("carry a takeover as the desk's own position until it is closed", () => {
    const books = new Books()
    // A client is short 100, hedged by a short of 100 at the provider.
    books.post({ ...base, kind: 'clientHedged', client: -100n, hedge: -100n, venue: 'LP-S1' })
    // The client is taken over: the hedge now covers nobody.
    books.post({ ...base, kind: 'takeover', client: 100n, hedge: 0n, own: 'takeover' })
    expect(books.of(SYMBOL).own.takeover).toBe(-100n)
    expect(books.balances(SYMBOL, 0n, -100n)).toBe(true)
    // The stock trades again and the desk buys the 100 back.
    books.post({
      ...base,
      kind: 'ownHedge',
      client: 0n,
      hedge: 100n,
      venue: 'LP-S1',
      own: 'takeover',
    })
    expect(books.ownTotal(SYMBOL)).toBe(0n)
    expect(books.balances(SYMBOL, 0n, 0n)).toBe(true)
  })

  it('hold a hedge whose fill did not settle in the error book, and close it there', () => {
    const books = new Books()
    books.post({
      ...base,
      kind: 'error',
      client: 0n,
      hedge: 300n,
      venue: 'LP-S1',
      own: 'error',
      note: 'reverted',
    })
    expect(books.of(SYMBOL).own.error).toBe(300n)
    books.post({
      ...base,
      kind: 'error',
      client: 0n,
      hedge: -300n,
      venue: 'LP-S1',
      own: 'error',
      note: 'closed',
    })
    expect(books.of(SYMBOL).own.error).toBe(0n)
  })

  it('refuse an entry that leaves a difference with no book to hold it', () => {
    const books = new Books()
    expect(() =>
      books.post({ ...base, kind: 'clientHedged', client: 300n, hedge: 200n, venue: 'LP-S1' }),
    ).toThrow(IdentityBrokenError)
  })

  it('keep a journal that numbers every entry and never changes one', () => {
    const books = new Books()
    expect(books.nextId()).toBe('e1')
    const first = books.post({
      ...base,
      kind: 'clientHedged',
      client: 1n,
      hedge: 1n,
      venue: 'LP-01',
    })
    const second = books.post({
      ...base,
      kind: 'clientHedged',
      client: -1n,
      hedge: -1n,
      venue: 'LP-02',
    })
    expect([first.id, second.id]).toEqual(['e1', 'e2'])
    expect(books.journal).toEqual([first, second])
    expect(books.of(SYMBOL).hedge).toEqual(
      new Map([
        ['LP-01', 1n],
        ['LP-02', -1n],
      ]),
    )
    expect(books.of(99)).toMatchObject({ client: 0n })
  })
})
