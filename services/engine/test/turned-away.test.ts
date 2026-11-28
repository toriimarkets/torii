import { memoryStore } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import { TURNED_AWAY_MS, TurnedAway, type TurnedAwayKept } from '../src/index.ts'

const ACCOUNT = '0x00000000000000000000000000000000000000A1'
const HOUR_MS = 3_600_000

function list(store = memoryStore()) {
  const clock = { now: 1_000_000 }
  const slot = store.slot<TurnedAwayKept>('turned-away')
  return { clock, slot, away: new TurnedAway(slot, () => clock.now) }
}

describe('the addresses that are turned away', () => {
  it('turns an account and a network address away for a day, and lets them come back after it', () => {
    const { clock, away } = list()
    const done = away.add([ACCOUNT, '203.0.113.7'])
    expect(done).toEqual([
      { address: ACCOUNT.toLowerCase(), untilMs: 1_000_000 + TURNED_AWAY_MS, by: 'operator' },
      { address: '203.0.113.7', untilMs: 1_000_000 + TURNED_AWAY_MS, by: 'operator' },
    ])
    // By either spelling of the account.
    expect(away.until(ACCOUNT.toLowerCase())).toBe(1_000_000 + TURNED_AWAY_MS)
    expect(away.until('203.0.113.8')).toBeNull()
    clock.now += TURNED_AWAY_MS - 1
    expect(away.until(ACCOUNT)).not.toBeNull()
    clock.now += 1
    expect(away.until(ACCOUNT)).toBeNull()
    expect(away.now()).toEqual([])
  })

  it('only tightens: a second word makes the day end later, and a shorter one changes nothing', () => {
    const { clock, away } = list()
    away.add([ACCOUNT])
    clock.now += HOUR_MS
    expect(away.add([ACCOUNT])[0]?.untilMs).toBe(1_000_000 + HOUR_MS + TURNED_AWAY_MS)
    expect(away.add([ACCOUNT], HOUR_MS)[0]?.untilMs).toBe(1_000_000 + HOUR_MS + TURNED_AWAY_MS)
  })

  it("says who set the time that stands: the desk's hour gives way to the operator's day, and never shortens it", () => {
    const { clock, away } = list()
    expect(away.add(['198.51.100.9'], HOUR_MS, 'desk')).toEqual([
      { address: '198.51.100.9', untilMs: 1_000_000 + HOUR_MS, by: 'desk' },
    ])
    // The operator's day is the later time: it is the operator's now.
    clock.now += 60_000
    expect(away.add(['198.51.100.9'])[0]).toEqual({
      address: '198.51.100.9',
      untilMs: 1_060_000 + TURNED_AWAY_MS,
      by: 'operator',
    })
    // The desk's hour after it changes nothing, not even who set the time.
    expect(away.add(['198.51.100.9'], HOUR_MS, 'desk')[0]?.by).toBe('operator')
    expect(away.now()).toEqual([
      { address: '198.51.100.9', untilMs: 1_060_000 + TURNED_AWAY_MS, by: 'operator' },
    ])
  })

  it('is written down before it holds, and an engine that starts again turns the same addresses away', () => {
    const store = memoryStore()
    const first = list(store)
    first.away.add(['2001:db8::1'])
    first.away.add([ACCOUNT], HOUR_MS, 'desk')
    expect(first.slot.read()).toEqual({
      until: {
        '2001:db8::/64': 1_000_000 + TURNED_AWAY_MS,
        [ACCOUNT.toLowerCase()]: 1_000_000 + HOUR_MS,
      },
      byDesk: [ACCOUNT.toLowerCase()],
    })
    const again = list(store)
    expect(again.away.until('2001:DB8::1')).toBe(1_000_000 + TURNED_AWAY_MS)
    expect(again.away.now()).toEqual([
      { address: ACCOUNT.toLowerCase(), untilMs: 1_000_000 + HOUR_MS, by: 'desk' },
      { address: '2001:db8::/64', untilMs: 1_000_000 + TURNED_AWAY_MS, by: 'operator' },
    ])
  })

  it('turns an IPv6 address away by its /64, however it is written, and an IPv4 one written as IPv6 as itself', () => {
    const { away } = list()
    expect(away.add(['2001:db8:1:2::1'])).toEqual([
      { address: '2001:db8:1:2::/64', untilMs: 1_000_000 + TURNED_AWAY_MS, by: 'operator' },
    ])
    for (const written of ['2001:db8:1:2::2', '2001:db8:1:2:0:0:0:1', '2001:DB8:1:2::abcd']) {
      expect(away.until(written), written).toBe(1_000_000 + TURNED_AWAY_MS)
    }
    expect(away.until('2001:db8:1:3::1')).toBeNull()
    // The key as a list names it is taken back as an address.
    expect(away.add(['2001:db8:1:2::/64'])[0]?.address).toBe('2001:db8:1:2::/64')
    away.add(['::ffff:198.51.100.7'])
    expect(away.until('198.51.100.7')).not.toBeNull()
    expect(away.now().map((one) => one.address)).toEqual(['2001:db8:1:2::/64', '198.51.100.7'])
  })

  it('keys what an engine before it wrote down as it keys it now: the later time of one /64 stands', () => {
    const store = memoryStore()
    const slot = store.slot<TurnedAwayKept>('turned-away')
    slot.write({
      until: { '2001:db8:1:2::1': 1_000_000 + HOUR_MS, '2001:db8:1:2::2': 1_000_000 + 2 * HOUR_MS },
      byDesk: ['2001:db8:1:2::1'],
    })
    const { away } = list(store)
    expect(away.of('2001:db8:1:2::77')).toEqual({
      address: '2001:db8:1:2::/64',
      untilMs: 1_000_000 + 2 * HOUR_MS,
      by: 'operator',
    })
  })

  it('turns nobody away when one of the names is not an address', () => {
    const { slot, away } = list()
    expect(() => away.add([ACCOUNT, 'somebody'])).toThrow(
      'somebody is neither an account nor a network address',
    )
    expect(away.until(ACCOUNT)).toBeNull()
    expect(slot.read()).toBeUndefined()
  })

  it('lists who is turned away now, the one that comes back first first, and forgets those whose time is over', () => {
    const { clock, slot, away } = list()
    away.add(['198.51.100.1'])
    clock.now += HOUR_MS
    away.add(['198.51.100.2'])
    away.add(['198.51.100.4'], HOUR_MS, 'desk')
    expect(away.now().map((one) => one.address)).toEqual([
      '198.51.100.4',
      '198.51.100.1',
      '198.51.100.2',
    ])
    clock.now += TURNED_AWAY_MS - HOUR_MS
    away.add(['198.51.100.3'])
    expect(slot.read()).toEqual({
      until: {
        '198.51.100.2': 1_000_000 + HOUR_MS + TURNED_AWAY_MS,
        '198.51.100.3': 1_000_000 + 2 * TURNED_AWAY_MS,
      },
    })
  })
})
