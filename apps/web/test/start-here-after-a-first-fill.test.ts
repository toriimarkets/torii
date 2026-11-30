// Start here after a first fill.
//
// The masthead offers Start here until the wallet has a first fill: a fill of its own in its history, or a position
// that stands. The page on how the desk works offers it always.

import { describe, expect, it } from 'vitest'
import { hasAFirstFill } from '../src/first-fill.ts'
import type { AccountView, Wire } from '../src/types.ts'

type Seen = Wire<Pick<AccountView, 'history' | 'positions'>>

const entry = (kind: string): Seen['history'][number] =>
  ({ kind }) as unknown as Seen['history'][number]
const position = (size: string): Seen['positions'][number] =>
  ({ size }) as unknown as Seen['positions'][number]

describe('start here after a first fill', () => {
  it('is offered in the masthead until the wallet has a fill of its own or a position', () => {
    expect(hasAFirstFill(undefined)).toBe(false)
    expect(hasAFirstFill({ history: [], positions: [] })).toBe(false)
    expect(hasAFirstFill({ history: [entry('interest')], positions: [position('0')] })).toBe(false)
    expect(hasAFirstFill({ history: [entry('fill')], positions: [] })).toBe(true)
    expect(hasAFirstFill({ history: [], positions: [position('100')] })).toBe(true)
  })
})
