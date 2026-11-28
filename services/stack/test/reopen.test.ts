import { describe, expect, it } from 'vitest'
import { closedSymbols, type PricesSeen, type StatusSeen } from '../src/reopen.ts'

const TOYOTA = 3
const up = { engine: true, riskKernel: true, relayer: true }
const quoted = (id: number) => ({ id, mark: '30000000', bid: '29990000', ask: '30010000' })
const prices = (change: Partial<Record<number, object>> = {}): PricesSeen => ({
  symbols: [1, 2, 3, 4].map((id) => ({ ...quoted(id), ...change[id] })),
})
const symbol = (
  symbolId: number,
  rest: Partial<StatusSeen['symbols'][number]> = {},
): StatusSeen['symbols'][number] => ({
  symbolId,
  name: symbolId === TOYOTA ? 'Toyota Motor' : `Symbol ${symbolId}`,
  state: 'open',
  lock: null,
  stress: 0,
  closedFor: null,
  ...rest,
})

/**
 * What the reopening command decides before it touches the timelock: which symbols are
 * closed, why, and for which of them the cause is over.
 */
describe('what can be reopened', () => {
  it('is nothing while every symbol is open', () => {
    expect(closedSymbols({ services: up, symbols: [symbol(1), symbol(TOYOTA)] }, prices())).toEqual(
      [],
    )
  })

  it('is a symbol the kernel closed for a silence that is over', () => {
    const status: StatusSeen = {
      services: up,
      symbols: [symbol(1, { state: 'closeOnly', closedFor: 'engine silent' }), symbol(TOYOTA)],
    }
    expect(closedSymbols(status, prices())).toEqual([
      {
        symbolId: 1,
        name: 'Symbol 1',
        state: 'closeOnly',
        why: 'engine silent',
        stillBecause: null,
      },
    ])
  })

  it('is not a symbol that still shows no price, nor any symbol while the currency pair shows no rate', () => {
    const status: StatusSeen = {
      services: up,
      symbols: [
        symbol(1, { state: 'closeOnly', closedFor: 'no price' }),
        symbol(TOYOTA, { state: 'closeOnly', closedFor: 'no price' }),
      ],
    }
    const noStock = closedSymbols(status, prices({ [TOYOTA]: { mark: null } }))
    expect(noStock.map((one) => one.stillBecause)).toEqual([null, 'no price is shown for it'])
    const noRate = closedSymbols(status, prices({ 1: { mark: null } }))
    expect(noRate.map((one) => one.stillBecause)).toEqual([
      'no rate is shown for the currency pair, which everything converts at',
      'no rate is shown for the currency pair, which everything converts at',
    ])
  })

  it('is not a stock that still sits at its limit, and is one that has come off it', () => {
    const frozen = (stress: number): StatusSeen => ({
      services: up,
      symbols: [symbol(TOYOTA, { state: 'frozen', lock: 'up', stress })],
    })
    expect(closedSymbols(frozen(3), prices())[0]).toMatchObject({
      why: 'locked at its upper limit',
      stillBecause: 'it still sits at its limit with nobody on the other side',
    })
    expect(closedSymbols(frozen(2), prices())[0]?.stillBecause).toBeNull()
  })

  it('is not a symbol without a provider to hedge it at', () => {
    const status: StatusSeen = {
      services: up,
      symbols: [symbol(TOYOTA, { state: 'closeOnly', closedFor: 'no hedge channel' })],
    }
    expect(
      closedSymbols(status, prices({ [TOYOTA]: { bid: null, ask: null } }))[0]?.stillBecause,
    ).toBe('no liquidity provider shows a price to hedge it at')
    expect(closedSymbols(status, prices())[0]?.stillBecause).toBeNull()
  })

  it('is nothing while a service is down: whatever is reopened then is closed again', () => {
    const status: StatusSeen = {
      services: { ...up, riskKernel: false },
      symbols: [symbol(1, { state: 'closeOnly', closedFor: 'engine silent' })],
    }
    expect(closedSymbols(status, prices())[0]?.stillBecause).toBe('the risk kernel is not running')
  })

  it('says of a symbol that a key holder closed by hand that it was', () => {
    const status: StatusSeen = { services: up, symbols: [symbol(1, { state: 'closeOnly' })] }
    expect(closedSymbols(status, prices())[0]?.why).toBe(
      'closed by the guardian or the risk signer',
    )
  })
})
