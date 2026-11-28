import type { FillReport, OrderResult } from '@desk/engine'
import {
  hashFill,
  hashOrder,
  passesByItself,
  PATH,
  WouldRevertError,
  type deskCalls,
  type Fill,
  type Order,
  type TxSender,
  type Wire,
} from '@desk/sdk'
import type { SimEvent } from '@desk/sim'
import { keccak256, toHex, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { RemoteClient, type RemoteOrder } from './api/remote-client.ts'
import { domainOf, type ConfigView, type RemoteDesk, type SymbolView } from './api/remote.ts'
import { count, percent, usd, yenOf } from './demo/format.ts'
import { budgetFullDrill } from './drills/budget-full.ts'

/**
 * The walk-through: the demo path against a desk that is running, through its open API.
 *
 * `pnpm demo` plays thirteen steps on a chain of its own, in simulated time. A chain that
 * others use cannot be moved forward in time, so this plays the steps that fit inside one
 * simulated day, in real time, and gives the place where each transaction can be looked
 * at. The day's turn, the statement of the day and the limit lock are shown by the desk
 * itself, on its calendar of drills.
 *
 * Whoever trades here is a labelled bot account of the team. No public number counts them.
 */

/** The steps, by the names a caller leaves them out with. */
export const WALK_STEPS = [
  'onboard',
  'instant',
  'hedge-first',
  'buffer',
  'lp-outlier',
  'hedge-reject',
  'budget-full',
  'alone',
  'statement',
  'night',
  'close',
] as const
export type WalkStep = (typeof WALK_STEPS)[number]

/** What the walk-through writes: a headline for a step, and lines under it. */
export interface WalkPrinter {
  readonly step: (number: number, title: string) => void
  readonly line: (text: string) => void
}

/** The operator's way to the simulator: only the operator may add an event to the simulated market. */
export interface DrillStarter {
  readonly call: <T>(name: string, args: readonly unknown[]) => Promise<T>
}

/** What is needed to send a fill that carries the desk's signature alone, so that the chain's refusal can be seen. */
export interface AloneOptions {
  readonly calls: ReturnType<typeof deskCalls>
  /** The desk signer's key. The fill gets no other signature. */
  readonly deskSigner: PrivateKeyAccount
  /** A key that holds gas. The relayer would refuse to send what it knows will revert. */
  readonly sender: TxSender
}

export interface WalkthroughOptions {
  readonly desk: RemoteDesk
  /** Two labelled bot accounts, as two clients. */
  readonly first: PrivateKeyAccount
  readonly second: PrivateKeyAccount
  /**
   * The other labelled bot accounts. Filling a budget takes all of them and the two above:
   * one account may use a fifth of a budget, and by the kernel's count a little less. With
   * fewer than six others that step is left out.
   */
  readonly bots: readonly PrivateKeyAccount[]
  /** Without it the two drills that are events of the market are left out. */
  readonly simulator?: DrillStarter
  /** Without it the step that sends a fill with one signature is left out. */
  readonly alone?: AloneOptions
  /** Where a transaction can be looked at. */
  readonly link: (hash: string) => string
  readonly print: WalkPrinter
  readonly leaveOut?: readonly WalkStep[]
  /** Also waits for the simulated evening, and shows that a stock can then be closed and not opened. */
  readonly night?: boolean
  readonly sleep?: (ms: number) => Promise<void>
}

export interface WalkthroughResult {
  /** Every step, with why it was left out if it was. */
  readonly steps: readonly {
    readonly name: WalkStep
    readonly ran: boolean
    readonly why?: string
  }[]
  readonly transactions: readonly {
    readonly step: WalkStep
    readonly what: string
    readonly hash: Hex
    readonly reverted: boolean
  }[]
}

const PATH_NAME: Record<number, string> = {
  [PATH.internalOffset]: 'internal offset',
  [PATH.firmQuote]: 'firm quote',
  [PATH.inventoryBuffer]: 'inventory buffer',
  [PATH.hedgeFirst]: 'hedge-first',
}
const abs = (value: bigint): bigint => (value < 0n ? -value : value)
/** A price that is on no tick, such as the one at which a margin is used up, to a tenth of a yen. */
const toTenth = (px: bigint): bigint => ((px + 500n) / 1_000n) * 1_000n
/** The stocks the walk-through trades, by their codes. */
const TOYOTA = '7203'
const SONY = '6758'
const SOFTBANK = '9984'
/** What a session key of the walk-through may sign for: 250,000 of collateral an order. */
const SESSION_CAP = 250_000n * 1_000_000n

export async function runWalkthrough(options: WalkthroughOptions): Promise<WalkthroughResult> {
  const { desk, print, link } = options
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }))
  const config = await desk.config()
  const first = new RemoteClient(desk, config, options.first, { sleep })
  const second = new RemoteClient(desk, config, options.second, { sleep })
  const steps: { name: WalkStep; ran: boolean; why?: string }[] = []
  const transactions: { step: WalkStep; what: string; hash: Hex; reverted: boolean }[] = []
  let number = 0
  let current: WalkStep = 'onboard'

  const listed = async (): Promise<Wire<SymbolView>[]> => [...(await desk.symbols()).symbols]
  const find = async (
    by: (symbol: Wire<SymbolView>) => boolean,
  ): Promise<Wire<SymbolView> | undefined> => (await listed()).find(by)
  const stock = (code: string) => find((symbol) => symbol.code === code)
  const pair = () => find((symbol) => symbol.kind === 'fx')

  /** Starts a step, or says why it is left out. */
  const begin = async (name: WalkStep, title: string, why?: string | null): Promise<boolean> => {
    if (options.leaveOut?.includes(name)) {
      steps.push({ name, ran: false, why: 'left out by whoever started the walk-through' })
      return false
    }
    number += 1
    current = name
    const now = await desk.symbols()
    print.step(number, `${title}   [SIM day ${now.day}, ${now.jst} JST, ${now.phase}]`)
    if (why) {
      print.line(`Left out: ${why}`)
      steps.push({ name, ran: false, why })
      return false
    }
    steps.push({ name, ran: true })
    return true
  }
  const note = (what: string, hash: Hex, reverted = false): void => {
    transactions.push({ step: current, what, hash, reverted })
  }
  const say = (result: Wire<OrderResult>, who: string, what: string): Wire<FillReport>[] => {
    if (result.status === 'rejected') {
      print.line(`${who}: ${what} -> REJECTED ${result.reason}. ${result.detail}`)
      return []
    }
    for (const fill of result.fills) {
      const hedge = fill.hedge
        ? `hedged ${count(BigInt(fill.hedge.size))} at ${yenOf(BigInt(fill.hedge.avgPx))} (${fill.hedge.venues.join(', ')})`
        : "on the desk's own book"
      print.line(
        `${who}: ${what} -> filled ${count(BigInt(fill.size))} at ${yenOf(BigInt(fill.price))}, ${PATH_NAME[fill.path] ?? String(fill.path)}, ${hedge}. tx ${link(fill.txHash)}`,
      )
      note(`${who}: ${what}`, fill.txHash)
    }
    return [...result.fills]
  }
  /**
   * An order the walk-through needs filled. The simulated market moves quickly, so now and
   * then the desk answers that the price has moved, that no provider filled the hedge, or
   * that the positions of the stock are being counted against a new scenario. Such a refusal
   * passes by itself. It is said like everything else, and the order is sent again, three
   * times at most.
   */
  const send = async (
    client: RemoteClient,
    who: string,
    what: string,
    order: RemoteOrder,
  ): Promise<Wire<FillReport>[]> => {
    for (let attempt = 0; ; attempt += 1) {
      const result = await client.order(order)
      const fills = say(result, who, attempt === 0 ? what : `${what}, again`)
      if (result.status !== 'rejected' || !passesByItself(result) || attempt >= 3) return fills
      // A count is a transaction or two: it takes longer than a price takes to move.
      await sleep(result.reason === 'CLOSE_ONLY' ? 3_000 : 1_500)
    }
  }
  /** Why a stock cannot be opened right now, or null if it can. */
  const closedFor = (symbol: Wire<SymbolView> | undefined, name: string): string | null => {
    if (!symbol) return `the desk lists no ${name}`
    return symbol.opening.open
      ? null
      : `${symbol.name} cannot be opened right now: ${symbol.opening.why ?? 'it is closed'}`
  }
  /** A position as the open API shows it, once it shows it: the chain's event takes a moment. */
  const held = async (client: RemoteClient, symbolId: number, size: bigint) => {
    for (let look = 0; look < 30; look += 1) {
      const position = await client.position(symbolId)
      if (BigInt(position?.size ?? '0') === size) return position
      await sleep(500)
    }
    return client.position(symbolId)
  }

  // ---------------------------------------------------------------- the client pays no gas
  if (await begin('onboard', 'Faucet, session key, deposit: the client pays no gas')) {
    for (const [who, client] of [
      ['Bot 1', first],
      ['Bot 2', second],
    ] as const) {
      const { faucet, deposit } = await client.onboard()
      if (faucet) note(`${who}: faucet`, faucet.txHash)
      if (deposit) note(`${who}: deposit with permit`, deposit.txHash)
      print.line(
        faucet
          ? `${who} took the faucet's grant of test collateral. tx ${link(faucet.txHash)}`
          : `${who} has had the faucet's grant before: an address is paid once.`,
      )
      print.line(
        deposit
          ? `${who} deposited ${usd(deposit.amount)} with a signed permit. tx ${link(deposit.txHash)}`
          : `${who} holds nothing in its wallet to deposit: its collateral is in the vault.`,
      )
    }
    const session = await first.startSession(SESSION_CAP)
    note('Bot 1: register session key', session.txHash)
    print.line(
      `Bot 1 signed once for a session key: an hour, up to ${usd(SESSION_CAP)} an order. That key signs its orders from here on. tx ${link(session.txHash)}`,
    )
    // The collateral can be traded on once the open API has read the deposit's block.
    for (let look = 0; look < 30; look += 1) {
      if (
        BigInt((await second.view()).available) > 0n &&
        BigInt((await first.view()).available) > 0n
      )
        break
      await sleep(500)
    }
    print.line(
      `In the vault: ${usd(BigInt((await first.view()).free))} for Bot 1 and ${usd(BigInt((await second.view()).free))} for Bot 2. The relayer sent every transaction above and paid its gas. Both are labelled bot accounts: no public number counts them.`,
    )
  }

  // ---------------------------------------------------------------- an instant path
  const fx = await pair()
  if (
    await begin(
      'instant',
      'Buy USD/JPY: an instant path',
      fx
        ? fx.opening.open
          ? null
          : `USD/JPY cannot be opened right now: ${fx.opening.why ?? ''}`
        : 'the desk lists no currency pair',
    )
  ) {
    const [fill] = await send(first, 'Bot 1', 'buy 5,000 USD/JPY', {
      symbolId: fx?.id ?? 0,
      isBuy: true,
      size: 5_000n,
    })
    if (fill && !fill.hedge) {
      print.line(
        'No order went to a provider first. The desk took the other side on its own book, at the hedgeable price after a fixed 50 ms, and hedges what it then holds within 30 s.',
      )
    } else if (fill) {
      print.line(
        'The desk covered this one before it filled: its own book takes a small order only in calm times and for an account that does not keep beating it.',
      )
    }
  }

  // ---------------------------------------------------------------- the hedge goes first
  const toyota = await stock(TOYOTA)
  if (
    await begin(
      'hedge-first',
      `Buy 300 ${toyota?.name ?? 'of a stock'}: hedge-first`,
      closedFor(toyota, 'stock 7203'),
    )
  ) {
    const symbolId = toyota?.id ?? 0
    const [fill] = await send(first, 'Bot 1', `buy 300 ${toyota?.name ?? ''}`, {
      symbolId,
      isBuy: true,
      size: 300n,
    })
    if (fill?.hedge) {
      print.line(
        `The order was locked onchain first: the most margin its fill could need was set aside, and nothing of the client's could make the fill fail after that. Then the hedge: ${count(BigInt(fill.hedge.size))} at ${yenOf(BigInt(fill.hedge.avgPx))}. Then the client's fill: ${yenOf(BigInt(fill.price))}. No hedge, no fill.`,
      )
    }
    const position = fill ? await held(first, symbolId, 300n) : null
    const band = (await stock(TOYOTA))?.band
    if (position && band && position.bankruptcyPrice !== null) {
      const bankrupt = BigInt(position.bankruptcyPrice)
      const outside = bankrupt < BigInt(band.low) || bankrupt > BigInt(band.high)
      print.line(
        `Margin ${usd(BigInt(position.margin))} on ${usd(BigInt(position.notional))} of notional. Band of the day ${yenOf(BigInt(band.low))} to ${yenOf(BigInt(band.high))}. The margin is used up at about ${yenOf(toTenth(bankrupt))}, ${outside ? 'outside' : 'INSIDE'} the band.`,
      )
    }
  }

  // ---------------------------------------------------------------- the desk's own book
  const sony = await stock(SONY)
  if (
    await begin(
      'buffer',
      `Buy 20 ${sony?.name ?? 'of a stock'}: the inventory buffer, then an internal offset`,
      closedFor(sony, 'stock 6758'),
    )
  ) {
    const symbolId = sony?.id ?? 0
    const [bought] = await send(first, 'Bot 1', `buy 20 ${sony?.name ?? ''}`, {
      symbolId,
      isBuy: true,
      size: 20n,
    })
    if (bought && !bought.hedge) {
      print.line(
        'Under one board lot: no order went to a provider. The desk is short those 20 shares on its own book.',
      )
    } else if (bought) {
      print.line(
        "The desk's own book takes a small order only in calm times, and none while a symbol is on alert. Right now it took none: even 20 shares were hedged first, at the provider that trades single shares.",
      )
    }
    const [sold] = await send(second, 'Bot 2', `sell 20 ${sony?.name ?? ''}`, {
      symbolId,
      isBuy: false,
      size: 20n,
    })
    if (sold?.path === PATH.internalOffset) {
      print.line(
        "Bot 2's sale took that off the desk's book: the two clients face each other through the desk, and the desk kept the spread between them.",
      )
    } else if (sold && !sold.hedge) {
      print.line(
        "The desk held nothing to set Bot 2's sale against, and took it on its own book: it is long those 20 shares, inside its cap, until it hedges them.",
      )
    }
  }

  // ---------------------------------------------------------------- a provider quotes off the market
  if (
    await begin(
      'lp-outlier',
      'Drill: one liquidity provider quotes 1.5% off for 20 s',
      options.simulator
        ? fx
          ? null
          : 'the desk lists no currency pair'
        : 'this run has no way to the simulator: DESK_SIMULATOR_URL and OPERATOR_TOKEN',
    )
  ) {
    const symbolId = fx?.id ?? 0
    const before = await first.shown(symbolId, true, 50_000n)
    const started = await options.simulator?.call<{ text: string; events: SimEvent[] }>(
      'sim.drill',
      ['lp-outlier', {}],
    )
    const event = started?.events[0]
    const provider = event && 'lpId' in event ? event.lpId : 'a provider'
    // The drill begins a second after it is asked for, and each service's copy of the market follows within one more.
    await sleep(3_000)
    const during = await first.shown(symbolId, true, 50_000n)
    const seen = (await desk.risk()).symbols.find((one) => one.symbolId === symbolId)
    print.line(
      `${provider} now sells 1.5% under everyone else. The desk's price for 50,000 USD/JPY: ${before === null ? 'none' : yenOf(before)} before, ${during === null ? 'none' : yenOf(during)} during.${
        before !== null && during !== null
          ? ` The market itself moved it by ${yenOf(abs(during - before))} in those seconds. Following that provider would have moved it by ${yenOf(toTenth((before * 150n) / 10_000n))}.`
          : ''
      }`,
    )
    if (seen) {
      print.line(
        `Reference price ${seen.mark === null ? 'none' : yenOf(BigInt(seen.mark))} from ${seen.adopted.length} sources. Dropped for being off the market: ${seen.outliers.join(', ') || 'none'}. It is not traded with, and nobody is liquidated on its word.`,
      )
    }
    await sleep(19_000)
  }

  // ---------------------------------------------------------------- providers reject hedges
  const softbank = await stock(SOFTBANK)
  if (
    await begin(
      'hedge-reject',
      'Drill: providers reject half of the hedge orders for 60 s',
      options.simulator
        ? closedFor(softbank, 'stock 9984')
        : 'this run has no way to the simulator: DESK_SIMULATOR_URL and OPERATOR_TOKEN',
    )
  ) {
    const symbolId = softbank?.id ?? 0
    await options.simulator?.call('sim.drill', ['hedge-reject', {}])
    const from = Date.now()
    await sleep(2_500)
    let refused = 0
    let filled = 0
    let holds = 0n
    for (let attempt = 0; attempt < 10 && (refused === 0 || filled === 0); attempt += 1) {
      const isBuy = holds === 0n
      const result = await second.order({
        symbolId,
        isBuy,
        size: 100n,
        slippageBps: 80n,
        reduceOnly: !isBuy,
      })
      if (result.status === 'filled') {
        filled += 1
        holds += isBuy ? 100n : -100n
      } else refused += 1
      const what = `${isBuy ? 'buy' : 'sell'} 100 ${softbank?.name ?? ''}`
      // The first fill and every refusal get a line. The other fills are counted.
      if (result.status === 'rejected' || filled === 1) say(result, 'Bot 2', what)
      else for (const fill of result.fills) note(`Bot 2: ${what}`, fill.txHash)
      await sleep(1_000)
    }
    print.line(
      `Of ${refused + filled} orders, ${refused} got no hedge and ${filled} did. An order whose hedge is rejected is refused: nothing is filled unhedged.`,
    )
    // The rest of the walk-through needs hedges again.
    const left = 62_000 - (Date.now() - from)
    if (left > 0) await sleep(left)
    if (holds !== 0n) {
      await send(second, 'Bot 2', `sell ${count(holds)} ${softbank?.name ?? ''} back`, {
        symbolId,
        isBuy: false,
        size: holds,
        reduceOnly: true,
        slippageBps: 80n,
      })
    }
  }

  // ---------------------------------------------------------------- a budget fills up
  if (
    await begin(
      'budget-full',
      'Drill: a budget fills up, and leverage steps down',
      options.bots.length < 6
        ? 'filling a budget takes eight labelled bot accounts: six besides the two that trade here'
        : closedFor(toyota, 'stock'),
    )
  ) {
    const outcome = await budgetFullDrill({
      desk,
      // The two accounts of the walk-through come last: they hold other positions by now.
      bots: [...options.bots, options.first, options.second],
      say: (line) => {
        print.line(line)
      },
      sleep,
    })
    if (!outcome.refusal && outcome.notStarted === null) {
      print.line('The budget did not fill with these accounts.')
    }
  }

  // ---------------------------------------------------------------- one signature is not enough
  if (
    await begin(
      'alone',
      "A fill with the desk's signature alone: the contract refuses it",
      options.alone
        ? fx
          ? null
          : 'the desk lists no currency pair'
        : "this run has no key with gas to send it, or not the desk signer's key",
    )
  ) {
    const outcome = options.alone
      ? await settleAlone(options.alone, config, second, fx?.id ?? 0)
      : null
    if (outcome) {
      note('settle signed by the desk alone', outcome.hash, true)
      print.line(
        `The desk's key signs a fill of 2,000 USD/JPY and its signature is sent twice, once where the risk kernel's belongs. The contract refuses with ${outcome.refusal}. Reverted tx ${link(outcome.hash)}`,
      )
      print.line(
        'Two keys in two processes must agree on every fill. Stopping the risk kernel therefore stops every fill, and nothing the engine does alone can settle.',
      )
    }
  }

  // ---------------------------------------------------------------- the statement of the day
  if (await begin('statement', 'The daily statement, and how far the hedges cover the clients')) {
    const recon = await desk.recon()
    if (!recon.report) {
      print.line(
        'No statement is onchain yet: the first one is posted when simulated day 0 has ended.',
      )
    } else {
      const { report } = recon
      print.line(
        `The statement of simulated day ${report.day} is onchain${recon.txHash ? `: tx ${link(recon.txHash)}` : ''}. Its hash is ${report.reportHash}. ${report.statementLines} lines of the providers' statements were held against the desk's records${report.checked ? '' : ", but the desk's records could not be read"}.`,
      )
      const covered = recon.coverage.filter((one) => one.coverageBps !== null)
      const shares = covered.map((one) => percent(BigInt(one.coverageBps ?? '0')))
      print.line(
        covered.length === 0
          ? 'No client held a position when that day ended: there was nothing to cover.'
          : covered.length === 1
            ? `Clients held a position in one symbol when that day ended, and the hedges covered ${shares[0] ?? ''} of it.`
            : `Clients held positions in ${covered.length} symbols when that day ended. The hedges covered ${shares.join(', ')} of them.`,
      )
      print.line(
        recon.breaks.length === 0
          ? "No difference stands between the chain, the desk's books and the providers' accounts."
          : `${recon.breaks.length} differences stand, and nothing new opens in their symbols.`,
      )
    }
  }

  // ---------------------------------------------------------------- the night
  if (options.night) {
    const nightOf = async (): Promise<Wire<SymbolView> | undefined> => stock(TOYOTA)
    let symbol = await nightOf()
    const position = symbol ? await first.position(symbol.id) : null
    const why = !symbol
      ? 'the desk lists no stock 7203'
      : !position || BigInt(position.size) === 0n
        ? 'Bot 1 holds no position in the stock to close at night'
        : null
    if (why === null) {
      // The evening comes nineteen minutes after the morning's open, and lasts eleven. In the minute
      // between the close and the evening a stock is paused: nothing is filled then, not even a close.
      const isNight = async (): Promise<boolean> => {
        const { phase } = await desk.symbols()
        return phase === 'night' || phase === 'lateNight'
      }
      for (let look = 0; look < 1_300 && !(await isNight()); look += 1) await sleep(1_000)
      symbol = await nightOf()
    }
    if (await begin('night', 'Night: a stock position can be closed, not opened', why)) {
      const symbolId = symbol?.id ?? 0
      say(
        await first.order({ symbolId, isBuy: true, size: 100n }),
        'Bot 1',
        `buy 100 ${symbol?.name ?? ''} more`,
      )
      await send(first, 'Bot 1', `sell 100 ${symbol?.name ?? ''}`, {
        symbolId,
        isBuy: false,
        size: 100n,
        reduceOnly: true,
        slippageBps: 150n,
      })
      print.line(
        "At night one provider makes the only price, wider than the day's. The contract itself lets a stock position only shrink outside the day session: nobody has to switch that on.",
      )
    }
  } else {
    steps.push({
      name: 'night',
      ran: false,
      why: 'only with --night: it waits for the simulated evening',
    })
  }

  // ---------------------------------------------------------------- leave nothing behind
  if (await begin('close', 'The two accounts close what they hold')) {
    let closed = 0
    for (const [who, client] of [
      ['Bot 1', first],
      ['Bot 2', second],
    ] as const) {
      // What the chain has taken shows a moment after the fill.
      await sleep(1_500)
      for (const position of (await client.view()).positions) {
        const size = BigInt(position.size)
        if (size === 0n) continue
        const name = (await find((symbol) => symbol.id === position.symbolId))?.name ?? ''
        const fills = await send(
          client,
          who,
          `${size < 0n ? 'buy back' : 'sell'} ${count(abs(size))} ${name}`,
          {
            symbolId: position.symbolId,
            isBuy: size < 0n,
            size: abs(size),
            reduceOnly: true,
            slippageBps: 150n,
          },
        )
        closed += fills.length
      }
    }
    if (closed === 0) print.line('Neither account holds anything.')
  }

  return { steps, transactions }
}

/**
 * Sends a fill of an order with the desk's signature in both places: where the desk's
 * belongs and where the risk kernel's does. A dry run says what the contract would answer.
 * The transaction is then sent all the same, so that the refusal is on the chain.
 */
export async function settleAlone(
  options: AloneOptions,
  config: ConfigView,
  client: RemoteClient,
  symbolId: number,
): Promise<{ hash: Hex; refusal: string } | null> {
  const { calls, deskSigner, sender } = options
  const domain = domainOf(config, 'settlement')
  const price = await client.shown(symbolId, true, 2_000n)
  if (price === null) return null
  const nowSeconds = BigInt(Math.floor(Date.now() / 1_000))
  const order: Order = {
    trader: client.address,
    symbolId: BigInt(symbolId),
    isBuy: true,
    size: 2_000n,
    worstPrice: price + 1_000n,
    marginBps: 400n,
    reduceOnly: false,
    expiry: nowSeconds + 60n,
    nonce: BigInt(Date.now()),
    originId: keccak256(toHex('drill')),
  }
  const orderHash = hashOrder(domain, order)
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
  const deskSig = await deskSigner.sign({ hash: hashFill(domain, fill) })
  const settle = calls.settle(order, clientSig, fill, deskSig, deskSig)
  let refusal: string
  try {
    await sender.send(settle)
    // The contract took a fill with one signature. That must never happen: say so loudly.
    return { hash: '0x', refusal: 'NOTHING: the contract accepted it' }
  } catch (error) {
    if (!(error instanceof WouldRevertError)) throw error
    refusal = error.refusal?.name ?? 'an unknown error'
  }
  const sent = await sender.send({ ...settle, force: true })
  const outcome = await sent.wait()
  return { hash: outcome.hash, refusal }
}
