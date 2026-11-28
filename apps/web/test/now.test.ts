import { describe, expect, it } from 'vitest'
import { nowOf } from '../src/now.ts'

const yes = { open: true, why: null } as const

describe('what a client can do in a symbol now', () => {
  it('is to open where a position can be opened', () => {
    expect(nowOf({ state: 'open', opening: yes, closing: yes })).toEqual({
      can: 'open',
      label: 'Open',
      why: null,
    })
  })

  it('is to close only at night, though the contract holds the stock open', () => {
    const night = { open: false, why: 'Stocks open in the day session only.' }
    expect(nowOf({ state: 'open', opening: night, closing: yes })).toEqual({
      can: 'close',
      label: 'Close only',
      why: 'Stocks open in the day session only.',
    })
  })

  it('is nothing in the minute after the close, and the reason is the one for closing', () => {
    expect(
      nowOf({
        state: 'open',
        opening: { open: false, why: 'Stocks open in the day session only.' },
        closing: { open: false, why: 'Stocks pause for a minute after the close.' },
      }),
    ).toEqual({
      can: 'none',
      label: 'No trading now',
      why: 'Stocks pause for a minute after the close.',
    })
  })

  it('is frozen where the contract holds the symbol frozen, whatever the session', () => {
    const frozen = { open: false, why: 'Locked at its limit.' }
    expect(nowOf({ state: 'frozen', opening: frozen, closing: frozen })).toMatchObject({
      can: 'frozen',
      label: 'Frozen',
      why: 'Locked at its limit.',
    })
  })

  it('never says Open where nothing can be opened', () => {
    for (const state of ['open', 'closeOnly', 'frozen'] as const) {
      for (const closing of [yes, { open: false, why: 'no' }]) {
        expect(nowOf({ state, opening: { open: false, why: 'no' }, closing }).label).not.toBe(
          'Open',
        )
      }
    }
  })
})
