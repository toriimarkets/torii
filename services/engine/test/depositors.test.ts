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
