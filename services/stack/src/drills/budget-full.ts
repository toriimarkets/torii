import { ApiError, hashPermit, passesByItself, type Order, type Wire } from '@desk/sdk'
import { keccak256, toHex, type Address } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import type { OrderResult } from '@desk/engine'
import { domainOf, type ConfigView, type RemoteDesk, type SymbolsView } from '../api/remote.ts'
import { NODE_COST } from '../api/visitors.ts'

/**
 * The budget-full drill, as a client of the open API.
 *
 * Labelled bot accounts buy one stock at full leverage, a board lot at a time, until the
 * desk refuses: the budget of the symbol's side is full. The refusal says what leverage
 * would still fit, and the same order with that much more margin is then accepted. At the
 * end every bot closes what it opened, so that the budget is free again.
 *
 * The desk takes the bots' orders up to the whole of what it may ask its node in ten minutes, and its services' own
 * work comes out of the same count. So before each order of a bot the drill waits until the count leaves room for it
 * below the line from which the desk refuses a visitor's order that reduces, with room for the desk's own work as
 * well: the drill never makes the desk refuse a visitor's way out, and a sale that has to wait for room waits until
 * the oldest requests leave the ten minutes. A refusal of a sale is said, never thrown, and `budgetFullSellBack` sells
 * later what a bot still holds.
 *
 * The bots are the team's own accounts. Their fills are counted apart and are in no client
 * number.
 */
export interface BudgetFullOptions {
  readonly desk: RemoteDesk
  readonly bots: readonly PrivateKeyAccount[]
  /** The stock to fill. Default: the one whose budget a board lot uses most of. */
  readonly symbolId?: number
  /** Says what happens, a line at a time. */
  readonly say: (line: string) => void
  readonly sleep?: (ms: number) => Promise<void>
  /** How long the drill waits for room, or for the stock to open, before it gives an order up. Default: 12 minutes. */
  readonly waitForRoomMs?: number
}

/** Shares a bot still holds because it could not sell them back, and why. */
export interface LeftOver {
  readonly address: Address
  readonly shares: bigint
  readonly why: string
}

export interface BudgetFullOutcome {
  readonly symbolId: number
  /** Board lots the bots bought before the budget was full. */
  readonly lots: number
  /** What the desk said when the budget was full. Null: it never was, with these bots. */
  readonly refusal: {
    readonly detail: string
    readonly maxLeverageX100: bigint | null
    readonly minMarginBps: bigint | null
  } | null
  /** Whether the same order with more margin was accepted. */
  readonly acceptedWithMoreMargin: boolean
  /** Shares the bots sold back at the end. */
  readonly closed: bigint
  /** What the bots still hold because a sale was refused: empty when everything was sold back. */
  readonly left: readonly LeftOver[]
  /**
   * Why the drill did not start: the desk had no room for a position of each bot among the positions it holds at
   * once. Null: it started.
   */
  readonly notStarted: string | null
}

const LOT = 100n
const ORIGIN = keccak256(toHex('drill: budget full'))
/** Nintendo, the dearest stock of the twelve: a board lot of it uses the most budget. */
const DEAREST = '7974'
/**
 * What the desk's own work may ask its node, beside a bot's order, without reaching the line at which a visitor's
 * order that reduces is refused: a turn of the day asks some fifty requests within seconds.
 */
const DESK_OWN_MARGIN = 40
/** How often the drill looks again while it waits for room, or for the stock to open. */
const LOOK_EVERY_MS = 15_000
/** What the operator runs to sell back what the bots still hold. */
const SELL_BACK = '`pnpm drill budget-full --sell-back`'
const TWELVE_MINUTES = 720_000

type Stock = Wire<SymbolsView>['symbols'][number]

/** A wait in whole minutes, in words. */
const minutesOf = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes === 1 ? 'a minute' : `${minutes} minutes`
}

/** The words of an error, whatever was thrown. */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** How the drill trades: a bot's order, signed and sent, and the wait before one. */
interface Trading {
  readonly send: (
    bot: PrivateKeyAccount,
    isBuy: boolean,
    size: bigint,
    margin: bigint | 'full',
    reduceOnly: boolean,
  ) => Promise<Wire<OrderResult>>
  /**
   * Waits until the desk's count of its node leaves room for one more order of a bot, and, for one that opens, until
   * the stock takes new positions. False if that did not come within the drill's wait.
   */
  readonly ready: (toOpen: boolean) => Promise<boolean>
  readonly sleep: (ms: number) => Promise<void>
  readonly waitMs: number
}

function tradingOf(
  desk: RemoteDesk,
  config: ConfigView,
  symbol: Stock,
  say: (line: string) => void,
  sleep: (ms: number) => Promise<void>,
  waitMs: number,
): Trading {
  /** The API limits requests by the caller's address. One that came too soon is sent again a second later. */
  const paced = async <T>(ask: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await ask()
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 429 || attempt >= 20) throw error
        await sleep(1_100)
      }
    }
  }
  let nonce = BigInt(Date.now()) * 1_000n
  /** The least margin a long needs right now, and a little more: the price moves between asking and filling. */
  const fullLeverage = async (): Promise<bigint> => {
    const now = (await paced(() => desk.symbols())).symbols.find((one) => one.id === symbol.id)
    return BigInt(now?.minMarginBps?.long ?? '0') + 30n
  }

  /**
   * One order of a bot, signed and sent. A refusal for a passing reason is tried again.
   * @param margin Basis points of notional, or `'full'` for the least the margin rule allows at that moment.
   */
  const send = async (
    bot: PrivateKeyAccount,
    isBuy: boolean,
    size: bigint,
    margin: bigint | 'full',
    reduceOnly: boolean,
  ): Promise<Wire<OrderResult>> => {
    let least = 0n
    for (let attempt = 0; ; attempt += 1) {
      const wanted = margin === 'full' ? await fullLeverage() : margin
      const marginBps = wanted > least ? wanted : least
      const { quotes } = await paced(() => desk.quotes(symbol.id, size))
      const quote = quotes.find((one) => one.quote.size === size)?.quote
      const shown = isBuy ? quote?.ask : quote?.bid
      if (!shown) throw new Error(`the desk shows no price for ${size} of ${symbol.name}`)
      const order: Order = {
        trader: bot.address,
        symbolId: BigInt(symbol.id),
        isBuy,
        size,
        worstPrice: isBuy ? (shown * 10_100n) / 10_000n : (shown * 9_900n) / 10_000n,
        marginBps,
        reduceOnly,
        expiry: BigInt(Math.floor((Date.now() + config.orderValidityMs) / 1_000) + 1),
        nonce: (nonce += 1n),
        originId: ORIGIN,
      }
      const result = await paced(() => desk.signAndSend(order, bot, config))
      if (result.status !== 'rejected' || attempt >= 4) return result
      // The price moved, and with it the least margin: the desk says what it is now.
      if (result.reason === 'MARGIN_INSUFFICIENT' && result.minMarginBps !== undefined) {
        least = BigInt(result.minMarginBps) + 20n
        continue
      }
      // What passes by itself is sent again, as the walk-through's own orders are: a count that is about
      // to start, or under way, holds an opening back for some seconds.
      if (!passesByItself(result)) return result
      await sleep(1_500)
    }
  }

  /** Why the next order must wait, or null if it may go now. Asks the desk nothing that its node is asked for. */
  const whyWait = async (toOpen: boolean): Promise<string | null> => {
    if (toOpen) {
      const now = (await paced(() => desk.symbols())).symbols.find((one) => one.id === symbol.id)
      if (!now?.opening.open) {
        return `${symbol.name} takes no new position right now: ${now?.opening.why ?? ''}`
      }
    }
    const { node } = await paced(() => desk.status())
    // A desk that says nothing of its node holds a bot's order to nothing but its own pace.
    if (!node) return null
    const used = node.used + node.underWay
    if (used + NODE_COST.order + DESK_OWN_MARGIN <= node.exitsAt) return null
    return `The desk has asked its node for ${used} of the ${node.budget} requests it may in ${node.overMinutes} minutes, and takes a visitor's order that reduces up to ${node.exitsAt}`
  }

  const ready = async (toOpen: boolean): Promise<boolean> => {
    let waited = 0
    let told: string | null = null
    for (;;) {
      const why = await whyWait(toOpen)
      if (why === null) {
        if (told !== null) say('  The drill goes on.')
        return true
      }
      if (waited >= waitMs) return false
      // Said once for each reason: the count's figure moves while the drill waits, and is no news.
      if (told?.slice(0, 40) !== why.slice(0, 40)) {
        say(`  ${why}: the drill waits.`)
        told = why
      }
      await sleep(LOOK_EVERY_MS)
      waited += LOOK_EVERY_MS
    }
  }
  return { send, ready, sleep, waitMs }
}

/** The stock the drill trades: the one named, or the dearest. */
async function stockOf(desk: RemoteDesk, symbolId: number | undefined): Promise<Stock> {
  const listed = (await desk.symbols()).symbols
  const symbol =
    listed.find((one) => one.id === symbolId) ??
    listed.find((one) => one.code === DEAREST) ??
    listed.find((one) => one.kind === 'stock')
  if (!symbol) throw new Error('the desk lists no stock')
  return symbol
}

/**
 * Sells back what each bot holds, a bot at a time: a reduce-only order of all of it once the node has room, sent again
 * while it is refused for a reason that passes, within the drill's wait, and said, not thrown, when it is refused for
 * any other.
 */
async function sellBack(
  bots: readonly PrivateKeyAccount[],
  held: ReadonlyMap<string, bigint>,
  trading: Trading,
  say: (line: string) => void,
): Promise<{ closed: bigint; left: LeftOver[] }> {
  let closed = 0n
  const left: LeftOver[] = []
  for (const bot of bots) {
    let rest = held.get(bot.address) ?? 0n
    if (rest <= 0n) continue
    let why = ''
    let waited = 0
    await trading.sleep(1_500)
    while (rest > 0n) {
      if (!(await trading.ready(false))) {
        why = `the desk's node had no room for it for ${minutesOf(trading.waitMs)}`
        break
      }
      let passes: boolean
      try {
        const result = await trading.send(bot, false, rest, 0n, true)
        if (result.status === 'filled') {
          const sold = result.fills.reduce((sum, fill) => sum + BigInt(fill.size), 0n)
          closed += sold
          rest -= sold
          if (rest === 0n) break
          why = result.rest?.detail ?? 'part of the order was not filled'
          passes = result.rest === undefined || passesByItself(result.rest)
        } else {
          why = result.detail
          passes = passesByItself(result)
        }
      } catch (error) {
        why = messageOf(error)
        // An answer of 429 passes too. Anything else is said, and the bot keeps what it holds.
        passes = error instanceof ApiError && error.status === 429
      }
      if (!passes || waited >= trading.waitMs) break
      await trading.sleep(LOOK_EVERY_MS)
      waited += LOOK_EVERY_MS
    }
    if (rest > 0n) {
      left.push({ address: bot.address, shares: rest, why })
      say(`  ${bot.address.slice(0, 8)} could not sell its ${rest} shares back: ${why}`)
    }
  }
  return { closed, left }
}

/** The last line of a sale back: everything sold, or what is still held and how to sell it. */
function soldBack(closed: bigint, left: readonly LeftOver[], symbol: Stock): string {
  if (left.length === 0) return `The bots sold ${closed} shares back. The budget is free again.`
  const still = left.reduce((sum, one) => sum + one.shares, 0n)
  const who = left.length === 1 ? 'One bot still holds' : `${left.length} bots still hold`
  return `The bots sold ${closed} shares back. ${who} ${still} shares of ${symbol.name}: ${SELL_BACK} sells them once the stock trades and the node has room.`
}

const realSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

export async function budgetFullDrill(options: BudgetFullOptions): Promise<BudgetFullOutcome> {
  const { desk, bots, say } = options
  const sleep = options.sleep ?? realSleep
  const config = await desk.config()
  const symbol = await stockOf(desk, options.symbolId)
  if (!symbol.opening.open) {
    throw new Error(`${symbol.name} cannot be opened right now: ${symbol.opening.why ?? ''}`)
  }
  // A drill that opens positions does not start while the desk lacks room for them: the positions it holds at once
  // count the bots' as well, and none is kept for them.
  const { positions } = await desk.status()
  if (positions && positions.atOnce - positions.standing < bots.length) {
    const notStarted = `The desk holds ${String(positions.standing)} of the ${String(positions.atOnce)} positions it holds at once, and this drill may open ${String(bots.length)}: it does not start.`
    say(notStarted)
    return {
      symbolId: symbol.id,
      lots: 0,
      refusal: null,
      acceptedWithMoreMargin: false,
      closed: 0n,
      left: [],
      notStarted,
    }
  }
  say(`Drill: ${bots.length} labelled bot accounts fill the budget of ${symbol.name}.`)
  const trading = tradingOf(
    desk,
    config,
    symbol,
    say,
    sleep,
    options.waitForRoomMs ?? TWELVE_MINUTES,
  )
  const { send, ready } = trading

  // Every bot has the faucet's grant in the vault before it trades.
  for (const bot of bots) await onboard(desk, config, bot, sleep)

  let lots = 0
  let refusal: BudgetFullOutcome['refusal'] = null
  let acceptedWithMoreMargin = false
  let stopped = false
  const bought = new Map<string, bigint>()
  for (const bot of bots) {
    let mine = 0n
    for (;;) {
      if (!(await ready(true))) {
        say(
          `For ${minutesOf(trading.waitMs)} the desk had no room for another order, or ${symbol.name} took no new position: the drill stops buying.`,
        )
        stopped = true
        break
      }
      let result: Wire<OrderResult>
      try {
        result = await send(bot, true, LOT, 'full', false)
      } catch (error) {
        say(`  ${bot.address.slice(0, 8)} stops after ${mine} shares: ${messageOf(error)}`)
        break
      }
      if (result.status === 'filled') {
        mine += LOT
        lots += 1
        bought.set(bot.address, mine)
        continue
      }
      if (result.reason !== 'BUDGET_FULL') {
        // Out of collateral, or something that did not pass: this bot is done.
        say(`  ${bot.address.slice(0, 8)} stops after ${mine} shares: ${result.detail}`)
        break
      }
      if (mine > 0n) {
        // Its own share of the budget is used: one account may use a fifth of it.
        say(
          `  ${bot.address.slice(0, 8)} holds ${mine} shares and has used its share of the budget.`,
        )
        break
      }
      // A bot that holds nothing is refused: the budget of the symbol's side is full.
      refusal = {
        detail: result.detail,
        maxLeverageX100:
          result.maxLeverageX100 === undefined ? null : BigInt(result.maxLeverageX100),
        minMarginBps: result.minMarginBps === undefined ? null : BigInt(result.minMarginBps),
      }
      say(`The budget is full after ${lots} board lots. The desk says: "${result.detail}"`)
      if (refusal.minMarginBps !== null) {
        const margin = refusal.minMarginBps + 20n
        let why =
          "the desk had no room for it, or the stock took no new position, within the drill's wait"
        if (await ready(true)) {
          try {
            const more = await send(bot, true, LOT, margin, false)
            acceptedWithMoreMargin = more.status === 'filled'
            why = more.status === 'filled' ? '' : more.detail
          } catch (error) {
            why = messageOf(error)
          }
        }
        if (acceptedWithMoreMargin) {
          bought.set(bot.address, LOT)
          say(`The same order with margin of ${margin} basis points is accepted.`)
        } else {
          say(`The same order with more margin is refused too: ${why}`)
        }
      }
      break
    }
    if (refusal || stopped) break
  }
  if (!refusal && !stopped) {
    say(`The budget was not full after ${lots} board lots: the bots ran out first.`)
  }

  // Each bot sells back what it bought.
  const { closed, left } = await sellBack(bots, bought, trading, say)
  say(soldBack(closed, left, symbol))
  return {
    symbolId: symbol.id,
    lots,
    refusal,
    acceptedWithMoreMargin,
    closed,
    left,
    notStarted: null,
  }
}

export interface SellBackOptions {
  readonly desk: RemoteDesk
  readonly bots: readonly PrivateKeyAccount[]
  /** The stock to sell back. Default: the one the drill fills. */
  readonly symbolId?: number
  readonly say: (line: string) => void
  readonly sleep?: (ms: number) => Promise<void>
  /** How long a sale waits for room at the desk's node. Default: 12 minutes. */
  readonly waitForRoomMs?: number
}

/**
 * Sells back what the bots hold of the drill's stock, as the open API shows their accounts: what a drill could not sell
 * at its end. A bot that is short is said, and left as it is.
 */
export async function budgetFullSellBack(
  options: SellBackOptions,
): Promise<{ symbolId: number; closed: bigint; left: readonly LeftOver[] }> {
  const { desk, bots, say } = options
  const sleep = options.sleep ?? realSleep
  const config = await desk.config()
  const symbol = await stockOf(desk, options.symbolId)
  const held = new Map<string, bigint>()
  for (const bot of bots) {
    const view = await desk.account(bot.address)
    const size = BigInt(view.positions.find((one) => one.symbolId === symbol.id)?.size ?? '0')
    if (size > 0n) held.set(bot.address, size)
    if (size < 0n) {
      say(`  ${bot.address.slice(0, 8)} is short ${-size} shares of ${symbol.name}: left as it is.`)
    }
  }
  if (held.size === 0) {
    say(`No bot holds ${symbol.name}: there is nothing to sell back.`)
    return { symbolId: symbol.id, closed: 0n, left: [] }
  }
  say(`${held.size} labelled bot accounts sell back what they hold of ${symbol.name}.`)
  const trading = tradingOf(
    desk,
    config,
    symbol,
    say,
    sleep,
    options.waitForRoomMs ?? TWELVE_MINUTES,
  )
  const { closed, left } = await sellBack(bots, held, trading, say)
  say(soldBack(closed, left, symbol))
  return { symbolId: symbol.id, closed, left }
}

/** Takes the faucet's grant if the account has not had it, and deposits whatever the wallet holds. */
async function onboard(
  desk: RemoteDesk,
  config: ConfigView,
  bot: PrivateKeyAccount,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  let account = await desk.account(bot.address)
  if (!account.faucetClaimed) {
    // The faucet is limited by the caller's address. A refusal for asking too often is waited out.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await desk.faucet(bot.address)
        break
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 429 || attempt >= 10) throw error
        await sleep(31_000)
      }
    }
    await sleep(500)
    account = await desk.account(bot.address)
  }
  const wallet = BigInt(account.wallet)
  if (wallet === 0n) return
  const deadline = BigInt(Math.floor(Date.now() / 1_000) + 600)
  const signature = await bot.sign({
    hash: hashPermit(domainOf(config, 'collateral'), {
      owner: bot.address,
      spender: config.contracts.vault,
      value: wallet,
      nonce: BigInt(account.permitNonce),
      deadline,
    }),
  })
  await desk.deposit({ owner: bot.address, amount: wallet, deadline, signature })
}
