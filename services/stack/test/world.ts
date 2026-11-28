import {
  localAccount,
  startVirtualChain,
  type LocalChainOptions,
  type VirtualChain,
} from '@desk/localchain'
import { adverseLossUsd, INSTRUMENTS, type Px } from '@desk/params'
import { memoryLogger, type LogLine } from '@desk/runtime'
import { MULTICALL3_ADDRESS, settlementAbi } from '@desk/sdk'
import { LPS } from '@desk/sim'
import { createPublicClient, custom, parseEventLogs, toHex, type Address } from 'viem'
import {
  DeskClient,
  Operator,
  startStack,
  whileTimePasses,
  type Stack,
  type StackOptions,
} from '../src/index.ts'

/** A loss the contracts booked beyond a client's margin, or on closing what the desk took over. */
export interface BadDebt {
  readonly symbolId: number
  /** The client, or the zero address for a loss on closing a takeover book. */
  readonly account: Address
  readonly amount: bigint
  readonly paidByInsurance: bigint
  readonly paidByDesk: bigint
}

/** A reduction the desk made without the client's order. */
export interface Forced {
  readonly account: Address
  readonly symbolId: number
  readonly size: bigint
  readonly price: Px
  readonly fee: bigint
  /** The second the block carries. */
  readonly atSecond: number
}

/** One position's overnight interest, as the contract settled it. Positive: the client paid. */
export interface Interest {
  readonly day: number
  readonly account: Address
  readonly symbolId: number
  readonly amount: bigint
  /** The part that came out of the position's margin, because free collateral ran out. */
  readonly fromMargin: bigint
}

/** What was closed of a takeover book, and at what price. */
export interface TakeoverClose {
  readonly symbolId: number
  readonly isLong: boolean
  readonly size: bigint
  readonly price: Px
  readonly fxRate: Px
  readonly pnl: bigint
}

/**
 * A local chain with the whole desk running on it, and what a scenario test needs to play
 * a market on it and to read what the contracts did.
 */
export interface World {
  readonly chain: VirtualChain
  readonly stack: Stack
  readonly operator: Operator
  readonly lines: readonly LogLine[]
  /** The instant `share` of the way through a simulated day. */
  readonly at: (day: number, share: number) => number
  /** Lets virtual time pass while something is under way. */
  readonly during: <T>(work: Promise<T>, ms?: number) => Promise<T>
  /** Moves time to an instant, unless it is past already. */
  readonly goTo: (ms: number) => Promise<void>
  /** A client with the faucet's grant deposited. Labelled bots get more from the treasury. */
  readonly client: (label: string, extraUsd?: bigint) => Promise<DeskClient>
  readonly badDebts: () => Promise<BadDebt[]>
  readonly forced: () => Promise<Forced[]>
  readonly takeoverCloses: () => Promise<TakeoverClose[]>
  readonly interest: () => Promise<Interest[]>
  /** How many clients were taken over so far. */
  readonly takeovers: () => Promise<number>
  /**
   * How far a position's margin falls short of the loss at the far end of a band, converted
   * at the lowest FX rate the FX band allows. Zero or less: the bankruptcy price is outside
   * the band, which is what the margin rule promises.
   */
  readonly shortOf: (
    client: DeskClient,
    symbolId: number,
    band: 'today' | 'next',
  ) => Promise<bigint>
  /** The desk's hedge in a symbol over all liquidity providers. Positive is long. */
  readonly hedged: (symbolId: number) => bigint
  /** Whether the desk's books agree with the chain and with the providers, symbol by symbol. */
  readonly booksBalance: () => Promise<boolean>
  readonly stop: () => Promise<void>
}

/**
 * The scenario tests fill caps with single board lots at full leverage and hold the figures that
 * come of it to the dollar. A deployment gives every position a least margin of 1,000, which is
 * more than twice what such a lot carries, so these tests run on a desk without it. That is the
 * worse case for the desk: the least margin only ever adds margin. `least-margin.test.ts`, the
 * demo and the test of the five processes run on a deployment's figure.
 */
export const NO_LEAST_MARGIN = { leastMargin: 0n } as const

export async function startWorld(
  options: StackOptions &
    Pick<LocalChainOptions, 'basePx' | 'leastMargin' | 'sidePositions' | 'creditCeiling'> & {
      /**
       * The chain as the services reach it: by default as it is. A test hands in one whose node answers
       * a service otherwise, such as one that is behind (`lagging`). The test's own reads are of the chain.
       */
      readonly reached?: (chain: VirtualChain) => VirtualChain
    } = {},
): Promise<World> {
  const { basePx, leastMargin, sidePositions, creditCeiling, reached, ...stackOptions } = options
  const chain = await startVirtualChain({
    leastMargin: leastMargin ?? NO_LEAST_MARGIN.leastMargin,
    ...(sidePositions === undefined ? {} : { sidePositions }),
    ...(creditCeiling === undefined ? {} : { creditCeiling }),
    ...(basePx ? { basePx } : {}),
  })
  const log = memoryLogger()
  // The desk's labelled bots: every client of a test that is made with a label that says so.
  const bots = new Set<string>()
  const stack = await startStack(reached ? reached(chain) : chain, chain.scheduler, {
    bots,
    logger: log.logger,
    ...(basePx ? { startPx: basePx } : {}),
    ...stackOptions,
  })
  const operator = new Operator(stack)
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)

  const logs = async () =>
    parseEventLogs({
      abi: settlementAbi,
      logs: await chain.public.getLogs({
        address: chain.deployment.contracts.settlement,
        fromBlock: BigInt(chain.deployment.deployedAtBlock),
      }),
    })
  const hedged = (symbolId: number): bigint =>
    LPS.reduce((sum, lp) => sum + stack.simulator.venue.positionOf(lp.id, symbolId), 0n)
  const secondOf = new Map<bigint, number>()
  const blockSecond = async (blockNumber: bigint): Promise<number> => {
    let second = secondOf.get(blockNumber)
    if (second === undefined) {
      second = Number((await chain.public.getBlock({ blockNumber })).timestamp)
      secondOf.set(blockNumber, second)
    }
    return second
  }

  return {
    chain,
    stack,
    operator,
    lines: log.lines,
    at: (day, share) =>
      stack.clock.epochMs + Math.floor((day + share) * stack.clock.daySeconds * 1_000),
    during,
    goTo: async (ms) => {
      if (chain.scheduler.now() < ms) await chain.scheduler.advanceTo(ms)
    },
    client: async (label, extraUsd = 0n) => {
      const isBot = label.startsWith('bot')
      const client = new DeskClient(stack, localAccount(label), isBot ? 'bot' : 'terminal')
      if (isBot) bots.add(client.address.toLowerCase())
      await during(client.onboard(), 2_500)
      if (extraUsd > 0n) {
        const amount = extraUsd * 1_000_000n
        await during(operator.fundTeamAccount(client.address, amount), 1_500)
        await during(client.deposit(amount), 1_500)
      }
      // The client deposits through the relayer, as a front end does through the open API, which knows of the
      // deposit at once. Here the engine reads the chain's events for it, as the risk kernel has it do within half
      // a minute: the open API knows the account from then on.
      if (stack.up('engine')) {
        await during(
          stack.engine.lookForExits().catch(() => undefined),
          0,
        )
      }
      return client
    },
    badDebts: async () =>
      (await logs()).flatMap((entry) =>
        entry.eventName === 'BadDebt'
          ? [
              {
                symbolId: Number(entry.args.symbolId),
                account: entry.args.account,
                amount: entry.args.amount,
                paidByInsurance: entry.args.paidByInsurance,
                paidByDesk: entry.args.paidByDesk,
              },
            ]
          : [],
      ),
    forced: async () => {
      const found: Forced[] = []
      for (const entry of await logs()) {
        if (entry.eventName !== 'ForceReduced') continue
        found.push({
          account: entry.args.account,
          symbolId: Number(entry.args.symbolId),
          size: entry.args.size,
          price: entry.args.price,
          fee: entry.args.fee,
          atSecond: await blockSecond(entry.blockNumber),
        })
      }
      return found
    },
    takeoverCloses: async () =>
      (await logs()).flatMap((entry) =>
        entry.eventName === 'TakeoverSettled'
          ? [
              {
                symbolId: Number(entry.args.symbolId),
                isLong: entry.args.isLong,
                size: entry.args.size,
                price: entry.args.price,
                fxRate: entry.args.fxRate,
                pnl: entry.args.pnl,
              },
            ]
          : [],
      ),
    interest: async () =>
      (await logs()).flatMap((entry) =>
        entry.eventName === 'InterestCharged'
          ? [
              {
                day: Number(entry.args.day),
                account: entry.args.account,
                symbolId: Number(entry.args.symbolId),
                amount: entry.args.amount,
                fromMargin: entry.args.fromMargin,
              },
            ]
          : [],
      ),
    takeovers: async () => (await logs()).filter((entry) => entry.eventName === 'TakenOver').length,
    shortOf: async (client, symbolId, band) => {
      const [position, terms] = await Promise.all([
        client.position(symbolId),
        stack.reader.terms(BigInt(symbolId)),
      ])
      if (position.size === 0n) return 0n
      const range =
        band === 'today'
          ? { lowPx: terms.low, highPx: terms.high }
          : { lowPx: terms.nextLow, highPx: terms.nextHigh }
      const size = position.size > 0n ? position.size : -position.size
      const needs = adverseLossUsd(
        position.size > 0n ? 'long' : 'short',
        size,
        position.entryPrice,
        range,
        terms.fxFloor,
      )
      return needs - position.margin
    },
    hedged,
    booksBalance: async () => {
      for (const instrument of INSTRUMENTS) {
        const clientNet = await stack.reader.clientNet(BigInt(instrument.id))
        if (!stack.engine.books.balances(instrument.id, clientNet, hedged(instrument.id)))
          return false
      }
      return true
    },
    stop: async () => {
      stack.stop()
      await chain.stop()
    },
  }
}

/** An amount of collateral in whole dollars, rounded to the nearest. The risk document quotes such figures. */
export const dollars = (amount: bigint): bigint => (amount + 500_000n) / 1_000_000n

/**
 * The same chain, but the connection of one service answers that service's reads of the latest block
 * from an older block while `lag.block` is set: as a node that is behind does, or the public endpoint
 * that a read falls back to. Its events and its transactions are as they are. Every start of the
 * service gets such a connection.
 */
export function lagging(
  chain: VirtualChain,
  who: string,
  lag: { readonly block: bigint | undefined },
): VirtualChain {
  return {
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name !== who) return own
      const inner = own.public
      const request = async ({ method, params }: { method: string; params?: unknown }) => {
        const list = params as [{ to?: string }, string] | undefined
        // The desk reads the contracts in one call of the multicall contract, at the latest block.
        if (
          lag.block !== undefined &&
          method === 'eth_call' &&
          list?.[0]?.to?.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase() &&
          list[1] === 'latest'
        ) {
          return inner.request({ method, params: [list[0], toHex(lag.block)] } as never)
        }
        return inner.request({ method, params } as never)
      }
      return {
        ...own,
        public: createPublicClient({
          chain: chain.chain,
          transport: custom({ request }),
          pollingInterval: 100,
        }),
      }
    },
  }
}

/**
 * The same chain, but the connection of one service answers every question for events with an empty list
 * while `empty.now` is set: as a node of the events that is behind, or that sheds load, may. Its reads and
 * its transactions are as they are. Every start of the service gets such a connection.
 */
export function withoutEvents(
  chain: VirtualChain,
  who: string,
  empty: { readonly now: boolean },
): VirtualChain {
  return {
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name !== who) return own
      const inner = own.public
      const request = async ({ method, params }: { method: string; params?: unknown }) => {
        if (empty.now && method === 'eth_getLogs') return []
        return inner.request({ method, params } as never)
      }
      return {
        ...own,
        public: createPublicClient({
          chain: chain.chain,
          transport: custom({ request }),
          pollingInterval: 100,
        }),
      }
    },
  }
}

/**
 * Fills one side of a symbol's budget at full leverage with labelled bot accounts: each
 * takes what one account may, and the last takes what is left, down to the lot. One account
 * may use a fifth of the budget, and a stock position is held to that share against the
 * scenario from the far end of the day's band as well, which leaves it fewer lots: the first
 * account finds how many, and each after it starts from there. It ends when one more lot is
 * refused because the budget is full.
 * @param lot The units of one order step: a board lot for a stock.
 * @returns What the contract counts as used on that side, and the budget.
 */
export async function fillCap(
  world: World,
  bots: readonly DeskClient[],
  symbolId: number,
  isBuy: boolean,
  lot: bigint,
): Promise<{ readonly used: bigint; readonly budget: bigint; readonly units: bigint }> {
  const { reader } = world.stack
  const side = isBuy ? 'long' : 'short'
  const used = (): Promise<bigint> => reader.budgetUsed(BigInt(symbolId), side)
  /** Orders `lots` lots, or the most below that which still fits. Returns the lots filled. */
  const take = async (bot: DeskClient, lots: bigint): Promise<bigint> => {
    for (let wanted = lots; wanted > 0n; wanted -= 1n) {
      const result = await world.during(
        bot.order({ symbolId, isBuy, size: wanted * lot, slippageBps: 60n }),
        2_000,
      )
      if (result.status === 'filled') return wanted
      if (result.reason !== 'BUDGET_FULL') {
        throw new Error(`an order to fill the cap was rejected: ${result.reason}, ${result.detail}`)
      }
    }
    return 0n
  }

  const [first, ...others] = bots
  if (!first) throw new Error('no account to fill the cap with')
  const { budget, accountBudget } = await reader.terms(BigInt(symbolId))
  const before = await used()
  if ((await take(first, 1n)) !== 1n) throw new Error('not even one lot fits')
  // What one lot uses of the budget, as the contract counts it: what the side uses more than before.
  const perLot = (await used()) - before
  // What one account may hold: a fifth of the budget at the side's prices, or less where its share is held
  // against the far end of the band.
  const mine = 1n + (await take(first, accountBudget / perLot - 1n))
  let units = mine * lot
  let took = mine
  for (const bot of others) {
    const left = (budget - (await used())) / perLot
    took = 0n
    if (left === 0n) break
    took = await take(bot, left < mine ? left : mine)
    units += took * lot
  }
  // The last account took all its share and there is room still: a refusal of that account's own share would
  // look like a full budget below. The accounts must not run out.
  if (took === mine && (budget - (await used())) / perLot > 0n) {
    throw new Error(
      `${bots.length} accounts are not enough to fill the cap: give the test more of them`,
    )
  }
  // Full: one more lot does not fit, for whoever asks.
  const last = bots[bots.length - 1] ?? first
  const more = await world.during(
    last.order({ symbolId, isBuy, size: lot, slippageBps: 60n }),
    2_000,
  )
  if (more.status === 'filled') throw new Error('the cap was not full: one more lot fitted')
  if (more.reason !== 'BUDGET_FULL') {
    throw new Error(`the last lot was refused for another reason: ${more.reason}`)
  }
  return { used: await used(), budget, units }
}
