import { ONCHAIN, USD_UNITS } from '@desk/params'
import { memoryStore } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import { Depositors, type DepositorKept } from '../src/depositors.ts'

const LEAST = ONCHAIN.minPositionMarginUsd * USD_UNITS
const ANN = '0x00000000000000000000000000000000000a11ce'
const BO = '0x0000000000000000000000000000000000000b0b'

describe('the accounts the chain shows to have deposited', () => {
  it('knows an account once its deposits reach the least margin a position carries, not before', () => {
    const depositors = new Depositors(memoryStore().journal<DepositorKept>('depositors'))
    // A deposit of a millionth of a unit, as a wallet made for the purpose sends: nothing to read.
    depositors.note(ANN, 1n)
    expect(depositors.has(ANN)).toBe(false)
    depositors.note(ANN, LEAST - 2n)
    expect(depositors.has(ANN)).toBe(false)
    // Two deposits that reach it together.
    depositors.note(ANN, 1n)
    expect(depositors.has(ANN)).toBe(true)
    depositors.note(BO, LEAST)
    expect(depositors.has(BO.toUpperCase().replace('0X', '0x'))).toBe(true)
  })

  it('knows after a start again what it knew, from what it wrote down, and an account of a record before amounts', () => {
    const store = memoryStore()
    const journal = store.journal<DepositorKept>('depositors')
    // A record written before amounts were kept: its account is known.
    journal.append({ account: BO })
    const first = new Depositors(journal)
    first.note(ANN, LEAST / 2n)
    const again = new Depositors(store.journal<DepositorKept>('depositors'))
    expect(again.has(BO)).toBe(true)
    expect(again.has(ANN)).toBe(false)
    again.note(ANN, LEAST / 2n)
    expect(again.has(ANN)).toBe(true)
    // Known, nothing more is written for it.
    const lines = journal.read().length
    again.note(ANN, 5n)
    expect(journal.read().length).toBe(lines)
  })
})

describe('the record, once money goes out and reads come in', () => {
  it('ends the vouching at a payment, not the knowing, and counts deposits after it from nothing', () => {
    const depositors = new Depositors(memoryStore().journal<DepositorKept>('depositors'))
    depositors.note(ANN, LEAST)
    expect(depositors.has(ANN)).toBe(true)
    depositors.paidOut(ANN)
    expect([depositors.has(ANN), depositors.names(ANN), depositors.isOut(ANN)]).toEqual([
      false,
      true,
      true,
    ])
    // The payment ended a vouching: the open API is told once to read the account.
    expect(depositors.takeToRead(ANN)).toBe(true)
    expect(depositors.takeToRead(ANN)).toBe(false)
    // A second payment of an account that is out asks for no read.
    depositors.paidOut(ANN)
    expect(depositors.takeAllToRead()).toEqual([])
    depositors.note(ANN, LEAST - 1n)
    expect([depositors.has(ANN), depositors.isOut(ANN)]).toEqual([false, true])
    depositors.note(ANN, 1n)
    expect([depositors.has(ANN), depositors.isOut(ANN)]).toEqual([true, false])
  })

  it('follows a read both ways, and holds one that held nothing to it until a deposit is heard', () => {
    const depositors = new Depositors(memoryStore().journal<DepositorKept>('depositors'))
    depositors.note(ANN, LEAST)
    depositors.read(ANN, 'little', 10n)
    expect([depositors.has(ANN), depositors.isOut(ANN)]).toEqual([false, true])
    depositors.read(ANN, 'enough', 11n)
    expect([depositors.has(ANN), depositors.isOut(ANN)]).toEqual([true, false])
    depositors.read(ANN, 'nothing', 12n)
    expect([depositors.has(ANN), depositors.names(ANN), depositors.heldNothing(ANN)]).toEqual([
      false,
      true,
      true,
    ])
    // Any deposit heard, however small, ends it: the account stays known by that read, and is not vouched for.
    depositors.note(ANN, 1n)
    expect([depositors.heldNothing(ANN), depositors.readAsEmpty(ANN), depositors.has(ANN)]).toEqual(
      [false, true, false],
    )
  })

  it('takes no verdict of a read of a block before the last event of the vault heard for the account', () => {
    const depositors = new Depositors(memoryStore().journal<DepositorKept>('depositors'))
    depositors.heard(ANN, 20n)
    depositors.note(ANN, LEAST)
    depositors.heard(ANN, 30n)
    depositors.paidOut(ANN)
    // A read begun before the payment, landing after it, says nothing of the payment.
    depositors.read(ANN, 'enough', 25n)
    expect([depositors.has(ANN), depositors.isOut(ANN)]).toEqual([false, true])
    depositors.read(ANN, 'nothing', 30n)
    expect(depositors.heldNothing(ANN)).toBe(true)
  })

  it('lets a payment or a deposit of a block that the last verdict saw change nothing, also after a start again', () => {
    const store = memoryStore()
    const depositors = new Depositors(store.journal<DepositorKept>('depositors'))
    depositors.note(ANN, LEAST, 10n)
    depositors.read(ANN, 'nothing', 30n)
    // Both heard late: the read of block 30 saw them.
    depositors.paidOut(ANN, 25n)
    depositors.note(ANN, LEAST, 28n)
    expect([depositors.heldNothing(ANN), depositors.isOut(ANN), depositors.has(ANN)]).toEqual([
      true,
      false,
      false,
    ])
    expect(depositors.takeAllToRead()).toEqual([])
    const again = new Depositors(store.journal<DepositorKept>('depositors'))
    again.paidOut(ANN, 30n)
    expect([again.heldNothing(ANN), again.isOut(ANN)]).toEqual([true, false])
    // A deposit after the read is heard as one.
    again.note(ANN, LEAST, 31n)
    expect(again.has(ANN)).toBe(true)
  })

  it('knows after a start again what money went out and what the reads showed', () => {
    const store = memoryStore()
    const first = new Depositors(store.journal<DepositorKept>('depositors'))
    first.note(ANN, LEAST)
    first.paidOut(ANN)
    first.note(BO, LEAST)
    first.read(BO, 'nothing', 5n)
    const again = new Depositors(store.journal<DepositorKept>('depositors'))
    expect([again.has(ANN), again.isOut(ANN), again.names(ANN)]).toEqual([false, true, true])
    expect([again.has(BO), again.heldNothing(BO)]).toEqual([false, true])
    // What the open API was to read is not kept: an engine that starts again has nothing read of anybody.
    expect(again.takeAllToRead()).toEqual([])
  })
})
