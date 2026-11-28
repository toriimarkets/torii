import { DEMO, INSTRUMENTS, notionalUsd, STARTING_VALUES } from '@desk/params'
import { EMPTY_BOOK } from '@desk/risk'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import {
  budgetRefusal,
  countHolds,
  TOO_LARGE_FOR_THE_PROVIDERS,
  type HeldForBudget,
} from '../src/api/budget-room.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const TOYOTA = 3
const BY_ID = new Map(INSTRUMENTS.map((instrument) => [instrument.id, instrument]))
/** A market that stands still: no refusal of these tests is a price that moved by itself. */
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * An order that a budget has no room for is refused from what the desk holds, before anything is
 * asked of the node: the risk kernel's count of a moment ago, the terms, the account's position and
 * the facts of the pages as last read. So such orders cost the node nothing, however many come. The
 * open API refuses only what the kernel would refuse, and the kernel is asked once more for its count
 * when a fill or a close in the symbol came after the one it holds.
 */
describe('an order that a budget has no room for', () => {
  let world: World
  let api: DeskApi
  let dora: DeskClient
  let nonce = 120_000n

  /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
  const asked = (): number => {
    let sum = 0
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients') continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }
  /** A buy, signed, at a worst price a little above the desk's quote for its size. */
  async function buy(
    account: PrivateKeyAccount,
    symbolId: number,
    size: bigint,
    marginBps: bigint,
    worst?: bigint,
  ): Promise<{ readonly order: Order; readonly signature: Hex; readonly body: unknown }> {
    const config = api.config()
    const ask = world.stack.engine.indicate(symbolId, true, size) ?? 0n
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(symbolId),
      isBuy: true,
      size,
      worstPrice: worst ?? (ask * 10_100n) / 10_000n,
      marginBps,
      reduceOnly: false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return { order, signature, body: JSON.parse(toJson({ order, signature })) }
  }
  /** What the engine would try first of dora's buy of a size, as things stand. */
  const firstOf = (symbolId: number, size: bigint) =>
    world.stack.engine.firstPiece({
      trader: dora.address,
      symbolId: BigInt(symbolId),
      isBuy: true,
      size,
      worstPrice: 0n,
      marginBps: 0n,
      reduceOnly: false,
      expiry: 0n,
      nonce: 0n,
      originId: keccak256(toHex('a look')),
    })
  /** What the open API holds for a buy of one step of a symbol, with nothing in its way but what is given. */
  const held = async (
    symbolId: number,
    more: Partial<HeldForBudget> = {},
  ): Promise<HeldForBudget> => {
    const instrument = BY_ID.get(symbolId)
    if (!instrument) throw new Error('no such symbol')
    const terms = await world.stack.reader.terms(BigInt(symbolId))
    const first = firstOf(symbolId, instrument.sizeStep)
    return {
      instrument,
      terms,
      order: {
        isBuy: true,
        size: instrument.sizeStep,
        marginBps: instrument.kind === 'stock' ? 3_000n : 400n,
        worstPrice: ((first?.price ?? 0n) * 10_100n) / 10_000n,
      },
      first,
      smallerFills: true,
      fxPx: world.stack.engine.markOf(FX).px,
      book: EMPTY_BOOK,
      available: 10_000_000_000_000n,
      kernelUsed: 0n,
      places: 0,
      openNotional: 0n,
      ...more,
    }
  }
  /** What the risk kernel's count has the long side of a symbol use of its budget right now. */
  const usedLong = async (symbolId: number): Promise<bigint> => {
    const view = await world.stack.kernel.view()
    const exposure = view.budgets?.figures.bySymbol.find((one) => one.symbolId === symbolId)
    return exposure?.down.single ?? 0n
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    dora = await world.client('trader: dora, who has plenty', 500_000n)
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
    // The desk has read the account and holds the kernel's count of this moment. A look would read nothing: the
    // desk knows nothing yet of an account that was funded around it. Her first order is read for her, here one
    // in the stock set aside for the drills, which opens nothing for a visitor and counts against nobody.
    const drill = await buy(dora.account, DEMO.drillStockId, 100n, 3_000n)
    expect(await api.order(drill.body, '198.51.100.79')).toMatchObject({ reason: 'CLOSE_ONLY' })
    await api.symbols()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it("refuses an order that the account's share of its side has no room for, at no cost to the node, as the kernel does", async () => {
    const tooMuch = await buy(dora.account, TOYOTA, 3_000n, 2_500n)
    const before = asked()
    const refused = await api.order(tooMuch.body, '198.51.100.80')
    expect(refused).toMatchObject({
      status: 'rejected',
      reason: 'BUDGET_FULL',
      detail:
        "This account's share of the side's budget has no room at this leverage. A smaller order, or more margin, may fit.",
    })
    expect(asked()).toBe(before)
    // The same order, handed to the engine, is refused by the kernel against the chain.
    const byKernel = await world.during(
      world.stack.engine.submitOrder(tooMuch.order, tooMuch.signature),
      2_000,
    )
    expect(byKernel).toMatchObject({ status: 'rejected', reason: 'BUDGET_FULL' })
  })

  it('takes an order that fits, as it did', async () => {
    const fits = await buy(dora.account, TOYOTA, 200n, 2_500n)
    const filled = await world.during(api.order(fits.body, '198.51.100.80'), 3_000)
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
  })

  it("refuses an order larger than the room the kernel's count shows for its side, at no cost to the node, as the kernel does", async () => {
    // A fill in the symbol a moment ago. The desk looks at itself every second, the kernel's count with it.
    const small = await buy(dora.account, TOYOTA, 100n, 2_500n)
    expect((await world.during(api.order(small.body, '198.51.100.81'), 3_000)).status).toBe(
      'filled',
    )
    await world.chain.scheduler.advanceBy(1_500)
    await api.account(dora.address)
    await api.symbols()
    // The fewest lots that the room of the long side, by the kernel's count, has no room for.
    const used = await usedLong(TOYOTA)
    const sideFull =
      'The budget has no room at this leverage. A smaller order, or more margin, may fit.'
    const judged = async (size: bigint) => {
      const base = await held(TOYOTA, { kernelUsed: used })
      return budgetRefusal({
        ...base,
        order: { ...base.order, size, marginBps: 2_500n },
        first: firstOf(TOYOTA, size),
      })
    }
    let size = 1_000n
    while ((await judged(size))?.detail !== sideFull) {
      size += 500n
      // Under what may trade in a second: past that the kernel says so before it looks at a budget.
      if (size > 12_000n) throw new Error('no size of the stock that its side has no room for')
    }
    const tooMuch = await buy(dora.account, TOYOTA, size, 2_500n)
    const before = asked()
    expect(await api.order(tooMuch.body, '198.51.100.81')).toMatchObject({
      status: 'rejected',
      reason: 'BUDGET_FULL',
      detail: sideFull,
    })
    expect(asked()).toBe(before)
    const byKernel = await world.during(
      world.stack.engine.submitOrder(tooMuch.order, tooMuch.signature),
      2_000,
    )
    expect(byKernel).toMatchObject({ status: 'rejected', reason: 'BUDGET_FULL' })
  })

  it('refuses an order whose first piece is more than may trade in a second, in the words of the kernel, at no cost', async () => {
    const terms = await world.stack.reader.terms(BigInt(FX))
    const ask = world.stack.engine.indicate(FX, true, 1_000n) ?? 1n
    // A size whose first piece the providers take whole, past the 250,000 that may trade in a second.
    let size = 300_000n
    while (notionalUsd(firstOf(FX, size)?.takes ?? 0n, ask, ask) <= terms.perSecondNotionalCap) {
      size += 100_000n
      if (size > 5_000_000n) throw new Error('the providers take no first piece that large')
    }
    const tooMuch = await buy(dora.account, FX, size, 400n)
    const before = asked()
    expect(await api.order(tooMuch.body, '198.51.100.82')).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: 'Too much is trading this second. Try again in a moment.',
    })
    expect(asked()).toBe(before)
    const byKernel = await world.during(
      world.stack.engine.submitOrder(tooMuch.order, tooMuch.signature),
      2_000,
    )
    expect(byKernel).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: 'Too much is trading this second. Try again in a moment.',
    })
  })

  it('refuses an order of which no part can be filled, for its size, at no cost, and holds it against the address for the minute', async () => {
    // The refusals of the cases above have left the minute. The desk has read the account since.
    await world.chain.scheduler.advanceBy(STARTING_VALUES.refusalCooldownMs + 1_000)
    await api.account(dora.address)
    // So large that no provider has room for a hedge of it, and the desk's own book takes none of it.
    const size = 1_000_000_000_000n
    expect(firstOf(FX, size)).toMatchObject({ takes: 0n })
    // Nobody quotes a size like that: the worst price is a little above the quote for a small one, inside the band.
    const worst = ((world.stack.engine.indicate(FX, true, 1_000n) ?? 0n) * 10_100n) / 10_000n
    const send = async () =>
      api.order((await buy(dora.account, FX, size, 400n, worst)).body, '198.51.100.83')
    const before = asked()
    for (let sent = 0; sent < STARTING_VALUES.refusalsAMinute; sent += 1) {
      expect(await send()).toMatchObject({
        status: 'rejected',
        reason: 'HEDGE_UNAVAILABLE',
        detail: TOO_LARGE_FOR_THE_PROVIDERS,
      })
    }
    expect(asked()).toBe(before)
    // The fifth within a minute turns the address away for a minute, as a refusal of the order's own.
    expect(await send()).toMatchObject({
      reason: 'RATE_LIMIT',
      detail: expect.stringMatching(
        /^The trader's address was refused 5 times within a minute/,
      ) as string,
    })
    // The engine, handed such an order, refuses it as well, after it has read the position.
    const tooLarge = await buy(dora.account, FX, size, 400n, worst)
    const byEngine = await world.during(
      world.stack.engine.submitOrder(tooLarge.order, tooLarge.signature),
      2_000,
    )
    expect(byEngine).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    await world.chain.scheduler.advanceBy(STARTING_VALUES.refusalCooldownMs + 1_000)
  })

  it('judges an order that comes while the engine works on its position once the position is free, at no cost', async () => {
    await world.chain.scheduler.advanceBy(STARTING_VALUES.refusalCooldownMs + 1_000)
    await api.account(dora.address)
    await api.symbols()
    const from = '198.51.100.84'
    // The engine is working on an order of the position, which it will refuse: its worst price is far off.
    const first = await buy(dora.account, TOYOTA, 100n, 2_500n, 1n)
    let firstDone = false
    const working = world.stack.engine.submitOrder(first.order, first.signature).then((result) => {
      firstDone = true
      return result
    })
    expect(world.stack.engine.busyWith(dora.address, BigInt(TOYOTA))).toBe(true)
    // Four that the account's share has no room for come meanwhile. They wait for the position, and are then
    // refused from what the desk holds: the engine works none of them.
    const tooMuch = await Promise.all(
      Array.from({ length: 4 }, () => buy(dora.account, TOYOTA, 3_000n, 2_500n)),
    )
    const refused = world.during(
      Promise.all(
        tooMuch.map((one) =>
          api.order(one.body, from).then((result) => {
            expect(firstDone).toBe(true)
            return result
          }),
        ),
      ),
      3_000,
    )
    expect(await working).toMatchObject({ status: 'rejected', reason: 'PRICE_MOVED' })
    for (const result of await refused) {
      expect(result).toMatchObject({ status: 'rejected', reason: 'BUDGET_FULL' })
    }
    // Nothing of theirs was counted against the address they came from: the node was asked nothing for them.
    const counted = api
      .visitors()
      .heaviest.find((one) => one.whose === 'caller' && one.address === from)
    expect(counted).toBeUndefined()
  })

  it('lets an order that the providers take in part go on to the engine', async () => {
    const base = await held(FX)
    // A first piece that the providers take less of than it is, and nothing is past a limit: it is not refused.
    const part = { path: 4 as const, size: 2_000n, takes: 1_000n, price: base.first?.price ?? 1n }
    expect(budgetRefusal({ ...base, first: part })).toBeNull()
    // And one that they take nothing of, on a desk whose providers are away for every size, in their words.
    expect(
      budgetRefusal({ ...base, first: { ...part, takes: 0n, price: null }, smallerFills: false }),
    ).toMatchObject({
      reason: 'HEDGE_UNAVAILABLE',
      detail: 'No liquidity provider shows a price the desk could hedge at.',
    })
  })

  it('holds a count of the kernel to what changed in the book before it was asked for, and to nothing after', () => {
    expect(countHolds(5_000, undefined)).toBe(true)
    expect(countHolds(5_001, 5_000)).toBe(true)
    expect(countHolds(5_000, 5_000)).toBe(false)
    expect(countHolds(4_999, 5_000)).toBe(false)
  })

  describe('from what is held', () => {
    it('refuses nothing that fits, and judges nothing it has no price for', async () => {
      expect(budgetRefusal(await held(TOYOTA))).toBeNull()
      expect(budgetRefusal(await held(FX))).toBeNull()
      expect(budgetRefusal(await held(TOYOTA, { first: null }))).toBeNull()
    })

    it("refuses a side the kernel's count has used up, and judges no side whose count is not current", async () => {
      const terms = await world.stack.reader.terms(BigInt(TOYOTA))
      expect(budgetRefusal(await held(TOYOTA, { kernelUsed: terms.budget + 1n }))).toMatchObject({
        reason: 'BUDGET_FULL',
        detail: 'The budget of this symbol is used up.',
      })
      expect(budgetRefusal(await held(TOYOTA, { kernelUsed: null }))).toBeNull()
    })

    it('refuses a new position on a side of a stock whose places are all taken, and adds to one that stands', async () => {
      const terms = await world.stack.reader.terms(BigInt(TOYOTA))
      const full = Number(terms.sidePositions)
      expect(budgetRefusal(await held(TOYOTA, { places: full }))).toMatchObject({
        reason: 'SIDE_FULL',
        detail: `Every place on this side of the stock is taken: ${full} of ${full}. A position there can be added to, and no new one opened.`,
      })
      const standing = { ...EMPTY_BOOK, size: 100n, entryPx: terms.low, margin: 2_000_000_000n }
      expect(budgetRefusal(await held(TOYOTA, { places: full, book: standing }))).toBeNull()
    })

    it('refuses an order past the cap on open notional over all symbols', async () => {
      const terms = await world.stack.reader.terms(BigInt(FX))
      expect(
        budgetRefusal(await held(FX, { openNotional: terms.globalNotionalCap })),
      ).toMatchObject({
        reason: 'BUDGET_FULL',
        detail: 'The cap on open notional over all symbols is reached.',
      })
      expect(budgetRefusal(await held(FX, { openNotional: null }))).toBeNull()
    })

    it("holds a position that uses nothing at its side's prices to one account's share from the far end of the day's band", async () => {
      // F-39 of the reviews. With margin to the scenario price a position used nothing of the budget and was
      // held to no share; after steps of the price it used more than one account may. A long of the first
      // stock at 73% margin uses nothing at the side's prices. Against the scenario from the lower end of the
      // day's band 5,000 shares use some 14,300 of a share of 12,000, and about 4,100 fit.
      const base = await held(TOYOTA)
      const large = (size: bigint) =>
        budgetRefusal({ ...base, order: { ...base.order, size, marginBps: 7_300n } })
      expect(large(3_000n)).toBeNull()
      expect(large(5_000n)).toMatchObject({
        reason: 'BUDGET_FULL',
        detail:
          "This account's share of the side's budget has no room at this leverage. A smaller order, or more margin, may fit.",
      })
    })

    it('leaves to the kernel an order it would refuse for its margin first', async () => {
      const terms = await world.stack.reader.terms(BigInt(TOYOTA))
      const base = await held(TOYOTA, { kernelUsed: terms.budget + 1n })
      expect(budgetRefusal({ ...base, order: { ...base.order, marginBps: 1n } })).toBeNull()
      expect(budgetRefusal({ ...base, available: 0n })).toBeNull()
    })
  })
})
