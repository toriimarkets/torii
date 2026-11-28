import { localAccount } from '@desk/localchain'
import { ApiError } from '@desk/sdk'
import { describe, expect, it } from 'vitest'
import type { RemoteDesk } from '../src/api/remote.ts'
import { budgetFullDrill, budgetFullSellBack } from '../src/drills/budget-full.ts'

const NINTENDO = 11
const NOTHING_TO_REDUCE = 'a reduce-only order needs a position to reduce'
const NODE_FULL =
  'The desk has asked its node as much as it may in 10 minutes. It takes nothing more from visitors until there is room again.'

interface Asked {
  readonly bot: string
  readonly isBuy: boolean
  readonly size: bigint
  readonly marginBps: bigint
}

/**
 * The open API as the drill sees it, played by the test: what each order of a bot is answered, what the desk's count
 * of its node is at each look, and what each account holds. Nothing here reads a chain.
 */
function deskOf(
  answer: (asked: Asked, times: number) => unknown,
  node: { used: number },
  holds: ReadonlyMap<string, bigint> = new Map(),
) {
  const asked: Asked[] = []
  const times = new Map<string, number>()
  const desk = {
    config: () => Promise.resolve({ orderValidityMs: 30_000 }),
    symbols: () =>
      Promise.resolve({
        symbols: [
          {
            id: NINTENDO,
            code: '7974',
            kind: 'stock',
            name: 'Nintendo',
            opening: { open: true, why: null },
            minMarginBps: { long: '2400', short: '2400' },
          },
        ],
      }),
    status: () =>
      Promise.resolve({
        node: {
          used: node.used,
          underWay: 0,
          budget: 600,
          alarmAt: 480,
          exitsAt: 555,
          overMinutes: 10,
        },
        positions: { standing: 0, atOnce: 120 },
      }),
    account: (address: string) =>
      Promise.resolve({
        faucetClaimed: true,
        wallet: '0',
        permitNonce: '0',
        positions: holds.has(address)
          ? [{ symbolId: NINTENDO, size: String(holds.get(address)) }]
          : [],
      }),
    quotes: (_symbolId: number, size: bigint) =>
      Promise.resolve({
        deskSigner: '0x0000000000000000000000000000000000000000',
        quotes: [{ quote: { size, ask: 70_000_000n, bid: 69_900_000n }, signature: '0x' }],
      }),
    signAndSend: (order: { trader: string; isBuy: boolean; size: bigint; marginBps: bigint }) => {
      const one: Asked = {
        bot: order.trader,
        isBuy: order.isBuy,
        size: order.size,
        marginBps: order.marginBps,
      }
      asked.push(one)
      const key = `${one.bot}:${one.isBuy ? 'buy' : 'sell'}`
      const time = (times.get(key) ?? 0) + 1
      times.set(key, time)
      return Promise.resolve().then(() => answer(one, time))
    },
  }
  return { desk: desk as unknown as RemoteDesk, asked }
}

const filled = (size: bigint) => ({
  status: 'filled',
  fills: [{ size: String(size) }],
  unfilled: '0',
})
const refused = (reason: string, detail: string, more: object = {}) => ({
  status: 'rejected',
  ok: false,
  reason,
  detail,
  ...more,
})

describe('the budget-full drill', () => {
  const [a, b, c] = ['bot a', 'bot b', 'bot c'].map((label) => localAccount(label))
  if (!a || !b || !c) throw new Error('three bots')

  it('says a sale that is refused, goes on with the next bot, and names in its last line what is still held', async () => {
    // Each of a and b buys a board lot and has used its share; c is refused for the full budget, then filled with more
    // margin. On the way back a's sale is refused as nothing to reduce, and b's waits once for the node.
    const { desk } = deskOf(
      (one, time) => {
        if (one.isBuy) {
          if (one.bot === c.address) {
            return one.marginBps > 2_500n
              ? filled(100n)
              : refused(
                  'BUDGET_FULL',
                  'The budget has no room at this leverage. Max leverage now 3.84x.',
                  {
                    maxLeverageX100: '384',
                    minMarginBps: '2600',
                  },
                )
          }
          return time === 1
            ? filled(100n)
            : refused('BUDGET_FULL', 'This account has used its share.')
        }
        if (one.bot === a.address) throw new ApiError(400, 'INVALID_REQUEST', NOTHING_TO_REDUCE)
        // The drill's own sending tries a passing refusal five times: the sixth is past the drill's wait for it.
        if (one.bot === b.address && time <= 5) return refused('RATE_LIMIT', NODE_FULL)
        return filled(one.size)
      },
      { used: 200 },
    )
    const said: string[] = []
    const slept: number[] = []
    const outcome = await budgetFullDrill({
      desk,
      bots: [a, b, c],
      say: (line) => said.push(line),
      sleep: (ms) => {
        slept.push(ms)
        return Promise.resolve()
      },
    })
    expect(outcome.refusal?.detail, said.join('\n')).toBe(
      'The budget has no room at this leverage. Max leverage now 3.84x.',
    )
    expect(outcome.acceptedWithMoreMargin).toBe(true)
    expect(outcome.closed).toBe(200n)
    expect(outcome.left).toEqual([{ address: a.address, shares: 100n, why: NOTHING_TO_REDUCE }])
    expect(said).toContain(
      `  ${a.address.slice(0, 8)} could not sell its 100 shares back: ${NOTHING_TO_REDUCE}`,
    )
    expect(said.at(-1)).toBe(
      'The bots sold 200 shares back. One bot still holds 100 shares of Nintendo: `pnpm drill budget-full --sell-back` sells them once the stock trades and the node has room.',
    )
    // b's sale was sent again after the drill's own look a while later.
    expect(slept).toContain(15_000)
  })

  it("waits before an order while the desk's count leaves it no room below the line of what reduces", async () => {
    const node = { used: 520 }
    const { desk, asked } = deskOf(
      (one, time) =>
        one.isBuy && time > 1 ? refused('BUDGET_FULL', 'Used its share.') : filled(one.size),
      node,
    )
    const said: string[] = []
    const outcome = await budgetFullDrill({
      desk,
      bots: [a],
      say: (line) => said.push(line),
      sleep: (ms) => {
        // A quarter of a minute later the oldest requests have left the ten minutes.
        if (ms === 15_000) node.used = 300
        return Promise.resolve()
      },
    })
    expect(said).toContain(
      "  The desk has asked its node for 520 of the 600 requests it may in 10 minutes, and takes a visitor's order that reduces up to 555: the drill waits.",
    )
    expect(said).toContain('  The drill goes on.')
    expect(asked.map((one) => one.isBuy)).toEqual([true, true, false])
    expect(outcome.left).toEqual([])
  })

  it('stops buying when there is no room within its wait, and says what it could not sell back for want of it', async () => {
    const node = { used: 300 }
    const { desk } = deskOf((one) => {
      // After the first purchase the desk has no room for anything more of the bots.
      node.used = 540
      return one.isBuy ? filled(100n) : filled(one.size)
    }, node)
    const said: string[] = []
    const outcome = await budgetFullDrill({
      desk,
      bots: [a],
      waitForRoomMs: 60_000,
      say: (line) => said.push(line),
      sleep: () => Promise.resolve(),
    })
    expect(outcome.lots).toBe(1)
    expect(said).toContain(
      'For a minute the desk had no room for another order, or Nintendo took no new position: the drill stops buying.',
    )
    expect(outcome.left).toEqual([
      { address: a.address, shares: 100n, why: "the desk's node had no room for it for a minute" },
    ])
  })

  it('sells back later what the bots hold, as the open API shows their accounts, and leaves a short alone', async () => {
    const { desk, asked } = deskOf(
      (one) => filled(one.size),
      { used: 100 },
      new Map([
        [a.address, 200n],
        [c.address, -100n],
      ]),
    )
    const said: string[] = []
    const sold = await budgetFullSellBack({
      desk,
      bots: [a, b, c],
      say: (line) => said.push(line),
      sleep: () => Promise.resolve(),
    })
    expect(asked).toEqual([{ bot: a.address, isBuy: false, size: 200n, marginBps: 0n }])
    expect(sold).toEqual({ symbolId: NINTENDO, closed: 200n, left: [] })
    expect(said).toContain(
      `  ${c.address.slice(0, 8)} is short 100 shares of Nintendo: left as it is.`,
    )
    expect(said.at(-1)).toBe('The bots sold 200 shares back. The budget is free again.')
  })
})
