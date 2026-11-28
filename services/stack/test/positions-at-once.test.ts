import { STARTING_VALUES } from '@desk/params'
import {
  accountPositionsFullDetail,
  addressPositionsFullDetail,
  positionsFullDetail,
  settlementAbi,
} from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { positionsAlarm } from '../src/status.ts'
import { FX, Harness, INDEX } from './harness.ts'

/**
 * The positions the desk holds at once.
 *
 * The tenth pass of the review: the risk kernel begins at most 24 answers to requests to close in any ten minutes, 144
 * in the two simulated days after which a request opens the hatch. A request with more accounts than that standing
 * ahead of it in the line waited past its hatch, and a long and a short held in two accounts took the move from the
 * desk. A request to close needs a position, and only a fill the kernel signed opens one: so the desk holds at most
 * 120 positions at once, one for each account and symbol, and every request that can stand is begun before its
 * hatch, however the accounts share them.
 */
const AT_ONCE = STARTING_VALUES.positionsAtOnce

describe('the alarm of the positions the desk holds at once', () => {
  it('stands from four fifths of them', () => {
    expect(positionsAlarm({ standing: 95, atOnce: 120 })).toBeNull()
    expect(positionsAlarm({ standing: 96, atOnce: 120 })).toMatch(
      /^The desk holds 96 of the 120 positions it holds at once, as many as the risk kernel can answer requests to close for before any of them opens the escape hatch\./,
    )
    expect(positionsAlarm({ standing: 120, atOnce: 120 })).not.toBeNull()
  })
})

/** Opens a position through the engine directly, as the review's tests do, and tries again while the market moves. */
async function opened(
  h: Harness,
  client: DeskClient,
  symbolId: number,
  size: bigint,
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const result = await h.world.during(
      client.order({ symbolId, isBuy: true, size, slippageBps: 80n }),
      2_500,
    )
    if (result.status === 'filled') return
    await h.world.chain.scheduler.advanceBy(20_000)
  }
  throw new Error('a position of the set-up was not opened')
}

/** A request to close that a client sends to the settlement contract itself, with its own gas. */
function askedOnTheContract(h: Harness, client: DeskClient, symbolId: number): Promise<unknown> {
  return h.world.chain.wallet(client.account).writeContract({
    address: h.world.chain.deployment.contracts.settlement,
    abi: settlementAbi,
    functionName: 'requestClose',
    args: [BigInt(symbolId)],
    account: client.account,
    chain: null,
  })
}

/**
 * When a position was first seen closed, looked at every half minute until two simulated days after `askedAtMs`, the
 * earliest its owner's request can open the hatch. Null: still open then.
 */
async function closedBeforeTheHatch(
  h: Harness,
  client: DeskClient,
  symbolId: number,
  askedAtMs: number,
): Promise<number | null> {
  const clock = h.world.chain.scheduler
  const hatchMs = askedAtMs + 2 * h.world.stack.clock.daySeconds * 1_000
  while (clock.now() < hatchMs - 30_000) {
    await clock.advanceBy(30_000)
    if ((await client.position(symbolId)).size === 0n) return clock.now()
  }
  return null
}

describe('a hundred and twenty positions, one for each of as many accounts', () => {
  const h = new Harness()
  const many: DeskClient[] = []
  let carol: DeskClient
  let dee: DeskClient

  beforeAll(async () => {
    await h.start()
    const { world } = h
    // A hundred and nineteen accounts that hold one position each, and carol: as many as the desk holds at once.
    for (let index = 0; index < AT_ONCE - 1; index += 1) {
      const one = await world.client(`at once: one of many, ${String(index)}`)
      await world.chain.fundEth(one.address, '1')
      await opened(h, one, FX, 200n)
      many.push(one)
    }
    carol = await world.client('at once: carol, who asks after them', 20_000n)
    await world.chain.fundEth(carol.address, '1')
    await opened(h, carol, FX, 10_000n)
    // Dee holds collateral and no position.
    dee = await world.client('at once: dee, who would open the hundred and twenty-first', 20_000n)
  }, 3_600_000)

  afterAll(async () => {
    await h.stop()
  })

  it('refuses the hundred and twenty-first opening at no cost, and takes what adds to or reduces a position', async () => {
    const { api, world } = h
    expect((await api.status()).positions).toEqual({ standing: AT_ONCE, atOnce: AT_ONCE })
    // Through the open API, once what is kept of dee's account says she holds nothing: nothing is asked of the node.
    await world.during(api.account(dee.address, '192.0.2.70'), 500)
    const before = h.asked()
    const refused = await api.order(
      await h.orderOf(dee.account, { isBuy: true, size: 1_000n }),
      '192.0.2.70',
    )
    expect(refused).toMatchObject({
      status: 'rejected',
      reason: 'POSITIONS_FULL',
      detail: positionsFullDetail(AT_ONCE),
    })
    expect(h.asked()).toBe(before)
    // Sent to the engine directly, the risk kernel refuses it the same.
    const direct = await world.during(
      dee.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      2_500,
    )
    expect(direct).toMatchObject({ status: 'rejected', reason: 'POSITIONS_FULL' })
    // A position in another symbol is a new one, of carol's as of anybody's.
    const elsewhere = await world.during(
      carol.order({ symbolId: INDEX, isBuy: true, size: 1n, slippageBps: 80n }),
      2_500,
    )
    expect(elsewhere).toMatchObject({ status: 'rejected', reason: 'POSITIONS_FULL' })
    // Carol adds to hers, and one of the many reduces its own: neither takes a place.
    const added = await world.during(
      carol.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      2_500,
    )
    expect(added.status, added.status === 'rejected' ? added.detail : '').toBe('filled')
    const first = many[0]
    if (!first) throw new Error('no account')
    const reduced = await world.during(
      first.order({ symbolId: FX, isBuy: false, size: 100n, reduceOnly: true, slippageBps: 80n }),
      2_500,
    )
    expect(reduced.status, reduced.status === 'rejected' ? reduced.detail : '').toBe('filled')
    // The operator is told from four fifths of them.
    const status = await api.status()
    expect(status.positions).toEqual({ standing: AT_ONCE, atOnce: AT_ONCE })
    expect(status.alarms).toContain(positionsAlarm({ standing: AT_ONCE, atOnce: AT_ONCE }))
  })

  it('begins the answer to a request behind a hundred and nineteen others before its hatch', async () => {
    const { world } = h
    // The hundred and nineteen ask the contract first, and carol a minute after them: she stands last in the line.
    for (const one of many) await askedOnTheContract(h, one, FX)
    await world.chain.scheduler.advanceBy(60_000)
    await askedOnTheContract(h, carol, FX)
    const askedAtMs = world.chain.scheduler.now()
    const closedAtMs = await closedBeforeTheHatch(h, carol, FX, askedAtMs)
    console.log(
      `carol, behind ${String(many.length)} requests to close, was answered ${String(((closedAtMs ?? 0) - askedAtMs) / 1_000)} s after she asked`,
    )
    expect(closedAtMs).not.toBeNull()
    // Those ahead of her were begun before her, and are in a block a moment later at the most.
    await world.chain.scheduler.advanceBy(30_000)
    for (const one of many) expect((await one.position(FX)).size).toBe(0n)
  })
})

describe('sixty accounts that hold two positions each, and ask to close the small one first', () => {
  const h = new Harness()
  const sixty: DeskClient[] = []

  beforeAll(async () => {
    await h.start()
    const { world } = h
    for (let index = 0; index < AT_ONCE / 2; index += 1) {
      const one = await world.client(`two each: one of sixty, ${String(index)}`, 10_000n)
      await world.chain.fundEth(one.address, '1')
      // The small one in the index, and the larger in the currency pair.
      await opened(h, one, INDEX, 1n)
      await opened(h, one, FX, 10_000n)
      sixty.push(one)
    }
  }, 3_600_000)

  afterAll(async () => {
    await h.stop()
  })

  it('begins the answer to the larger position of the last of them, its second request, before its hatch', async () => {
    const { api, world } = h
    expect((await api.status()).positions).toEqual({ standing: AT_ONCE, atOnce: AT_ONCE })
    const target = sixty.at(-1)
    if (!target) throw new Error('no account')
    // Fifty-nine ask to close the small one and then the larger; the last a minute after them, the same way. The
    // larger position of the last is its account's second request: it waits for the first round of all sixty, and
    // for the second requests of the other fifty-nine, a hundred and nineteen answers.
    for (const one of sixty.slice(0, -1)) {
      await askedOnTheContract(h, one, INDEX)
      await askedOnTheContract(h, one, FX)
    }
    await world.chain.scheduler.advanceBy(60_000)
    await askedOnTheContract(h, target, INDEX)
    await world.chain.scheduler.advanceBy(1_000)
    await askedOnTheContract(h, target, FX)
    const askedAtMs = world.chain.scheduler.now()
    const closedAtMs = await closedBeforeTheHatch(h, target, FX, askedAtMs)
    console.log(
      `the larger position of the last of sixty, behind ${String(AT_ONCE - 1)} requests, was answered ${String(((closedAtMs ?? 0) - askedAtMs) / 1_000)} s after it was asked`,
    )
    expect(closedAtMs).not.toBeNull()
    await world.chain.scheduler.advanceBy(30_000)
    for (const one of sixty) {
      expect((await one.position(INDEX)).size).toBe(0n)
      expect((await one.position(FX)).size).toBe(0n)
    }
  })
})

/**
 * The eleventh pass of the review: ten accounts of twelve symbols each filled the 120 positions, and no newcomer could
 * open one. Now one account holds four at once, and the orders of one network address open twelve that stand,
 * whatever accounts they are of: filling the 120 takes thirty accounts from ten addresses.
 */
describe('the shares of the positions the desk holds at once', () => {
  const h = new Harness()
  const { positionsOfAnAccount, positionsOfAnAddress } = STARTING_VALUES

  beforeAll(async () => {
    await h.start()
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  /** An order through the open API that opens, or adds to, a position of one size step, signed. */
  const orderTo = (client: DeskClient, symbolId: number): Promise<unknown> =>
    h.orderOf(
      client.account,
      symbolId === FX
        ? { isBuy: true, size: 1_000n }
        : { isBuy: true, size: symbolId === INDEX ? 1n : 100n, symbolId, marginBps: 4_000n },
    )
  /** The same, sent, with the time a fill takes. */
  const opening = async (client: DeskClient, symbolId: number, from: string) =>
    h.world.during(h.api.order(await orderTo(client, symbolId), from), 3_000)

  it('takes four positions of one account, refuses its fifth at no cost, and takes what adds to one of them', async () => {
    const from = '198.51.100.120'
    const ivo = await h.world.client('shares: ivo, who opens in five symbols', 40_000n)
    for (const symbolId of [FX, INDEX, 3, 4]) {
      const result = await opening(ivo, symbolId, from)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    // Sent with the clock standing still, so that nothing else the desk does is counted with it.
    const fifthOrder = await orderTo(ivo, 5)
    const before = h.asked()
    const fifth = await h.api.order(fifthOrder, from)
    expect(fifth).toMatchObject({
      status: 'rejected',
      reason: 'POSITIONS_FULL',
      detail: accountPositionsFullDetail(positionsOfAnAccount),
    })
    expect(h.asked()).toBe(before)
    // Sent to the engine directly, the risk kernel refuses it the same.
    const direct = await h.world.during(
      ivo.order({ symbolId: 5, isBuy: true, size: 100n, slippageBps: 80n }),
      2_500,
    )
    expect(direct).toMatchObject({
      status: 'rejected',
      reason: 'POSITIONS_FULL',
      detail: accountPositionsFullDetail(positionsOfAnAccount),
    })
    // Adding to one of the four takes no place.
    const added = await opening(ivo, FX, from)
    expect(added.status, added.status === 'rejected' ? added.detail : '').toBe('filled')
  })

  it('takes twelve positions opened from one network address, refuses the thirteenth from it at no cost, and takes it from another', async () => {
    const shared = '198.51.100.121'
    const behind: DeskClient[] = []
    for (let one = 0; one < positionsOfAnAddress / 2; one += 1) {
      const client = await h.world.client(
        `shares: one of six behind an address, ${String(one)}`,
        20_000n,
      )
      for (const symbolId of [FX, INDEX]) {
        const result = await opening(client, symbolId, shared)
        expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
      }
      behind.push(client)
    }
    const newcomer = await h.world.client('shares: a newcomer behind the same address', 20_000n)
    // Its account is read once, so that what is kept of it says it holds nothing.
    await h.world.during(h.api.account(newcomer.address, shared), 500)
    const thirteenthOrder = await orderTo(newcomer, FX)
    const before = h.asked()
    const thirteenth = await h.api.order(thirteenthOrder, shared)
    expect(thirteenth).toMatchObject({
      status: 'rejected',
      reason: 'POSITIONS_FULL',
      detail: addressPositionsFullDetail(positionsOfAnAddress),
    })
    expect(h.asked()).toBe(before)
    // From an address of its own it is taken, and the accounts behind the shared one add to theirs.
    const elsewhere = await opening(newcomer, FX, '198.51.100.122')
    expect(elsewhere.status, elsewhere.status === 'rejected' ? elsewhere.detail : '').toBe('filled')
    const first = behind[0]
    if (!first) throw new Error('no account')
    const added = await opening(first, FX, shared)
    expect(added.status, added.status === 'rejected' ? added.detail : '').toBe('filled')
  })
})
