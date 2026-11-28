import type { FillReport, OrderResult } from '@desk/engine'
import { localAccount, type VirtualChain } from '@desk/localchain'
import {
  clockAt,
  daySchedule,
  INSTRUMENTS,
  marginShortUsd,
  scenarioPrices,
  topUpUsd,
  type DaySchedule,
} from '@desk/params'
import { hashFill, hashOrder, PATH, settlementAbi, type Fill, type Order } from '@desk/sdk'
import { marginTermsOf } from '@desk/risk'
import { limitLockDrill } from '@desk/sim'
import { decodeFunctionData, keccak256, parseEventLogs, toHex, type Address, type Hex } from 'viem'
import { DeskClient } from '../client.ts'
import { Operator } from '../operator.ts'
import type { Stack } from '../stack.ts'
import { whileTimePasses } from '../time.ts'
import { count, leverage, percent, short, usd, yenOf } from './format.ts'

/** What the demo writes: a headline per step, and lines under it. */
export interface Printer {
  readonly step: (number: number, title: string) => void
  readonly line: (text: string) => void
}

/** What a run of the demo came to, for a test and for the closing summary. */
export interface DemoResult {
  readonly transactions: readonly {
    readonly step: number
    readonly what: string
    readonly hash: Hex
    readonly reverted: boolean
  }[]
  /** Bad debt of the limit-lock drill, and of everything else. */
  readonly badDebtUsd: bigint
  readonly badDebtElsewhereUsd: bigint
  readonly singleSymbolBudgetUsd: bigint
  /** Every position the desk reduced without its client, with the simulated day it did so on. */
  readonly forcedReductions: readonly ForcedReduction[]
  readonly capitalBefore: bigint
  readonly capitalAfter: bigint
  readonly insuranceBefore: bigint
  readonly insuranceAfter: bigint
  readonly booksBalance: boolean
  readonly daysSimulated: number
}

/** A reduction the desk made without the client, as the chain recorded it. */
export interface ForcedReduction {
  /** Whether the position's side stood over its budget. If not: its margin no longer reached. */
  readonly forBudget: boolean
  readonly who: string
  readonly symbolId: number
  readonly size: bigint
  readonly price: bigint
  readonly lossUsd: bigint
  readonly feeUsd: bigint
  readonly day: number
}

const FX = 1
const INDEX = 2
const TOYOTA = 3
const SONY = 4
const SOFTBANK = 8
const HEAVY = 10
const STOCKS_OF_THE_DEMO = [TOYOTA, SONY, SOFTBANK, HEAVY]
const PATH_NAME: Record<number, string> = {
  [PATH.internalOffset]: 'internal offset',
  [PATH.firmQuote]: 'firm quote',
  [PATH.inventoryBuffer]: 'inventory buffer',
  [PATH.hedgeFirst]: 'hedge-first',
}
const nameOf = (symbolId: number): string =>
  INSTRUMENTS.find((instrument) => instrument.id === symbolId)?.name ?? '?'
const abs = (value: bigint): bigint => (value < 0n ? -value : value)
const closeOf = (schedule: DaySchedule): number =>
  schedule.phases.find((window) => window.phase === 'afternoon')?.endMs ?? schedule.preCloseStartMs

/**
 * The demo path: every part of the desk shown once, on a local chain, in virtual time.
 * Prices are simulated, the collateral is a test token, and the accounts that fill a
 * budget are labelled bots of the team's.
 */
export async function runDemo(
  chain: VirtualChain,
  stack: Stack,
  print: Printer,
): Promise<DemoResult> {
  const { scheduler } = chain
  const { reader, engine, simulator, clock } = stack
  const transactions: { step: number; what: string; hash: Hex; reverted: boolean }[] = []
  let step = 0
  const begin = (title: string): void => {
    step += 1
    const state = clockAt(scheduler.now(), clock)
    print.step(step, `${title}   [SIM day ${state.day}, ${state.jstText} JST, ${state.phase}]`)
  }
  const during = <T>(work: Promise<T>, ms = 2_500): Promise<T> =>
    whileTimePasses(scheduler, work, ms)
  const at = (day: number, share: number): number =>
    clock.epochMs + Math.floor((day + share) * clock.daySeconds * 1_000)
  const note = (what: string, hash: Hex, reverted = false): void => {
    transactions.push({ step, what, hash, reverted })
  }
  const say = (result: OrderResult, who: string, what: string): FillReport[] => {
    if (result.status === 'rejected') {
      print.line(`${who}: ${what} -> REJECTED ${result.reason}. ${result.detail}`)
      return []
    }
    for (const fill of result.fills) {
      const hedge = fill.hedge
        ? `hedged ${count(fill.hedge.size)} at ${yenOf(fill.hedge.avgPx)} (${fill.hedge.venues.join(', ')})`
        : "on the desk's own book"
      print.line(
        `${who}: ${what} -> filled ${count(fill.size)} at ${yenOf(fill.price)}, ${PATH_NAME[fill.path] ?? fill.path}, ${hedge}. tx ${short(fill.txHash)}`,
      )
      note(`${who}: ${what}`, fill.txHash)
    }
    return [...result.fills]
  }
  /** An order the rest of the demo rests on. If the desk refuses it, the demo stops there and says so. */
  const mustFill = (result: OrderResult, who: string, what: string): FillReport[] => {
    const fills = say(result, who, what)
    if (fills.length === 0) {
      const why = result.status === 'rejected' ? `: ${result.reason}, ${result.detail}` : ''
      throw new Error(`the demo cannot go on: ${who}: ${what} was not filled${why}`)
    }
    return fills
  }

  const capitalBefore = (await stack.recon.capital()).total
  const insuranceBefore = await reader.insuranceFund()
  const alice = new DeskClient(stack, localAccount('demo: alice'))
  const bob = new DeskClient(stack, localAccount('demo: bob'))
  // A position carries at least 1,000 of margin, so 5,000 from the faucet is five positions at most. The
  // last drill has a client of its own.
  const carol = new DeskClient(stack, localAccount('demo: carol'))
  const operator = new Operator(stack)
  const people = new Map<string, { name: string; client: DeskClient }>([
    [alice.address.toLowerCase(), { name: 'Alice', client: alice }],
    [bob.address.toLowerCase(), { name: 'Bob', client: bob }],
    [carol.address.toLowerCase(), { name: 'Carol', client: carol }],
  ])
  const whoIs = (account: Address): string =>
    people.get(account.toLowerCase())?.name ?? 'someone else'

  const settlementEvents = async () =>
    parseEventLogs({
      abi: settlementAbi,
      logs: await chain.public.getLogs({
        address: chain.deployment.contracts.settlement,
        fromBlock: BigInt(chain.deployment.deployedAtBlock),
      }),
    })
  /** Every stock position of the demo's accounts, by owner and symbol. */
  const stockPositions = async (): Promise<Map<string, { size: bigint; margin: bigint }>> => {
    const held = new Map<string, { size: bigint; margin: bigint }>()
    for (const { name, client } of people.values()) {
      for (const symbolId of STOCKS_OF_THE_DEMO) {
        const { size, margin } = await client.position(symbolId)
        if (size !== 0n) held.set(`${name}:${symbolId}`, { size, margin })
      }
    }
    return held
  }
  const forcedReductions: ForcedReduction[] = []
  /** The forced reductions the chain has recorded since this was last asked. */
  const newForcedReductions = async (): Promise<ForcedReduction[]> => {
    const all: ForcedReduction[] = []
    for (const event of await settlementEvents()) {
      if (event.eventName !== 'ForceReduced') continue
      const block = await chain.public.getBlock({ blockNumber: event.blockNumber })
      // Which rule the desk reduced by is in the call that carried the reduction.
      const sent = await chain.public.getTransaction({ hash: event.transactionHash })
      const call = decodeFunctionData({ abi: settlementAbi, data: sent.input })
      all.push({
        forBudget: call.functionName === 'reduceForBudget',
        who: whoIs(event.args.account),
        symbolId: Number(event.args.symbolId),
        size: event.args.size,
        price: event.args.price,
        lossUsd: event.args.realizedPnl < 0n ? -event.args.realizedPnl : 0n,
        feeUsd: event.args.fee,
        day: clockAt(Number(block.timestamp) * 1_000, clock).day,
      })
    }
    const fresh = all.slice(forcedReductions.length)
    forcedReductions.push(...fresh)
    return fresh
  }
  /**
   * Says what the desk reduced at a close, and what it left alone. A reduction of Alice's or
   * Bob's gets a line of its own. The bots' are added up.
   */
  const sayReductions = async (
    reduced: readonly ForcedReduction[],
    held: ReadonlyMap<string, { size: bigint; margin: bigint }>,
  ): Promise<void> => {
    // What the bots lost to each of the two rules, by symbol.
    const botShares = new Map<string, { accounts: number; shares: bigint }>()
    for (const one of reduced) {
      const before = held.get(`${one.who}:${one.symbolId}`)
      if (one.who.startsWith('Bot') || !before) {
        const key = `${one.symbolId}:${one.forBudget ? 'budget' : 'margin'}`
        const sum = botShares.get(key) ?? { accounts: 0, shares: 0n }
        botShares.set(key, { accounts: sum.accounts + 1, shares: sum.shares + one.size })
        continue
      }
      const terms = await reader.terms(BigInt(one.symbolId))
      const isLong = before.size > 0n
      const whose = `${one.who}'s ${isLong ? 'long' : 'short'} of ${abs(before.size)} ${nameOf(one.symbolId)}`
      print.line(
        one.forBudget
          ? `${whose} was on a side that stood over its budget. The desk closed ${one.size} of it at ${yenOf(one.price)}, the hedge first, its share of what the side was over: no fee.`
          : `${whose} would not have reached tomorrow's ${isLong ? `lower limit of ${yenOf(terms.nextLow)}` : `upper limit of ${yenOf(terms.nextHigh)}`} with the margin it had. The desk closed ${one.size} of it at ${yenOf(one.price)}, the hedge first: loss ${usd(one.lossUsd)}, fee ${usd(one.feeUsd)}.`,
      )
    }
    for (const [key, sum] of botShares) {
      const [symbolId, why] = key.split(':')
      const name = nameOf(Number(symbolId))
      print.line(
        why === 'budget'
          ? `The side of ${name} that the bots had filled stood over its budget once it was counted against tomorrow's scenario. Its accounts had 75 s to add margin. Then the desk reduced ${sum.accounts} of the bot accounts by ${sum.shares} ${name} in all, each by its share and without a fee.`
          : `${sum.accounts} of the bot accounts were reduced by ${sum.shares} ${name} in all, because their margin would not have reached tomorrow's limit.`,
      )
    }
    const untouched = [...held]
      .filter(([key]) => !key.startsWith('Bot'))
      .filter(([key]) => !reduced.some((one) => `${one.who}:${one.symbolId}` === key))
      .map(([key, { size }]) => {
        const [name, symbolId] = key.split(':')
        return `${name}'s ${abs(size)} ${nameOf(Number(symbolId))} ${size > 0n ? 'long' : 'short'}`
      })
    if (untouched.length > 0) {
      print.line(`Left alone, because the margin reaches: ${untouched.join(', ')}.`)
    }
  }

  // ---------------------------------------------------------------- 1
  begin('Faucet, session key, deposit: the client pays no gas')
  for (const client of [alice, bob, carol]) {
    const { faucet, deposit } = await during(client.onboard(), 3_000)
    note('faucet', faucet.hash)
    note('deposit with permit', deposit.hash)
  }
  const session = await during(
    alice.startSession(localAccount('demo: session key of alice'), 60_000_000_000n),
    1_500,
  )
  note('register session key', session.hash)
  print.line(
    `Alice, Bob and Carol each took 5,000.00 of test collateral from the faucet and deposited it with a permit.`,
  )
  print.line(
    `A position carries margin of at least ${usd((await reader.terms(BigInt(FX))).minMargin)}, whatever its size: a small order posts that, and 5,000.00 opens five positions at most.`,
  )
  print.line(
    `Alice signed once for a session key. Her wallet holds ${await chain.public.getBalance({ address: alice.address })} wei of ETH. tx ${short(session.hash)}`,
  )
  await scheduler.advanceTo(at(0, 0.06) + 400)

  // ---------------------------------------------------------------- 2
  begin('Buy USD/JPY: an instant path')
  say(
    await during(alice.order({ symbolId: FX, isBuy: true, size: 5_000n })),
    'Alice',
    'buy 5,000 USD/JPY',
  )
  const ownFx = engine.inventory.sizeOf(FX)
  print.line(
    `The desk took the other side after a fixed 50 ms, at the hedgeable price of that moment. It is ${ownFx < 0n ? 'short' : 'long'} ${count(abs(ownFx))} USD/JPY on its own book now, inside its cap of 100,000, and hedges that within 30 s.`,
  )

  // ---------------------------------------------------------------- 3
  begin('Buy 300 Toyota Motor: hedge-first')
  const [toyota] = say(
    await during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 300n })),
    'Alice',
    `buy 300 ${nameOf(TOYOTA)}`,
  )
  if (toyota?.hedge) {
    print.line(
      `The order was locked onchain first: the most margin its fill could need was set aside, and nothing of Alice's could make the fill fail after that. Then the hedge: ${toyota.hedge.size} at ${yenOf(toyota.hedge.avgPx)}. Then Alice's fill: ${yenOf(toyota.price)}. No hedge, no fill.`,
    )
  }
  const position = await alice.position(TOYOTA)
  const terms = await reader.terms(BigInt(TOYOTA))
  print.line(
    `Margin ${usd(position.margin)} on ${usd(position.notional)} of notional. Band of the day ${yenOf(terms.low)} to ${yenOf(terms.high)}: the margin reaches its far end at the worst FX rate of the day.`,
  )
  mustFill(
    await during(carol.order({ symbolId: SONY, isBuy: false, size: 300n })),
    'Carol',
    `sell 300 ${nameOf(SONY)} short at full leverage`,
  )
  const carolsShort = await carol.position(SONY)
  print.line(
    `Carol's margin ${usd(carolsShort.margin)}: it reaches the upper limit of the day, ${yenOf((await reader.terms(BigInt(SONY))).high)}, and little further.`,
  )

  // ---------------------------------------------------------------- 4
  begin('Buy 20 Sony Group: the inventory buffer, then an internal offset')
  say(
    await during(alice.order({ symbolId: SONY, isBuy: true, size: 20n })),
    'Alice',
    `buy 20 ${nameOf(SONY)}`,
  )
  print.line(
    `Under one board lot: no order went to a provider. The desk is short ${-engine.inventory.sizeOf(SONY)} shares.`,
  )
  say(
    await during(bob.order({ symbolId: SONY, isBuy: false, size: 20n })),
    'Bob',
    `sell 20 ${nameOf(SONY)}`,
  )
  print.line(
    `Bob's sale took that off the desk's book: it holds ${engine.inventory.sizeOf(SONY)} now, and kept the spread between the two.`,
  )
  print.line(
    `Each of the two carries ${usd((await bob.position(SONY)).margin)} of margin, the least a position carries: more than the 20 shares are worth.`,
  )

  // ---------------------------------------------------------------- 5
  begin('Drill: one liquidity provider quotes 1.5% off for 20 s')
  const before = engine.indicate(FX, true, 50_000n) ?? 0n
  const now = scheduler.now()
  simulator.addEvent({
    kind: 'lpOutlier',
    lpId: 'LP-07',
    fromMs: now,
    toMs: now + 20_000,
    offsetBps: -150,
  })
  const during20 = engine.indicate(FX, true, 50_000n) ?? 0n
  const mark = engine.markOf(FX)
  print.line(
    `LP-07 now sells 1.5% under everyone else. The desk's price for 50,000 USD/JPY: ${yenOf(before)} before, ${yenOf(during20)} during.`,
  )
  print.line(
    `Reference price ${yenOf(mark.px ?? 0n)} from ${mark.adopted.length} sources. Dropped for being off the market: ${mark.outliers.join(', ')}. It is not traded with, and nobody is liquidated on its word.`,
  )
  await scheduler.advanceBy(21_000)

  // ---------------------------------------------------------------- 6
  begin('Drill: providers reject half of the hedge orders for 60 s')
  const rejectFrom = scheduler.now()
  simulator.addEvent({
    kind: 'hedgeReject',
    fromMs: rejectFrom,
    toMs: rejectFrom + 60_000,
    rejectRate: 0.5,
  })
  let refused = 0
  let filled = 0
  let held = 0n
  for (let attempt = 0; attempt < 10 && (refused === 0 || filled === 0); attempt += 1) {
    const isBuy = held === 0n
    const result = await during(
      bob.order({ symbolId: SOFTBANK, isBuy, size: 100n, slippageBps: 80n, reduceOnly: !isBuy }),
    )
    if (result.status === 'filled') {
      filled += 1
      held += isBuy ? 100n : -100n
    } else refused += 1
    if (result.status === 'rejected' || filled === 1)
      say(result, 'Bob', `${isBuy ? 'buy' : 'sell'} 100 ${nameOf(SOFTBANK)}`)
  }
  print.line(
    `Of ${refused + filled} orders, ${refused} got no hedge and ${filled} did. After each one, what Bob holds is what the desk holds against it: nothing is filled unhedged.`,
  )
  await scheduler.advanceTo(rejectFrom + 61_000)
  if (held !== 0n)
    await during(
      bob.order({
        symbolId: SOFTBANK,
        isBuy: false,
        size: held,
        reduceOnly: true,
        slippageBps: 80n,
      }),
    )

  // ---------------------------------------------------------------- 7
  begin('Drill: a budget fills up, and leverage steps down')
  const bots = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(
    (number) => new DeskClient(stack, localAccount(`demo: bot ${number}`), 'bot'),
  )
  bots.forEach((bot, index) => {
    people.set(bot.address.toLowerCase(), { name: `Bot ${index + 1}`, client: bot })
  })
  for (const bot of bots) {
    await during(bot.onboard(), 3_000)
    await during(operator.fundTeamAccount(bot.address, 5_000_000_000n), 1_500)
    await during(bot.deposit(5_000_000_000n), 1_500)
  }
  // Eight bots sell 600 shares short each: one account's share of the budget is held against the scenario from
  // the far end of the day's band, and at full leverage that is six board lots. The ninth takes what leaves
  // room for about 250 more, by the count of the risk kernel. That count is the stricter one: it has the cost
  // of closing in it.
  const budgetOf = async (): Promise<{ used: bigint; budget: bigint }> => ({
    used: (await stack.kernel.budgets()).figures.bySymbol.get(TOYOTA)?.up.single ?? 0n,
    budget: (await reader.terms(BigInt(TOYOTA))).budget,
  })
  for (const bot of bots.slice(0, 8)) {
    const result = await during(
      bot.order({ symbolId: TOYOTA, isBuy: false, size: 600n, slippageBps: 60n }),
    )
    if (result.status === 'rejected') say(result, 'Bot', `sell 600 ${nameOf(TOYOTA)} short`)
  }
  const afterEight = await budgetOf()
  const perLot = afterEight.used / 48n
  const lots =
    perLot > 0n ? (afterEight.budget - afterEight.used - (perLot * 5n) / 2n) / perLot : 0n
  const ninth = bots[8]
  if (lots > 0n && ninth) {
    await during(
      ninth.order({ symbolId: TOYOTA, isBuy: false, size: lots * 100n, slippageBps: 60n }),
    )
  }
  const crowded = await budgetOf()
  print.line(
    `Nine labelled bot accounts of the team are short ${nameOf(TOYOTA)}. No public statistic counts them. The risk kernel holds ${usd(crowded.used)} of that side's budget of ${usd(crowded.budget)} against their positions.`,
  )
  const full = await during(
    bob.order({ symbolId: TOYOTA, isBuy: false, size: 300n, slippageBps: 60n }),
  )
  say(full, 'Bob', `sell 300 ${nameOf(TOYOTA)} short at full leverage`)
  if (full.status !== 'rejected' || full.minMarginBps === undefined) {
    throw new Error(
      'the demo cannot go on: the budget was to be full, with a lower leverage on offer',
    )
  }
  {
    print.line(
      `The desk does not just say no. ${leverage(full.maxLeverageX100 ?? 0n)} is a margin of ${percent(full.minMarginBps)} for this order, and Bob sends it again with that.`,
    )
    mustFill(
      await during(
        bob.order({
          symbolId: TOYOTA,
          isBuy: false,
          size: 300n,
          slippageBps: 60n,
          marginBps: full.minMarginBps + 40n,
        }),
      ),
      'Bob',
      `sell 300 ${nameOf(TOYOTA)} short with that margin`,
    )
  }

  // ---------------------------------------------------------------- 8
  begin('Drill: the risk kernel is down')
  stack.kernel.stop()
  say(
    await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }), 1_500),
    'Bob',
    'buy 2,000 USD/JPY',
  )
  const reverted = await during(settleWithoutTheKernel(chain, stack, bob), 1_500)
  note('settle signed by the desk alone', reverted.hash, true)
  print.line(
    `The desk's key alone signs a fill and sends it: the contract refuses with ${reverted.refusal}. Reverted tx ${short(reverted.hash)}`,
  )
  await during(stack.kernel.start(), 1_500)
  say(
    await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n })),
    'Bob',
    'buy 2,000 USD/JPY, kernel back',
  )

  // ---------------------------------------------------------------- 9
  const firstDay = daySchedule(0, clock)
  await scheduler.advanceTo(firstDay.preCloseStartMs + 3_000)
  begin("Before the close: every stock position is checked against tomorrow's band")
  const heldAtFirstClose = await stockPositions()
  const sony = await reader.terms(BigInt(SONY))
  print.line(
    `Five minutes before the close the kernel announces tomorrow's band onchain, from a provisional close. ${nameOf(SONY)}: ${yenOf(sony.nextLow)} to ${yenOf(sony.nextHigh)}, after ${yenOf(sony.low)} to ${yenOf(sony.high)} today. From here every side is counted against tomorrow's scenario. It announces again a minute and a half before the close, and once more just before it.`,
  )
  await scheduler.advanceTo(closeOf(firstDay) + 2_000)
  await sayReductions(await newForcedReductions(), heldAtFirstClose)
  print.line(
    `So an overnight gap of a whole limit finds every position with margin left. The price of that: a position at full leverage shrinks on a day that goes against it, unless margin is added before the close.`,
  )

  // ---------------------------------------------------------------- 10
  await scheduler.advanceTo(at(0, 0.75))
  begin('Night: a stock position can be closed, not opened')
  say(
    await during(bob.order({ symbolId: SOFTBANK, isBuy: true, size: 100n })),
    'Bob',
    `buy 100 ${nameOf(SOFTBANK)}`,
  )
  say(
    await during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 100n,
        reduceOnly: true,
        slippageBps: 120n,
      }),
    ),
    'Alice',
    `sell 100 ${nameOf(TOYOTA)} of her 300`,
  )
  say(
    await during(alice.order({ symbolId: INDEX, isBuy: true, size: 1n })),
    'Alice',
    `buy 1 ${nameOf(INDEX)}`,
  )

  // ---------------------------------------------------------------- 11
  await scheduler.advanceTo(at(1, 0) + 20_000)
  begin('The day turns: bands are set from the closes, and the statement of day 0 is posted')
  const report = stack.recon.reportOf(0)
  if (report) {
    print.line(
      `Statement of day 0: capital ${usd(report.capital.total)} (vault ${usd(report.capital.inVault)}, providers ${usd(report.capital.atProviders)}, owed to clients ${usd(report.capital.owedToClients)}). Hash ${short(report.reportHash)}`,
    )
    for (const line of report.symbols.filter(
      (symbol) => symbol.clientNet !== 0n || symbol.hedgeNet !== 0n,
    )) {
      const coverage =
        line.clientNet === 0n
          ? 'n/a'
          : `${(Number((line.hedgeNet * 10_000n) / line.clientNet) / 100).toFixed(2)}%`
      print.line(
        `  ${nameOf(Number(line.symbolId)).padEnd(34)} clients ${count(line.clientNet).padStart(7)}   hedged ${count(line.hedgeNet).padStart(7)}   desk's own ${count(line.deskInventory).padStart(5)}   coverage ${coverage}`,
      )
    }
  }
  print.line(
    `Nothing new could be opened until both were onchain. A missed statement stops new positions at the next day's start.`,
  )
  const night = stack.engine.financing.charges.filter((charge) => charge.day === 1)
  const hers = night.find(
    (charge) => charge.account === alice.address && charge.symbolId === TOYOTA,
  )
  if (hers) {
    const all = night.reduce((sum, charge) => sum + charge.amount, 0n)
    print.line(
      `Overnight interest on the ${night.length} positions carried through the night: ${usd(all)} in all, signed by the desk and the risk kernel like a fill. Alice paid ${usd(hers.amount)} on her 200 ${nameOf(TOYOTA)}. There is no overnight risk fee.`,
    )
  }

  // ---------------------------------------------------------------- 12
  const secondDay = daySchedule(1, clock)
  // A minute and a half before the close the band is announced again, from the price of that moment.
  await scheduler.advanceTo(closeOf(secondDay) - 87_000)
  begin('Before the next close: added margin keeps a position whole')
  const heldAtSecondClose = await stockPositions()
  let toppedUp = 0
  for (const symbolId of STOCKS_OF_THE_DEMO) {
    const position = await alice.position(symbolId)
    if (position.size === 0n) continue
    const symbolTerms = await reader.terms(BigInt(symbolId))
    const isLong = position.size > 0n
    const size = abs(position.size)
    // The same rule the web app offers a top-up by: what the margin lacks, and room for the
    // provisional close to move another 2% before the last announcement, in whole tens.
    const lacking = marginShortUsd(
      isLong ? 'long' : 'short',
      size,
      position.entryPrice,
      position.margin,
      marginTermsOf(symbolTerms),
    )
    if (lacking.short === 0n) continue
    const amount = topUpUsd(lacking, size, symbolTerms.fxFloor)
    const added = await during(alice.addMargin(symbolId, amount), 1_500)
    note('margin added with the session key', added.hash)
    toppedUp += 1
    print.line(
      `Alice's ${isLong ? 'long' : 'short'} of ${size} ${nameOf(symbolId)} would not reach tomorrow's ${isLong ? 'lower' : 'upper'} limit of ${yenOf(lacking.limitPx)}: its margin is ${usd(lacking.short)} short. She adds ${usd(amount)} from her free collateral, signed by her session key. tx ${short(added.hash)}`,
    )
  }
  if (toppedUp === 0) print.line("Each of Alice's positions reaches tomorrow's band as it is.")
  await scheduler.advanceTo(closeOf(secondDay) + 2_000)
  const reducedAtSecondClose = await newForcedReductions()
  if (!reducedAtSecondClose.some((one) => one.who === 'Alice')) {
    print.line('At the close the desk reduced nothing of hers.')
  }
  await sayReductions(reducedAtSecondClose, heldAtSecondClose)

  // ---------------------------------------------------------------- 13
  const base = simulator.market.dayOf(HEAVY, 1).closePx
  simulator.addEvent({
    kind: 'scriptedDay',
    symbolId: HEAVY,
    day: 2,
    waypoints: [{ at: 0, px: base }],
    quiet: true,
  })
  // Day 1 goes on as it is. Day 2 is flat, days 3 and 4 are locked, day 5 opens with the gap.
  const flatBase = simulator.market.dayOf(HEAVY, 2).closePx
  for (const event of limitLockDrill(simulator.market, HEAVY, 3, 'up')) simulator.addEvent(event)
  await scheduler.advanceTo(at(2, 0.1))
  begin('Drill: a stock locks at its upper limit for two days and gaps on the third')
  // Four hundred shares: at full leverage the margin rule asks more of them than the least margin of a position.
  mustFill(
    await during(carol.order({ symbolId: HEAVY, isBuy: false, size: 400n })),
    'Carol',
    `sell 400 ${nameOf(HEAVY)} short at full leverage`,
  )
  const shortPosition = await carol.position(HEAVY)
  print.line(
    `Carol's margin ${usd(shortPosition.margin)}. Budget her short counts: ${usd(shortPosition.usage)}, the loss beyond margin and the cost of closing if the stock went to ${yenOf(scenarioPrices(flatBase, 'narrow', 'tick').single.up)}.`,
  )

  await scheduler.advanceTo(at(3, 0.05))
  const locked = await reader.terms(BigInt(HEAVY))
  print.line(
    `SIM day 3: locked at the upper limit ${yenOf(locked.high)}, nobody sells. The kernel froze the stock onchain. Carol's margin still reaches the limit: no takeover, no bad debt.`,
  )

  await scheduler.advanceTo(at(4, 0.05))
  const book = await reader.takeoverBook(BigInt(HEAVY), false)
  const debts = async (ofTheDrill = true): Promise<bigint[]> =>
    (await settlementEvents()).flatMap((event) =>
      event.eventName === 'BadDebt' && (Number(event.args.symbolId) === HEAVY) === ofTheDrill
        ? [event.args.amount]
        : [],
    )
  const afterTakeover = await debts()
  print.line(
    `SIM day 4: locked again at ${yenOf((await reader.terms(BigInt(HEAVY))).high)}. Carol's short was taken over at the limit price: she lost her margin of ${usd(shortPosition.margin)} and no more. The desk carries ${book.size} short. Bad debt booked at once: ${usd(afterTakeover[0] ?? 0n)}, paid by the insurance fund.`,
  )

  await scheduler.advanceTo(at(5, 0.05))
  const all = await debts()
  const badDebtUsd = all.reduce((sum, amount) => sum + amount, 0n)
  print.line(
    `SIM day 5: the limit is four times as wide on that side and the stock opens at ${yenOf(simulator.market.dayOf(HEAVY, 5).openPx)}. The desk bought the 400 back and closed the takeover book. Bad debt of that: ${usd(all[1] ?? 0n)}.`,
  )
  print.line(
    `Whole scenario: ${usd(badDebtUsd)} of bad debt, against ${usd(shortPosition.usage)} counted when the short was opened and a budget of ${usd(locked.budget)} for that side.`,
  )
  const reopened = await during(operator.reopen(HEAVY), 130_000)
  note('timelock: schedule the reopening', reopened.scheduled.hash)
  note('timelock: execute the reopening', reopened.executed.hash)
  print.line(
    `The stock stayed frozen until a person reopened it through the timelock, ${reopened.delaySeconds} s after asking. tx ${short(reopened.executed.hash)}`,
  )

  // ---------------------------------------------------------------- the end
  await scheduler.advanceBy(40_000)
  await newForcedReductions()
  const badDebtElsewhereUsd = (await debts(false)).reduce((sum, amount) => sum + amount, 0n)
  const capitalAfter = (await stack.recon.capital()).total
  const insuranceAfter = await reader.insuranceFund()
  let booksBalance = true
  for (const instrument of INSTRUMENTS) {
    const clientNet = await reader.clientNet(BigInt(instrument.id))
    const hedge = engine.books.hedgeTotal(instrument.id)
    booksBalance &&= engine.books.balances(instrument.id, clientNet, hedge)
  }
  return {
    transactions,
    badDebtUsd,
    badDebtElsewhereUsd,
    singleSymbolBudgetUsd: locked.budget,
    forcedReductions,
    capitalBefore,
    capitalAfter,
    insuranceBefore,
    insuranceAfter,
    booksBalance,
    daysSimulated: clockAt(scheduler.now(), clock).day + 1,
  }
}

/**
 * What a compromised engine would try: a fill of a real order, signed by the desk's key and
 * carrying the desk's signature again where the risk kernel's belongs. Sent although the
 * dry run says no, so that the refusal is on the chain.
 */
async function settleWithoutTheKernel(
  chain: VirtualChain,
  stack: Stack,
  client: DeskClient,
): Promise<{ hash: Hex; refusal: string }> {
  const { domains, calls, relayer, scheduler, engine } = stack
  const nowSeconds = BigInt(Math.floor(scheduler.now() / 1_000))
  const price = engine.indicate(FX, true, 2_000n) ?? 0n
  const order: Order = {
    trader: client.address,
    symbolId: BigInt(FX),
    isBuy: true,
    size: 2_000n,
    worstPrice: price + 1_000n,
    marginBps: 400n,
    reduceOnly: false,
    expiry: nowSeconds + 2n,
    nonce: BigInt(scheduler.now()),
    originId: keccak256(toHex('drill')),
  }
  const orderHash = hashOrder(domains.settlement, order)
  const clientSig = await client.account.sign({ hash: orderHash })
  const fill: Fill = {
    orderHash,
    price,
    size: 2_000n,
    fxRate: price,
    path: PATH.hedgeFirst,
    hedgeRef: keccak256(toHex('no hedge at all')),
    issuedAt: nowSeconds,
    deadline: nowSeconds + 30n,
  }
  const deskSig = await chain.operators.deskSigner.sign({
    hash: hashFill(domains.settlement, fill),
  })
  const settle = calls.settle(order, clientSig, fill, deskSig, deskSig)
  const refusal = await relayer.submit(settle).then(
    () => 'nothing',
    (error: unknown) =>
      (error as { refusal?: { name: string } }).refusal?.name ?? 'an unknown error',
  )
  const sent = await relayer.submit({ ...settle, force: true })
  const outcome = await sent.wait()
  return { hash: outcome.hash, refusal }
}
