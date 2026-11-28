import { localAccount } from '@desk/localchain'
import { DEMO, USD_UNITS } from '@desk/params'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { keyOf } from '../src/alerts.ts'
import { apiOf, type DeskApi } from '../src/index.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import { faucetAlarm } from '../src/status.ts'
import { startWorld, type World } from './world.ts'

const HOUR_MS = 3_600_000

/**
 * The faucet's hour: so many grants in any hour, to everybody together.
 *
 * The faucet pays an address once, and an address costs nothing to make. The server holds one network
 * address to two grants a minute, which holds back nobody who calls from many. So the hour holds all of
 * them together, and whoever comes after its last grant is told when the next one comes.
 */
describe("the faucet's hour", () => {
  let world: World
  let api: DeskApi
  const bot = localAccount('bot: takes its grant whatever the hour')
  const labels = { bots: new Set([bot.address.toLowerCase()]), team: new Set<string>() }

  /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
  const asked = (): number => {
    let sum = 0
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients') continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }

  beforeAll(async () => {
    world = await startWorld()
    // Three grants an hour, so that the case does not take thirty of them.
    api = apiOf(world.stack, labels, { faucetGrantsAnHour: 3 })
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('gives the grants of an hour to whoever asks first, and then tells everybody when the next comes, at no cost', async () => {
    const startMs = world.chain.scheduler.now()
    for (const [index, from] of ['192.0.2.10', '192.0.2.11', '192.0.2.12'].entries()) {
      const { address } = localAccount(`faucet: newcomer ${index}`)
      expect((await world.during(api.faucet({ address }, from), 1_500)).status).toBe('success')
    }
    const view = api.faucetView()
    expect(view).toMatchObject({
      amount: DEMO.faucetUsdPerAddress * USD_UNITS,
      perHour: 3,
      lastHour: 3,
      left: 0,
    })
    // The first grant leaves the hour an hour after it was taken: that is when the next one comes.
    const nextAtMs = view.nextAtMs ?? 0
    expect(nextAtMs).toBeGreaterThanOrEqual(startMs + HOUR_MS)
    expect(nextAtMs).toBeLessThan(startMs + HOUR_MS + 1_500)

    const before = asked()
    const late = localAccount('faucet: one too late').address
    await expect(world.during(api.faucet({ address: late }, '192.0.2.13'), 1_500)).rejects.toThrow(
      new TurnedAwayError(
        `The faucet has given the 3 grants it gives in an hour, to everybody together. The next one can be taken from ${new Date(nextAtMs).toISOString()}.`,
      ),
    )
    expect(asked()).toBe(before)
    expect((await api.account(late)).wallet).toBe(0n)

    // The status says where the hour stands, and the operator is told that it ran out. It is kept for five seconds.
    await world.chain.scheduler.advanceBy(5_500)
    const status = await api.status()
    expect(status.faucet).toMatchObject({ perHour: 3, perNetworkAddress: 1, lastHour: 3, nextAtMs })
    const ranOutAtMs = status.faucet?.ranOutAtMs ?? 0
    expect(ranOutAtMs).toBeGreaterThan(startMs)
    expect(ranOutAtMs).toBeLessThan(status.timeMs)
    const told = status.faucet ? faucetAlarm(status.faucet, status.timeMs) : null
    expect(told).not.toBeNull()
    expect(status.alarms).toContain(told)
  })

  it("gives the desk's own labelled bots their grant outside the count", async () => {
    const paid = await world.during(api.faucet({ address: bot.address }, '192.0.2.14'), 1_500)
    expect(paid.status).toBe('success')
    expect(api.faucetView()).toMatchObject({ lastHour: 3, left: 0 })
  })

  it('keeps the place of the hour of a grant that was refused: it had the desk ask its node', async () => {
    // A front end of a desk whose hour holds more: the count is the engine's, and the same for both.
    const wider = apiOf(world.stack, labels, { faucetGrantsAnHour: 5 })
    expect(wider.faucetView()).toMatchObject({ perHour: 5, lastHour: 3, left: 2 })
    // An address that has had its grant is refused by the relayer, after a read of the chain. No grant was paid, and
    // the hour keeps its place all the same, as every request that had the desk ask its node counts.
    const again = localAccount('faucet: newcomer 0').address
    await expect(
      world.during(wider.faucet({ address: again }, '192.0.2.15'), 1_500),
    ).rejects.toThrow(
      /^this address has had its test collateral|^the faucet was asked for this address a moment ago/,
    )
    expect(wider.faucetView()).toMatchObject({ lastHour: 4, left: 1 })
  })

  it('gives thirty grants an hour unless told otherwise, one of them to one network address', () => {
    // The three that were paid, and the one that was refused.
    expect(apiOf(world.stack).faucetView()).toMatchObject({
      perHour: 30,
      perNetworkAddress: 1,
      lastHour: 4,
      left: 26,
    })
  })

  it('gives one network address one grant an hour, so that a few addresses cannot empty it for everybody', async () => {
    const wider = apiOf(world.stack, labels, { faucetGrantsAnHour: 100 })
    const from = '192.0.2.20'
    const firstMs = world.chain.scheduler.now()
    const { address } = localAccount('faucet: the first behind one address')
    expect((await world.during(wider.faucet({ address }, from), 1_500)).status).toBe('success')
    const before = asked()
    const fourth = localAccount('faucet: a second behind that address').address
    const refused = await world
      .during(wider.faucet({ address: fourth }, from), 1_500)
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(TurnedAwayError)
    expect((refused as Error).message).toMatch(
      /^The address this came from has had the grant of the faucet that one network address may have in an hour\. Its next can be taken from (.+)\.$/,
    )
    // Its grant leaves the hour an hour after it was taken.
    const nextMs = Date.parse(/taken from (\S+)\.$/.exec((refused as Error).message)?.[1] ?? '')
    expect(nextMs).toBeGreaterThanOrEqual(firstMs + HOUR_MS)
    expect(nextMs).toBeLessThan(firstMs + HOUR_MS + 1_500)
    expect(asked()).toBe(before)
    // Another network address takes one all the same.
    const elsewhere = await world.during(wider.faucet({ address: fourth }, '192.0.2.21'), 1_500)
    expect(elsewhere.status).toBe('success')
  })

  it('gives one IPv6 /64 one grant an hour, from however many of its addresses, and leaves the rest of the hour to others', async () => {
    // One host with a /64 of its own asks from ten of its addresses, three times each.
    const standard = apiOf(world.stack, labels)
    let granted = 0
    let refused = 0
    for (let one = 0; one < 30; one += 1) {
      const from = `2001:db8:1:2::${(Math.floor(one / 3) + 1).toString(16)}`
      const to = localAccount(`faucet: one of thirty behind a /64, ${one}`).address
      const result = await world
        .during(standard.faucet({ address: to }, from), 1_500)
        .catch((error: unknown) => error)
      if (result instanceof TurnedAwayError) {
        expect(result.message).toMatch(
          /^The address this came from has had the grant of the faucet/,
        )
        refused += 1
      } else granted += 1
    }
    expect([granted, refused]).toEqual([1, 29])
    // A newcomer elsewhere has its grant: the hour has room left.
    const newcomer = localAccount('faucet: a newcomer after the /64').address
    const paid = await world.during(standard.faucet({ address: newcomer }, '198.51.100.200'), 1_500)
    expect(paid.status).toBe('success')
  })
})

describe("the operator's word when the faucet's hour ran out", () => {
  const at = Date.UTC(2026, 10, 21, 10, 5)
  const faucet = { perHour: 30, perNetworkAddress: 3, lastHour: 30, nextAtMs: null, ranOutAtMs: at }

  it('stands for an hour after the hour last ran out, and says when that was', () => {
    expect(faucetAlarm({ ...faucet, ranOutAtMs: null }, at)).toBeNull()
    expect(faucetAlarm(faucet, at)).toBe(
      'The faucet gave the last of the 30 grants it gives in an hour at 10:05 UTC, and refused every visitor after it until the hour had room again. One network address may have 3 of them. This stands until an hour has passed without the faucet running out again.',
    )
    expect(faucetAlarm(faucet, at + HOUR_MS - 1)).not.toBeNull()
    expect(faucetAlarm(faucet, at + HOUR_MS)).toBeNull()
  })

  it('is one alarm however often the hour runs out again within it: only its time changes', () => {
    const again = at + 50 * 60_000
    const first = faucetAlarm(faucet, at) ?? ''
    const later = faucetAlarm({ ...faucet, ranOutAtMs: again }, again) ?? ''
    expect(later).not.toBe(first)
    expect(keyOf(later)).toBe(keyOf(first))
  })
})
