import { describe, expect, it } from 'vitest'
import {
  MOST_WAITING_BYTES,
  sendTick,
  STALLED_TICKS,
  type StreamReader,
} from '../src/api/server.ts'

/** A connection whose reader takes what the test says it takes. */
function reader(): StreamReader & { waiting: number; sent: string[]; closed: boolean } {
  return {
    waiting: 0,
    sent: [],
    closed: false,
    get bufferedAmount() {
      return this.waiting
    },
    send(text: string) {
      this.sent.push(text)
    },
    terminate() {
      this.closed = true
    },
  }
}

/**
 * From the independent review. The stream holds 500 connections, ten from one address, and nothing
 * dropped a reader that did not read: fifty addresses that opened ten each and went away kept every
 * place for as long as their sockets stood.
 */
describe('a tick of the stream, for one connection', () => {
  it('is sent to a reader that keeps up', () => {
    const one = reader()
    const state = { behind: 0 }
    for (let tick = 0; tick < 30; tick += 1) sendTick(one, state, `tick ${tick}`)
    expect(one.sent).toHaveLength(30)
    expect(one.closed).toBe(false)
  })

  it('is held back from a reader that has too much waiting, and the connection is closed after ten in a row', () => {
    const one = reader()
    const state = { behind: 0 }
    one.waiting = MOST_WAITING_BYTES
    for (let tick = 1; tick < STALLED_TICKS; tick += 1) sendTick(one, state, 'tick')
    expect(one.sent).toEqual([])
    expect(one.closed).toBe(false)
    sendTick(one, state, 'tick')
    expect(one.closed).toBe(true)
    expect(one.sent).toEqual([])
  })

  it('counts anew for a reader that caught up in between', () => {
    const one = reader()
    const state = { behind: 0 }
    one.waiting = MOST_WAITING_BYTES + 1
    for (let tick = 1; tick < STALLED_TICKS; tick += 1) sendTick(one, state, 'tick')
    // It reads: the next tick goes out, and the count of ticks held back is at nothing again.
    one.waiting = MOST_WAITING_BYTES - 1
    sendTick(one, state, 'caught up')
    expect(one.sent).toEqual(['caught up'])
    one.waiting = MOST_WAITING_BYTES
    for (let tick = 1; tick < STALLED_TICKS; tick += 1) sendTick(one, state, 'tick')
    expect(one.closed).toBe(false)
    sendTick(one, state, 'tick')
    expect(one.closed).toBe(true)
  })
})
