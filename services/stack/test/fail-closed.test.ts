import { localAccount, startVirtualChain, type VirtualChain } from '@desk/localchain'
import { INSTRUMENTS } from '@desk/params'
import type { RelayApi } from '@desk/relayer'
import { memoryLogger } from '@desk/runtime'
import {
  hashFill,
  hashOrder,
  NotSentError,
  PATH,
  SYMBOL_STATE,
  vaultAbi,
  WouldRevertError,
  type Fill,
  type Order,
  type SentTransaction,
} from '@desk/sdk'
import { LPS } from '@desk/sim'
import { keccak256, toHex, zeroHash } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  DeskClient,
  deskStatus,
  Operator,
  startStack,
  whileTimePasses,
  type Stack,
} from '../src/index.ts'
import { NO_LEAST_MARGIN } from './world.ts'

/**
 * The fourth guarantee: if a part of the desk fails, the desk tightens by itself, and only
 * a person loosens it again. Each part is taken away in turn here: the prices, the hedge
 * channel, the relayer, the engine, the risk kernel, reconciliation.
 */

const FX = 1
const INDEX = 2
const TOYOTA = 3
const SONY = 4
const STOCKS = INSTRUMENTS.filter((instrument) => instrument.kind === 'stock').map(({ id }) => id)
const ALL = INSTRUMENTS.map(({ id }) => id)

interface Desk {
  chain: VirtualChain
  stack: Stack
  operator: Operator
  log: ReturnType<typeof memoryLogger>
  /** Lets virtual time pass while something is under way. */
  during: <T>(work: Promise<T>, ms?: number) => Promise<T>
  stateOf: (symbolId: number) => Promise<number>
  /** What the desk holds over all providers. */
  everywhere: (symbolId: number) => bigint
}

async function startDesk(
  engineRelay?: (inner: RelayApi) => RelayApi,
  seed = 'desk',
): Promise<Desk> {
  const chain = await startVirtualChain(NO_LEAST_MARGIN)
  const log = memoryLogger()
  const stack = await startStack(chain, chain.scheduler, {
    logger: log.logger,
    seed,
    ...(engineRelay ? { engineRelay } : {}),
  })
  return {
    chain,
    stack,
    log,
    operator: new Operator(stack),
    during: (work, ms = 3_000) => whileTimePasses(chain.scheduler, work, ms),
    stateOf: async (symbolId) => (await stack.reader.terms(BigInt(symbolId))).state,
    everywhere: (symbolId) =>
      LPS.reduce((sum, lp) => sum + stack.simulator.venue.positionOf(lp.id, symbolId), 0n),
  }
}

/**
 * Asks the risk kernel itself whether a position may be opened: the question the engine asks
 * before a hedge, put here without the engine in between.
 */
async function askKernel(
  desk: Desk,
  client: DeskClient,
  symbolId: number,
  size: bigint,
  price: bigint,
  fxRate: bigint,
) {
  const { stack, chain } = desk
  const now = chain.scheduler.now()
  const order: Order = {
    trader: client.address,
    symbolId: BigInt(symbolId),
    isBuy: true,
    size,
    worstPrice: price + price / 100n,
    marginBps: 5_000n,
    reduceOnly: false,
    expiry: BigInt(Math.floor(now / 1_000) + 3),
    nonce: BigInt(now),
    originId: zeroHash,
  }
  const clientSig = await client.account.sign({
    hash: hashOrder(stack.domains.settlement, order),
  })
  return desk.during(stack.kernel.preTrade({ order, clientSig, size, price, fxRate }), 1_500)
}

describe('fail closed: prices and hedge channels', () => {
  let desk: Desk
  let alice: DeskClient
  /** When the last provider of stocks fell silent, and when the last one of the currency pair did. */
  let stocksAloneAt = 0
  let pairSilentAt = 0
  const markOf = (symbolId: number): bigint => desk.stack.engine.markOf(symbolId).px ?? 0n
  /** A worst price for a buy that the order carries by itself: a per cent over the reference price. */
  const upTo = (symbolId: number): { worstPrice: bigint } => ({
    worstPrice: (markOf(symbolId) * 101n) / 100n,
  })
  const saying = async (start: string): Promise<string[]> =>
    (await deskStatus(desk.stack)).alarms.filter((alarm) => alarm.startsWith(start))

  beforeAll(async () => {
    desk = await startDesk()
    alice = new DeskClient(desk.stack, localAccount('trader: alice'))
    await desk.during(alice.onboard(), 4_000)
    await desk.chain.scheduler.advanceTo(desk.stack.clock.epochMs + 90_400)
    const opened = await desk.during(alice.order({ symbolId: FX, isBuy: true, size: 3_000n }))
    expect(opened.status).toBe('filled')
  })

  afterAll(async () => {
    desk.stack.stop()
    await desk.chain.stop()
  })

  it('hedges at the second stock provider when the first one drops', async () => {
    const { stack, chain, during, stateOf } = desk
    const now = chain.scheduler.now()
    stack.simulator.addEvent({
      kind: 'lpDisconnect',
      lpId: 'LP-S1',
      fromMs: now,
      toMs: now + 400_000,
    })
    const result = await during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
    )
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S2'])
    // One provider is enough to hedge with: nothing is closed, and nothing is said.
    await chain.scheduler.advanceBy(20_000)
    for (const id of STOCKS) expect(await stateOf(id)).toBe(SYMBOL_STATE.open)
    expect(await saying('No liquidity provider')).toEqual([])
  })

  it('with both gone, fills nothing in a stock from the first moment, though the chain would still take a fill', async () => {
    const { stack, chain, during, stateOf } = desk
    stocksAloneAt = chain.scheduler.now()
    stack.simulator.addEvent({
      kind: 'lpDisconnect',
      lpId: 'LP-S2',
      fromMs: stocksAloneAt,
      toMs: stocksAloneAt + 120_000,
    })
    await chain.scheduler.advanceBy(1_500)
    // Every price the desk gives is the price of a hedge it can do. Without a provider there is none:
    // not for a board lot, not for the few shares its own book would take in calm times, and not to close.
    // A client's software sets the worst price from a quote, and no quote is shown. These orders
    // carry a worst price of their own, so that it is the engine that answers.
    expect(stack.engine.indicate(SONY, true, 100n)).toBeNull()
    const lot = await during(
      alice.order({ symbolId: SONY, isBuy: true, size: 100n, ...upTo(SONY) }),
      1_000,
    )
    expect(lot).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    const few = await during(
      alice.order({ symbolId: SONY, isBuy: true, size: 20n, ...upTo(SONY) }),
      1_000,
    )
    expect(few).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    const closing = await during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 100n,
        reduceOnly: true,
        worstPrice: (markOf(TOYOTA) * 99n) / 100n,
      }),
      1_000,
    )
    expect(closing).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    expect(stack.engine.inventory.sizeOf(SONY)).toBe(0n)
    expect((await alice.position(SONY)).size).toBe(0n)
    // The kernel has closed nothing yet, and has not said anything yet either.
    expect(chain.scheduler.now() - stocksAloneAt).toBeLessThan(10_000)
    for (const id of STOCKS) expect(await stateOf(id)).toBe(SYMBOL_STATE.open)
    expect(await saying('No liquidity provider')).toEqual([])
  })

  it('says so after ten seconds, where the operator hears of it, and still closes nothing', async () => {
    const { stack, chain, during, stateOf } = desk
    await chain.scheduler.advanceTo(stocksAloneAt + 16_000)
    const said = await saying('No liquidity provider')
    expect(said).toHaveLength(STOCKS.length)
    expect(said[0]).toMatch(
      /^No liquidity provider has shown a price to hedge Toyota Motor at for 1\d s\. Nothing is filled in it, and if that lasts, the risk kernel closes it to new positions onchain in 4\d s\.$/,
    )
    const toyota = stack.kernel.health().symbols.find((symbol) => symbol.symbolId === TOYOTA)
    expect(toyota).toMatchObject({ missing: 'no hedge channel', closedFor: null })
    expect(toyota?.closesAtMs).toBe((toyota?.noHedgeSinceMs ?? 0) + 60_000)
    expect(stack.kernel.health().symbols.find((symbol) => symbol.symbolId === FX)?.missing).toBe(
      null,
    )

    // Three quarters of the minute gone: still open onchain, and still nothing is filled.
    await chain.scheduler.advanceTo(stocksAloneAt + 45_000)
    for (const id of STOCKS) expect(await stateOf(id)).toBe(SYMBOL_STATE.open)
    const few = await during(alice.order({ symbolId: SONY, isBuy: true, size: 20n, ...upTo(SONY) }))
    expect(few).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
  })

  it('closes every stock to new positions after a minute, and nothing else', async () => {
    const { stack, chain, stateOf, log } = desk
    // A minute of grace, a look every five seconds, and a block for the transactions.
    await chain.scheduler.advanceTo(stocksAloneAt + 68_000)
    for (const id of STOCKS) expect(await stateOf(id), `symbol ${id}`).toBe(SYMBOL_STATE.closeOnly)
    expect(await stateOf(FX)).toBe(SYMBOL_STATE.open)
    expect(await stateOf(INDEX)).toBe(SYMBOL_STATE.open)

    const health = stack.kernel.health()
    expect(health.symbols.find((symbol) => symbol.symbolId === TOYOTA)).toMatchObject({
      closedFor: 'no hedge channel',
      noPriceSinceMs: null,
      // What it is closed for is no longer the first sign of anything.
      missing: null,
    })
    expect(health.symbols.find((symbol) => symbol.symbolId === FX)?.closedFor).toBeNull()
    const closed = log.lines.filter((line) => line.event === 'symbol closed to new positions')
    expect(closed).toHaveLength(STOCKS.length)
    expect(await saying('No liquidity provider')).toEqual([])
    expect(await saying('Toyota Motor is close-only (no hedge channel)')).toHaveLength(1)
  })

  it('does not open them again when the providers are back: that takes a person', async () => {
    const { stack, chain, during, stateOf, operator } = desk
    await chain.scheduler.advanceTo(stocksAloneAt + 125_000)
    expect(await stateOf(TOYOTA)).toBe(SYMBOL_STATE.closeOnly)

    const opening = await during(alice.order({ symbolId: SONY, isBuy: true, size: 100n }))
    expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    // What is open can still be closed.
    const closing = await during(
      alice.order({ symbolId: TOYOTA, isBuy: false, size: 100n, reduceOnly: true }),
    )
    expect(closing.status, closing.status === 'rejected' ? closing.detail : '').toBe('filled')

    const reopened = await during(operator.reopen(SONY), 130_000)
    expect(reopened.executed.status).toBe('success')
    expect(await stateOf(SONY)).toBe(SYMBOL_STATE.open)
    const again = await during(alice.order({ symbolId: SONY, isBuy: true, size: 100n }))
    expect(again.status, again.status === 'rejected' ? again.detail : '').toBe('filled')
    // Once a person has reopened it, the reason it was closed for is history: the next time
    // something goes missing, the kernel says so afresh. The kernel hears of the reopening with its
    // next look at the chain's events, which is half a minute away at most.
    await chain.scheduler.advanceBy(31_000)
    const health = stack.kernel.health()
    expect(health.symbols.find((symbol) => symbol.symbolId === SONY)?.closedFor).toBeNull()
    expect(health.symbols.find((symbol) => symbol.symbolId === TOYOTA)?.closedFor).toBe(
      'no hedge channel',
    )
  })

  it('without a price for the currency pair, the kernel refuses whatever opens at once: everything converts at it', async () => {
    const { stack, chain, during, stateOf } = desk
    const fx = markOf(FX)
    const sony = markOf(SONY)
    const index = markOf(INDEX)
    pairSilentAt = chain.scheduler.now()
    for (const lp of LPS.filter((provider) => provider.quotes === 'fxAndIndex')) {
      stack.simulator.addEvent({
        kind: 'lpDisconnect',
        lpId: lp.id,
        fromMs: pairSilentAt,
        toMs: pairSilentAt + 120_000,
      })
    }
    await chain.scheduler.advanceBy(1_000)
    expect(stack.engine.indicate(FX, true, 2_000n)).toBeNull()
    // The kernel's own answer, asked without the engine in between. It waits for no grace.
    expect(await askKernel(desk, alice, SONY, 100n, sony, fx)).toMatchObject({
      ok: false,
      reason: 'CLOSE_ONLY',
      detail: 'Too few sources show the FX rate that everything converts at.',
    })
    expect(await askKernel(desk, alice, INDEX, 1n, index, fx)).toMatchObject({
      ok: false,
      reason: 'CLOSE_ONLY',
      detail: 'Too few sources show a price for this symbol.',
    })
    // And through the engine, with an order that carries a worst price of its own.
    const opening = await during(
      alice.order({ symbolId: SONY, isBuy: true, size: 100n, worstPrice: (sony * 101n) / 100n }),
    )
    expect(opening.status).toBe('rejected')
    expect(chain.scheduler.now() - pairSilentAt).toBeLessThan(10_000)
    for (const id of [FX, INDEX, SONY]) expect(await stateOf(id)).toBe(SYMBOL_STATE.open)
  })

  it('says so after ten seconds, and closes every symbol after a minute', async () => {
    const { stack, chain, stateOf } = desk
    await chain.scheduler.advanceTo(pairSilentAt + 16_000)
    expect(await saying('USD/JPY has shown no price')).toEqual([
      expect.stringMatching(
        /^USD\/JPY has shown no price for 1\d s\. Everything converts at it, so nothing new is opened in any symbol, and if that lasts, the risk kernel closes every symbol to new positions onchain in 4\d s\.$/,
      ),
    ])
    expect(await saying('Japan 225 has shown no price')).toHaveLength(1)
    for (const id of [FX, INDEX, SONY]) expect(await stateOf(id)).toBe(SYMBOL_STATE.open)

    await chain.scheduler.advanceTo(pairSilentAt + 68_000)
    for (const id of ALL) expect(await stateOf(id), `symbol ${id}`).toBe(SYMBOL_STATE.closeOnly)
    expect(stack.kernel.health().symbols.find((symbol) => symbol.symbolId === FX)?.closedFor).toBe(
      'no price',
    )
  })

  it('leaves the pair closed to new positions when its prices are back, and still closes one', async () => {
    const { chain, during, stateOf } = desk
    await chain.scheduler.advanceTo(pairSilentAt + 125_000)
    expect(await stateOf(FX)).toBe(SYMBOL_STATE.closeOnly)
    const opening = await during(alice.order({ symbolId: FX, isBuy: true, size: 2_000n }))
    expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    const closing = await during(
      alice.order({ symbolId: FX, isBuy: false, size: 3_000n, reduceOnly: true }),
    )
    expect(closing.status, closing.status === 'rejected' ? closing.detail : '').toBe('filled')
    expect((await alice.position(FX)).size).toBe(0n)
  })
})

type Fate = 'send' | 'refuse' | 'lose' | 'sendSilently' | 'revert'

describe('fail closed: the relayer, the engine and the risk kernel', () => {
  let desk: Desk
  let alice: DeskClient
  let bob: DeskClient
  /**
   * What happens to the next fill the engine hands to the relayer: it is sent; the relayer says it could
   * not send it; no answer comes back, and it was not sent; no answer comes back, and it was sent all the
   * same; or it is sent and the chain turns it down.
   */
  let next: Fate = 'send'
  /** The same for the next lock: an order that is hedged first is locked onchain before its hedge. */
  let nextLock: Fate = 'send'

  const fake = (label: string): SentTransaction => {
    const hash = keccak256(toHex(`never sent: ${label}`))
    return {
      hash,
      label,
      wait: () =>
        Promise.resolve({ hash, label, status: 'reverted', blockNumber: 0n, gasUsed: 0n }),
    }
  }

  beforeAll(async () => {
    desk = await startDesk((inner) => ({
      alive: inner.alive,
      faucet: inner.faucet,
      submit: (request) => {
        const isLock = request.label === 'lock'
        const isFill = request.label === 'settle' || request.label === 'settleLocked'
        const what = isLock ? nextLock : isFill ? next : 'send'
        if (isLock) nextLock = 'send'
        if (isFill) next = 'send'
        if (what === 'refuse') return Promise.reject(new NotSentError(request.label, 'no gas'))
        if (what === 'lose') return Promise.reject(new Error('connection reset'))
        if (what === 'sendSilently') {
          return inner.submit(request).then(() => Promise.reject(new Error('connection reset')))
        }
        if (what === 'revert') return Promise.resolve(fake(request.label))
        return inner.submit(request)
      },
    }))
    alice = new DeskClient(desk.stack, localAccount('trader: alice'))
    bob = new DeskClient(desk.stack, localAccount('trader: bob'))
    await desk.during(Promise.all([alice.onboard(), bob.onboard()]), 4_000)
    await desk.chain.scheduler.advanceTo(desk.stack.clock.epochMs + 90_400)
    for (const symbolId of [FX, TOYOTA]) {
      const size = symbolId === FX ? 3_000n : 100n
      const opened = await desk.during(alice.order({ symbolId, isBuy: true, size }))
      expect(opened.status).toBe('filled')
    }
    // What the desk took on its own book is hedged within 30 s. After that the figures stand still.
    await desk.chain.scheduler.advanceBy(35_000)
  })

  afterAll(async () => {
    desk.stack.stop()
    await desk.chain.stop()
  })

  describe('the relayer', () => {
    it('down: no order is taken, and no hedge is sent for one', async () => {
      const { stack, during, everywhere } = desk
      const before = everywhere(TOYOTA)
      stack.relayer.stop()
      const result = await during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
      expect(result).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
      expect(everywhere(TOYOTA)).toBe(before)
      stack.relayer.start()
    })

    it('a lock the relayer could not send: nothing is hedged, and nothing is held for the order', async () => {
      const { stack, chain, during, everywhere } = desk
      const before = everywhere(TOYOTA)
      const entries = stack.engine.books.journal.length
      const free = await bob.free()
      nextLock = 'refuse'
      const result = await during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
      expect(result).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
      // No lock, no hedge.
      expect(everywhere(TOYOTA)).toBe(before)
      expect(stack.engine.books.journal.slice(entries)).toEqual([])
      expect((await stack.reader.lockOf(bob.address, BigInt(TOYOTA))).lockHash).toBe(zeroHash)
      expect(await bob.free()).toBe(free)
      // The room the kernel held for it is free again: the same order is taken at once.
      await chain.scheduler.advanceBy(1_000)
      const again = await during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
      expect(again.status, again.status === 'rejected' ? again.detail : '').toBe('filled')
      const closed = await during(
        bob.order({ symbolId: TOYOTA, isBuy: false, size: 100n, reduceOnly: true }),
      )
      expect(closed.status).toBe('filled')
      await chain.scheduler.advanceBy(2_000)
      expect(everywhere(TOYOTA)).toBe(before)
    })

    it('a lock that got no answer from the relayer, and was sent all the same: nothing is hedged, and the lock is released', async () => {
      const { stack, chain, during, everywhere } = desk
      const before = everywhere(TOYOTA)
      const free = await bob.free()
      nextLock = 'sendSilently'
      const result = await during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
      // Nobody can say what became of the lock, so nothing is hedged for it.
      expect(result).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
      expect(everywhere(TOYOTA)).toBe(before)
      // The chain had taken it. The engine finds it standing and gives it back with the desk's signature:
      // the client's margin is free again within seconds, not after the lock's own time.
      await chain.scheduler.advanceBy(4_000)
      expect((await stack.reader.lockOf(bob.address, BigInt(TOYOTA))).lockHash).toBe(zeroHash)
      expect(await bob.free()).toBe(free)
      expect((await bob.position(TOYOTA)).size).toBe(0n)
    })

    it('a lock the chain turns down: nothing is hedged', async () => {
      const { stack, during, everywhere } = desk
      const before = everywhere(TOYOTA)
      const entries = stack.engine.books.journal.length
      nextLock = 'revert'
      const result = await during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
      expect(result).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
      expect(everywhere(TOYOTA)).toBe(before)
      expect(stack.engine.books.journal.slice(entries)).toEqual([])
      expect((await bob.position(TOYOTA)).size).toBe(0n)
    })

    it('a fill the relayer could not send: the hedge is closed at once, through the error book', async () => {
      const { stack, during, everywhere } = desk
      const before = everywhere(TOYOTA)
      const entries = stack.engine.books.journal.length
      next = 'refuse'
      const result = await during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
      expect(result).toMatchObject({ status: 'rejected', reason: 'FROZEN' })

      expect((await bob.position(TOYOTA)).size).toBe(0n)
      expect(everywhere(TOYOTA)).toBe(before)
      const posted = stack.engine.books.journal.slice(entries)
      expect(posted.map((entry) => [entry.kind, entry.hedge])).toEqual([
        ['error', 100n],
        ['error', -100n],
      ])
      expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)
      expect(stack.engine.books.balances(TOYOTA, 100n, before)).toBe(true)
    })

    it('a fill that got no answer from the relayer, and was not sent: the engine waits for the chain to say so', async () => {
      const { stack, chain, during, everywhere } = desk
      const before = everywhere(TOYOTA)
      next = 'lose'
      // No answer says nothing about the fill: it may be on its way. Only the chain can say, and it can say
      // "no" only once the fill's time is up: half a minute.
      const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n })
      let answered = false
      void order.then(() => {
        answered = true
      })
      await chain.scheduler.advanceBy(20_000)
      expect(answered).toBe(false)
      // Meanwhile the hedge stands, and the position is left alone.
      expect(everywhere(TOYOTA)).toBe(before + 100n)
      const result = await during(order, 20_000)
      expect(result).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
      await chain.scheduler.advanceBy(2_000)
      expect((await bob.position(TOYOTA)).size).toBe(0n)
      expect(everywhere(TOYOTA)).toBe(before)
      expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)
      expect(stack.engine.books.balances(TOYOTA, 100n, before)).toBe(true)
    })

    it('a fill that got no answer from the relayer, and was sent all the same: the chain says so, and it stands', async () => {
      const { stack, chain, during, everywhere } = desk
      const before = everywhere(TOYOTA)
      next = 'sendSilently'
      const result = await during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }), 4_000)
      if (result.status !== 'filled') throw new Error(result.detail)
      // The relayer never said which transaction it was.
      expect(result.fills[0]?.txHash).toBe(zeroHash)
      expect((await bob.position(TOYOTA)).size).toBe(100n)
      expect(everywhere(TOYOTA)).toBe(before + 100n)
      expect(stack.engine.books.balances(TOYOTA, 200n, before + 100n)).toBe(true)
      // Bob closes it again, so that what follows starts where it did.
      const closed = await during(
        bob.order({ symbolId: TOYOTA, isBuy: false, size: 100n, reduceOnly: true }),
      )
      expect(closed.status).toBe('filled')
      await chain.scheduler.advanceBy(2_000)
      expect(everywhere(TOYOTA)).toBe(before)
    })

    it('a fill the chain turns down after the client was told: taken back out of the books, and the hedge closed', async () => {
      const { stack, chain, during, everywhere, log } = desk
      const before = everywhere(TOYOTA)
      next = 'revert'
      const result = await during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
      // The client was told at once, as always. The chain decides.
      expect(result.status).toBe('filled')
      await chain.scheduler.advanceBy(3_000)

      expect((await bob.position(TOYOTA)).size).toBe(0n)
      expect(everywhere(TOYOTA)).toBe(before)
      expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)
      expect(stack.engine.books.balances(TOYOTA, 100n, before)).toBe(true)
      expect(
        log.lines.some(
          (line) => line.event === 'a settlement reverted after its fill was reported',
        ),
      ).toBe(true)
    })

    it("the same for a fill on the desk's own book: the book gives the lot back", async () => {
      const { stack, chain, during } = desk
      const held = stack.engine.inventory.sizeOf(FX)
      next = 'revert'
      const result = await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }), 1_500)
      if (result.status !== 'filled') throw new Error(result.detail)
      expect(result.fills[0]?.path).toBe(PATH.inventoryBuffer)
      await chain.scheduler.advanceBy(2_000)
      expect((await bob.position(FX)).size).toBe(0n)
      expect(stack.engine.inventory.sizeOf(FX)).toBe(held)
      expect(stack.engine.books.of(FX).client).toBe(await stack.reader.clientNet(BigInt(FX)))
    })
  })

  describe('the engine', () => {
    it('down: the risk kernel says so after fifteen seconds, and closes every symbol after two minutes', async () => {
      const { stack, chain, stateOf, during } = desk
      for (const id of ALL) expect(await stateOf(id)).toBe(SYMBOL_STATE.open)
      stack.engine.stop()
      await expect(
        during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }), 1_000),
      ).rejects.toThrow('the engine is not running')

      // Without the engine nothing is filled, from the first moment. The kernel says that it hears
      // nothing after fifteen seconds, and closes nothing for another minute and three quarters.
      await chain.scheduler.advanceBy(24_000)
      for (const id of ALL) expect(await stateOf(id)).toBe(SYMBOL_STATE.open)
      const early = stack.kernel.health()
      expect(early.engine.silent).toBe(true)
      expect(early.engine.closesAtMs).toBe(early.engine.lastHeardMs + 120_000)
      expect((await deskStatus(stack)).alarms).toContainEqual(
        expect.stringMatching(
          /^The risk kernel has not heard the engine for 2\d s\. If that lasts, it closes every symbol to new positions onchain in 9\d s\.$/,
        ),
      )

      await chain.scheduler.advanceBy(104_000)
      for (const id of ALL) expect(await stateOf(id), `symbol ${id}`).toBe(SYMBOL_STATE.closeOnly)
      const health = stack.kernel.health()
      expect(health.engine.silent).toBe(true)
      expect(health.symbols.every((symbol) => symbol.closedFor === 'engine silent')).toBe(true)
    })

    it('back: positions can be closed, and nothing is opened until a person reopens', async () => {
      const { stack, during, stateOf, operator } = desk
      stack.engine.start()
      const opening = await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }))
      expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
      const closing = await during(
        alice.order({ symbolId: TOYOTA, isBuy: false, size: 100n, reduceOnly: true }),
      )
      expect(closing.status, closing.status === 'rejected' ? closing.detail : '').toBe('filled')

      const reopened = await during(operator.reopenAll([FX, TOYOTA]), 130_000)
      expect(reopened.operations.map(({ executed }) => executed.status)).toEqual([
        'success',
        'success',
      ])
      expect(await stateOf(FX)).toBe(SYMBOL_STATE.open)
      expect(stack.kernel.health().engine.silent).toBe(false)
      const again = await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }))
      expect(again.status, again.status === 'rejected' ? again.detail : '').toBe('filled')
    })
  })

  describe('the risk kernel', () => {
    it('down: no order is filled, and the client is told why', async () => {
      const { stack, during } = desk
      stack.kernel.stop()
      const result = await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }), 1_500)
      expect(result).toMatchObject({ status: 'rejected', reason: 'RISK_KERNEL_UNAVAILABLE' })
    })

    it('down: a fill the desk signs alone is refused by the contract, on the chain', async () => {
      // The engine's key is in the wrong hands, say. It signs a fill of a real order and sends it itself.
      const { stack, chain, during } = desk
      const { domains, calls, relayer, scheduler } = stack
      const held = (await bob.position(FX)).size
      const now = BigInt(Math.floor(scheduler.now() / 1_000))
      const price = stack.engine.indicate(FX, true, 2_000n) ?? 0n
      const order: Order = {
        trader: bob.address,
        symbolId: BigInt(FX),
        isBuy: true,
        size: 2_000n,
        worstPrice: price + 1_000n,
        marginBps: 400n,
        reduceOnly: false,
        expiry: now + 2n,
        nonce: 99n,
        originId: keccak256(toHex('drill')),
      }
      const clientSig = await bob.account.sign({ hash: hashOrder(domains.settlement, order) })
      const fill: Fill = {
        orderHash: hashOrder(domains.settlement, order),
        price,
        size: 2_000n,
        fxRate: price,
        path: PATH.hedgeFirst,
        hedgeRef: keccak256(toHex('no hedge at all')),
        issuedAt: now,
        deadline: now + 30n,
      }
      const deskSig = await chain.operators.deskSigner.sign({
        hash: hashFill(domains.settlement, fill),
      })
      // In place of the risk kernel's signature: the desk's own, again.
      const settle = calls.settle(order, clientSig, fill, deskSig, deskSig)

      const refused = await relayer.submit(settle).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(WouldRevertError)
      expect((refused as WouldRevertError).refusal?.name).toBe('BadRiskSignature')

      // Sent anyway, so that the refusal is a transaction anyone can look up.
      const sent = await relayer.submit({ ...settle, force: true })
      const outcome = await during(sent.wait(), 1_500)
      expect(outcome.status).toBe('reverted')
      expect((await bob.position(FX)).size).toBe(held)
    })

    it('back: orders are filled again, with nothing to reopen', async () => {
      const { stack, during } = desk
      await during(stack.kernel.start(), 1_500)
      const result = await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    })
  })
})

describe('fail closed: reconciliation', () => {
  let desk: Desk
  let alice: DeskClient
  let bob: DeskClient

  beforeAll(async () => {
    desk = await startDesk()
    alice = new DeskClient(desk.stack, localAccount('trader: alice'))
    bob = new DeskClient(desk.stack, localAccount('trader: bob'))
    await desk.during(Promise.all([alice.onboard(), bob.onboard()]), 4_000)
    await desk.chain.scheduler.advanceTo(desk.stack.clock.epochMs + 90_400)
    const opened = await desk.during(alice.order({ symbolId: FX, isBuy: true, size: 3_000n }))
    expect(opened.status).toBe('filled')
  })

  afterAll(async () => {
    desk.stack.stop()
    await desk.chain.stop()
  })

  it('missing its statement: nothing is opened from the next day on, and positions still close', async () => {
    const { stack, chain, during } = desk
    stack.recon.stop()
    await chain.scheduler.advanceTo(stack.clock.epochMs + stack.clock.daySeconds * 1_000 + 20_000)
    expect(await stack.reader.upToDate()).toBe(false)

    const opening = await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }))
    expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    if (opening.status === 'rejected') expect(opening.detail).toContain('statement')
    // The kernel's own answer, asked without the engine in between: it waits for nothing.
    const fx = stack.engine.markOf(FX).px ?? 0n
    expect(await askKernel(desk, bob, FX, 2_000n, fx, fx)).toMatchObject({
      ok: false,
      reason: 'CLOSE_ONLY',
      detail: 'The statement of the day before is not in yet.',
    })
    const closing = await during(
      alice.order({ symbolId: FX, isBuy: false, size: 1_000n, reduceOnly: true }),
    )
    expect(closing.status, closing.status === 'rejected' ? closing.detail : '').toBe('filled')
  })

  it('silent for two simulated days: clients may take their free collateral without the desk', async () => {
    const { stack, chain, during } = desk
    const { reader, clock } = stack
    await chain.scheduler.advanceTo(clock.epochMs + 2 * clock.daySeconds * 1_000 + 30_000)
    const silentFor = (await reader.blockTime()) - (await reader.lastAttestedAt())
    expect(silentFor).toBeGreaterThan(await reader.heartbeatTimeout())

    // No relayer and no signature of the desk: the client sends this one itself.
    const free = await bob.free()
    expect(free).toBeGreaterThan(0n)
    await chain.fundEth(bob.address, '0.01')
    const hash = await chain.wallet(bob.account).writeContract({
      address: chain.deployment.contracts.vault,
      abi: vaultAbi,
      functionName: 'escapeWithdraw',
      chain: chain.chain,
      account: bob.account,
    })
    const receipt = await during(chain.public.waitForTransactionReceipt({ hash }), 2_000)
    expect(receipt.status).toBe('success')
    expect(await reader.balanceOf(bob.address)).toBe(free)
    expect(await bob.free()).toBe(0n)
  })

  it('back: it catches up a day at a time, and positions are opened again', async () => {
    const { stack, chain, during } = desk
    stack.recon.start()
    await chain.scheduler.advanceBy(8_000)
    expect(await stack.reader.upToDate()).toBe(true)
    expect(stack.recon.reportOf(0)?.day).toBe(0)
    expect(stack.recon.reportOf(1)?.day).toBe(1)
    const opening = await during(alice.order({ symbolId: FX, isBuy: true, size: 2_000n }))
    expect(opening.status, opening.status === 'rejected' ? opening.detail : '').toBe('filled')
  })

  it('a difference between two records: the kernel signs nothing that opens in that symbol, from the moment it is told', async () => {
    const { stack, stateOf } = desk
    const fx = stack.engine.markOf(FX).px ?? 0n
    const sony = stack.engine.markOf(SONY).px ?? 0n
    expect(await askKernel(desk, alice, SONY, 100n, sony, fx)).toMatchObject({ ok: true })
    stack.kernel.noteBreaks([SONY])
    expect(await askKernel(desk, alice, SONY, 100n, sony, fx)).toMatchObject({
      ok: false,
      reason: 'CLOSE_ONLY',
      detail:
        'Reconciliation found a difference in this symbol. Until it is cleared, positions can only be reduced.',
    })
    // Nothing is closed onchain for it, and another symbol is not touched.
    expect(await stateOf(SONY)).toBe(SYMBOL_STATE.open)
    expect(
      await askKernel(desk, alice, TOYOTA, 100n, stack.engine.markOf(TOYOTA).px ?? 0n, fx),
    ).toMatchObject({ ok: true })
    stack.kernel.noteBreaks([])
    expect(await askKernel(desk, alice, SONY, 100n, sony, fx)).toMatchObject({ ok: true })
  })
})
