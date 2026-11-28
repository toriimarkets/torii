import { memoryStore } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import {
  FAUCET_HOUR_MS,
  FaucetHour,
  type FaucetGrant,
  type FaucetHourKept,
  type FaucetNo,
} from '../src/index.ts'

function hourOf(store = memoryStore()) {
  const clock = { now: 5_000_000 }
  const slot = store.slot<FaucetHourKept>('faucet-hour')
  return { clock, slot, hour: new FaucetHour(slot, () => clock.now) }
}

/** Three an hour, and so many for one network address that it is never the one that holds. */
const THREE = { anHour: 3, ofOneSource: 100 }

const granted = (taken: FaucetGrant | FaucetNo): FaucetGrant => {
  if (!taken.ok) throw new Error(`refused by the ${taken.by}`)
  return taken
}

describe("the faucet's hour", () => {
  it('gives so many grants in any hour, and says when the next comes: when the oldest is an hour old', () => {
    const { clock, hour } = hourOf()
    granted(hour.take(THREE))
    clock.now += 60_000
    granted(hour.take(THREE))
    clock.now += 60_000
    expect(hour.view(3)).toEqual({ lastHour: 2, nextAtMs: null, ranOutAtMs: null })
    granted(hour.take(THREE))
    const nextAtMs = 5_000_000 + FAUCET_HOUR_MS
    expect(hour.take(THREE)).toEqual({ ok: false, by: 'hour', nextAtMs })
    // The third grant was the last the hour gives: when, is written down for the operator.
    expect(hour.view(3)).toEqual({ lastHour: 3, nextAtMs, ranOutAtMs: 5_120_000 })
    clock.now = nextAtMs - 1
    expect(hour.refusal(THREE)).toEqual({ ok: false, by: 'hour', nextAtMs })
    clock.now += 1
    expect(hour.view(3)).toEqual({ lastHour: 2, nextAtMs: null, ranOutAtMs: 5_120_000 })
    granted(hour.take(THREE))
    expect(hour.view(3)).toEqual({
      lastHour: 3,
      nextAtMs: 5_060_000 + FAUCET_HOUR_MS,
      ranOutAtMs: nextAtMs,
    })
  })

  it('gives one network address so many of them, and others the rest', () => {
    const { clock, hour } = hourOf()
    const limits = { anHour: 30, ofOneSource: 3 }
    for (let grant = 0; grant < 3; grant += 1) {
      granted(hour.take(limits, '198.51.100.1'))
      clock.now += 10_000
    }
    expect(hour.take(limits, '198.51.100.1')).toEqual({
      ok: false,
      by: 'source',
      nextAtMs: 5_000_000 + FAUCET_HOUR_MS,
    })
    granted(hour.take(limits, '198.51.100.2'))
    // A request that names no network address is the desk's own, and only the hour holds it.
    granted(hour.take(limits))
    expect(hour.view(30)).toMatchObject({ lastHour: 5, nextAtMs: null })
  })

  it('counts the addresses of one IPv6 /64 as one network address, and what an engine before it wrote down the same', () => {
    const store = memoryStore()
    // A grant that an engine before this one wrote down with the address as it was.
    store.slot<FaucetHourKept>('faucet-hour').write({
      grants: [{ atMs: 5_000_000, from: '2001:db8:1:2::1' }],
    })
    const { clock, hour } = hourOf(store)
    const limits = { anHour: 30, ofOneSource: 3 }
    for (const from of ['2001:db8:1:2::2', '2001:db8:1:2:0:0:0:3']) {
      clock.now += 10_000
      granted(hour.take(limits, from))
    }
    expect(hour.take(limits, '2001:DB8:1:2::ffff')).toMatchObject({ ok: false, by: 'source' })
    granted(hour.take(limits, '2001:db8:1:3::1'))
    granted(hour.take(limits, '::ffff:198.51.100.5'))
    expect(hour.refusal({ anHour: 30, ofOneSource: 1 }, '198.51.100.5')).toMatchObject({
      by: 'source',
    })
  })

  it('names, under a most that was lowered, the time at which the hour is under it again', () => {
    const { clock, hour } = hourOf()
    for (let grant = 0; grant < 4; grant += 1) {
      granted(hour.take({ anHour: 4, ofOneSource: 4 }))
      clock.now += 10_000
    }
    // Three have to leave the hour before a grant fits under two: the third of them leaves last.
    expect(hour.view(2)).toMatchObject({ lastHour: 4, nextAtMs: 5_020_000 + FAUCET_HOUR_MS })
  })

  it('takes a grant back that was not paid, once', () => {
    const { hour } = hourOf()
    const limits = { anHour: 2, ofOneSource: 2 }
    const first = granted(hour.take(limits, '198.51.100.3'))
    granted(hour.take(limits, '198.51.100.3'))
    expect(hour.take(limits)).toMatchObject({ ok: false, by: 'hour' })
    first.giveBack()
    first.giveBack()
    expect(hour.view(2)).toMatchObject({ lastHour: 1, nextAtMs: null })
    granted(hour.take(limits))
    expect(hour.take(limits)).toMatchObject({ ok: false })
  })

  it('is written down when a grant is taken, with where it came from, and an engine that starts again counts the same grants', () => {
    const store = memoryStore()
    const first = hourOf(store)
    const limits = { anHour: 2, ofOneSource: 1 }
    granted(first.hour.take(limits, '2001:db8::7'))
    first.clock.now += 1_000
    granted(first.hour.take(limits))
    expect(first.slot.read()).toEqual({
      grants: [{ atMs: 5_000_000, from: '2001:db8::/64' }, { atMs: 5_001_000 }],
      ranOutAtMs: 5_001_000,
    })
    const again = hourOf(store)
    again.clock.now = 5_002_000
    expect(again.hour.take(limits)).toMatchObject({ ok: false, by: 'hour' })
    expect(again.hour.refusal({ anHour: 3, ofOneSource: 1 }, '2001:db8::7')).toMatchObject({
      by: 'source',
    })
    expect(again.hour.view(2)).toEqual({
      lastHour: 2,
      nextAtMs: 5_000_000 + FAUCET_HOUR_MS,
      ranOutAtMs: 5_001_000,
    })
  })

  it('forgets in what it writes the grants that are more than an hour old', () => {
    const { clock, slot, hour } = hourOf()
    granted(hour.take(THREE, '198.51.100.4'))
    clock.now += FAUCET_HOUR_MS
    granted(hour.take(THREE))
    expect(slot.read()).toEqual({ grants: [{ atMs: 5_000_000 + FAUCET_HOUR_MS }] })
  })
})
