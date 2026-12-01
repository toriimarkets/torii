import { ApiError } from '@desk/sdk/client'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAccountView, useHere, useQuotes } from '../api/hooks.ts'
import { InfoTip } from '../components/InfoTip.tsx'
import { PriceChart } from '../components/PriceChart.tsx'
import { Receipt } from '../components/Receipt.tsx'
import { SymbolList } from '../components/SymbolList.tsx'
import { Ticket, type Step, type TicketOrder, type TicketPick } from '../components/Ticket.tsx'
import { TradePanels, type InFlight } from '../components/TradePanels.tsx'
import { stepOf } from '../first-steps.ts'
import { percent, price, usd } from '../format.ts'
import { largestSize } from '../largest.ts'
import { APP_NAME } from '../name.ts'
import { nowOf } from '../now.ts'
import { minutesToOpen, stocksShut } from '../opens.ts'
import { phaseName } from '../phase-names.ts'
import { widerWhy } from '../spread.ts'
import type { ConfigView, OrderResult, PositionView, SymbolsView, Wire } from '../types.ts'
import {
  declare,
  forgetSession,
  loadSession,
  placeOrder,
  setLevels,
  startSession,
  takeBackLevels,
  type Session,
} from '../wallet/session.ts'
import { useGetTestUsdc } from '../wallet/test-usdc.ts'
import { Plain, problemOf } from '../wallet/problems.ts'
import { LOCAL_DESK, useWallet } from '../wallet/wallet.tsx'

const FX = 1
/** What a symbol's level says to a client: that it is near its daily limit, or locked at it. Below that, nothing. */
const AT_THE_LIMIT: Readonly<Partial<Record<number, string>>> = {
  2: 'Near its limit',
  3: 'Locked at its limit',
}

const abs = (value: bigint): bigint => (value < 0n ? -value : value)

/**
 * The Trade page, as an exchange's: the symbol's bar with its last price and the day's change; the symbols on the left,
 * the chart in the middle as large as the screen allows, the ticket on the right, and under the chart the account's
 * positions, orders and history. On a phone the page follows a trade from the top: the symbol, its chart, the ticket
 * with the two prices, the positions, and the rest; Buy and Sell stay at the foot of the screen until the ticket's own
 * button is on it. A visitor who has never traded is shown the four steps of a first trade above it all.
 */
export function Trade(props: {
  readonly config: ConfigView
  readonly symbols: Wire<SymbolsView>
  /** The symbol on the page, and what choosing another one does. */
  readonly chosen: number
  readonly onChoose: (symbolId: number) => void
}) {
  const { config, symbols } = props
  const wallet = useWallet()
  const queryClient = useQueryClient()
  const symbol = symbols.symbols.find((one) => one.id === props.chosen) ?? symbols.symbols[0]
  const [size, setSize] = useState<bigint | null>(null)
  const [pick, setPick] = useState<TicketPick | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [busy, setBusy] = useState(false)
  /** The order on its way: the account is asked for more often meanwhile, and the Orders tab shows it. */
  const [inFlight, setInFlight] = useState<InFlight | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [last, setLast] = useState<{
    result: Wire<OrderResult>
    isBuy: boolean
    symbolId: number
    size: bigint
  } | null>(null)
  /** The base of the simulated day of the symbol on the chart: what the day's change is counted from. */
  const [day, setDay] = useState<{ readonly symbolId: number; readonly base: bigint } | null>(null)
  /** Whether the ticket's button is on the screen: the phone's Buy and Sell give way to it then. */
  const [action, setAction] = useState<HTMLElement | null>(null)
  const [actionInView, setActionInView] = useState(false)
  const ticketBox = useRef<HTMLElement>(null)

  const account = useAccountView(wallet.address, inFlight !== null)
  const testUsdc = useGetTestUsdc(config)
  const quotes = useQuotes(symbol?.id ?? 3, size)
  const here = useHere()

  // A wallet that comes back finds the session this tab still holds.
  useEffect(() => {
    setSession(wallet.address ? loadSession(wallet.address) : null)
    setProblem(null)
  }, [wallet.address])

  useEffect(() => {
    if (!action) return
    const watch = new IntersectionObserver((entries) => {
      setActionInView(entries.some((entry) => entry.isIntersecting))
    })
    watch.observe(action)
    return () => {
      watch.disconnect()
    }
  }, [action])

  const onSize = useCallback((next: bigint | null) => {
    setSize(next)
  }, [])
  const onBase = useCallback((symbolId: number, base: bigint) => {
    setDay({ symbolId, base })
  }, [])

  if (!symbol) return <p className="empty">The desk lists no symbol.</p>

  const quoted = quotes.data?.quotes.find(({ quote }) => quote.size === size)?.quote
  // The two prices on the ticket are the signed quote for its size, or for the smallest size until that is known.
  const first = quoted ?? quotes.data?.quotes[0]?.quote
  const shownBid = first ? (first.bid > 0n ? first.bid : null) : nullable(symbol.bid)
  const shownAsk = first ? (first.ask > 0n ? first.ask : null) : nullable(symbol.ask)
  const funded = account.data ? BigInt(account.data.free) + BigInt(account.data.locked) > 0n : false
  const opens = here.data?.opens !== false
  // Before its first position an account declares that its owner is not a U.S. person and not in the United States.
  // From the United States nothing opens and no declaration is taken: what reduces a position is taken.
  const declares = opens && account.data?.declaredAtMs === null
  // Each on the ticket's one button: the wallet, its network, the collateral before the session (the desk registers a
  // session key only for a wallet that has had the faucet's grant or holds a deposit), and the session, whose one
  // signature of the wallet's also covers the declaration.
  const step: Step = stepOf({
    connected: wallet.address !== undefined,
    walletChainId: wallet.chainId,
    deskChainId: config.chainId,
    read: account.data !== undefined,
    funded,
    session: session !== null,
    declares,
  })

  /** Does what stands between the visitor and an order. Whatever fails is said in a sentence. */
  const act = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setProblem(null)
    try {
      await work()
    } catch (error) {
      setProblem(problemOf(error))
    } finally {
      setBusy(false)
      await queryClient.invalidateQueries({ queryKey: ['account'] })
    }
  }

  const onStep = (): void => {
    if (step === 'connect') {
      // On a local chain a browser without a wallet takes the tab's own test wallet. Anywhere else the wallet's connect
      // shows where to find a wallet if the browser has none.
      if (!wallet.hasBrowserWallet && LOCAL_DESK && config.chainId === 31_337) wallet.connectLocal()
      else wallet.connect()
      return
    }
    if (step === 'start') {
      void act(async () => {
        // One signature of the wallet's: the session. Its key then signs the declaration, as it signs orders.
        const started = session ?? (await startSession(wallet, config))
        setSession(started)
        if (declares) await declare(started, config)
      })
      return
    }
    if (step === 'network') {
      void act(async () => {
        await wallet.switchChain(config.chainId)
      })
      return
    }
    if (step === 'collateral') testUsdc.run()
  }

  const send = (
    symbolId: number,
    order: Omit<TicketOrder, 'levels'>,
    reduceOnly = false,
    levels: TicketOrder['levels'] = null,
  ): void => {
    if (!session) return
    setInFlight({ symbolId, isBuy: order.isBuy, size: order.size })
    void act(async () => {
      try {
        const result = await placeOrder(session, config, { symbolId, ...order, reduceOnly })
        setLast({ result, isBuy: order.isBuy, symbolId, size: order.size })
        // The levels hold a request to close the position, which the wallet signs once the position stands.
        if (levels && result.status === 'filled') {
          await queryClient.invalidateQueries({ queryKey: ['account'] })
          await setLevels(wallet, config, symbolId, levels)
        }
      } catch (error) {
        // The contract no longer knows the key: the session ran out, or was retired. A new one is one signature.
        if (error instanceof ApiError && error.message.includes('not signed by its trader')) {
          forgetSession(session.trader)
          setSession(null)
          throw new Plain(
            'Your trading session has ended. Start a new one: your wallet signs once.',
            {
              cause: error,
            },
          )
        }
        throw error
      } finally {
        setInFlight(null)
      }
    })
  }

  /** Closes a whole position: an order that only reduces, at the price shown, no worse than 1% past it. */
  const close = (position: Wire<PositionView>): void => {
    const of = symbols.symbols.find((one) => one.id === position.symbolId)
    if (!of) return
    const held = BigInt(position.size)
    const isBuy = held < 0n
    const shown = of[isBuy ? 'ask' : 'bid']
    if (shown === null) return
    const at = BigInt(shown)
    send(
      of.id,
      {
        isBuy,
        size: abs(held),
        worstPrice: isBuy ? (at * 10_100n) / 10_000n : (at * 9_900n) / 10_000n,
        marginBps: 0n,
      },
      true,
    )
  }

  /** The phone's Buy or Sell: the ticket takes that side and comes into view, where its own button places the order. */
  const toTicket = (isBuy: boolean): void => {
    setPick((before) => ({ isBuy, seq: (before?.seq ?? 0) + 1 }))
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ticketBox.current?.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' })
  }

  // While an order is under way the ticket says so as an exchange does: it is filling.
  const busyText = testUsdc.busy
    ? account.data?.faucetClaimed
      ? 'Depositing…'
      : 'Getting test USDC…'
    : inFlight
      ? 'Filling…'
      : undefined

  const fxMark = symbols.symbols.find((one) => one.id === FX)?.mark ?? null
  const mark = symbol.mark === null ? null : BigInt(symbol.mark)
  const now = nowOf(symbol)
  const night = stocksShut(symbols.phase)
  const opensIn = night && symbol.kind === 'stock' ? minutesToOpen(config, symbols.timeMs) : null
  const base = day?.symbolId === symbol.id ? day.base : null
  const change = mark !== null && base !== null && base > 0n ? mark - base : null
  const direction = change === null || change === 0n ? '' : change > 0n ? 'up' : 'down'
  const sign = change === null || change === 0n ? '' : change > 0n ? '+' : '−'
  const low = BigInt(symbol.band.low)
  const high = BigInt(symbol.band.high)
  const nextLow = BigInt(symbol.band.nextLow)
  const nextHigh = BigInt(symbol.band.nextHigh)
  const lastOf = last ? symbols.symbols.find((one) => one.id === last.symbolId) : undefined

  return (
    <div className="xt">
      <header className="xt-symbol" aria-label={`${symbol.name}, simulated`}>
        <div className="xt-name">
          <h1>{symbol.name}</h1>
          {/* On a phone the name is the list of symbols: a tap on it chooses another. */}
          <label className="xt-picker">
            <span className="xt-picker-name" aria-hidden="true">
              {symbol.name}
            </span>
            <span className="visually-hidden">Symbol</span>
            <select
              value={symbol.id}
              onChange={(event) => {
                props.onChoose(Number(event.target.value))
              }}
            >
              {symbols.symbols.map((one) => (
                <option key={one.id} value={one.id}>
                  {one.name}
                </option>
              ))}
            </select>
          </label>
          <span className="xt-code num">{symbol.code}</span>
        </div>
        <p className="xt-last num">{price(mark, symbol.kind)}</p>
        <p className={`xt-change num ${direction}`}>
          {change === null
            ? '—'
            : `${sign}${price(abs(change), symbol.kind)} ${sign}${percent(
                base === null ? 0n : (abs(change) * 10_000n) / base,
              )}`}
        </p>
        {/* On a phone the line breaks here: the symbol, its price and the change above, the session under them. */}
        <span className="xt-break" aria-hidden="true" />
        <p className="xt-session">
          <span>{phaseName(symbols.phase)}</span>
          <span className={`xt-state state-can-${now.can}`}>{now.label}</span>
          {AT_THE_LIMIT[symbol.stress] !== undefined && now.can !== 'frozen' && (
            <span className="xt-state">{AT_THE_LIMIT[symbol.stress]}</span>
          )}
        </p>
        <p className="xt-clock num">
          {symbols.jst}
          <span className="xt-where"> Tokyo</span> · day {symbols.day}
        </p>
        <span className="xt-tags">
          <span className="xt-sim" title="Simulated prices and simulated time">
            SIM
          </span>
          <InfoTip label="Today's limit band" align="end">
            Today&apos;s limit band: <span className="num">{price(low, symbol.kind)}</span> to{' '}
            <span className="num">{price(high, symbol.kind)}</span>.{' '}
            {nextHigh > 0n && (
              <>
                Tomorrow: <span className="num">{price(nextLow, symbol.kind)}</span> to{' '}
                <span className="num">{price(nextHigh, symbol.kind)}</span>.{' '}
              </>
            )}
            {symbol.kind === 'stock'
              ? 'A stock cannot trade outside its band.'
              : 'A fill outside the band does not settle.'}{' '}
            <a href="#risk">More in How {APP_NAME} works</a>
          </InfoTip>
        </span>
      </header>

      <div className="xt-grid">
        <div className="xt-list">
          <SymbolList symbols={symbols.symbols} chosen={symbol.id} onChoose={props.onChoose} />
        </div>

        <section className="xt-chart" aria-label={`Chart of ${symbol.name}`}>
          <PriceChart symbol={symbol} clock={config} onBase={onBase} />
        </section>

        <aside className="xt-order" aria-label="Order" ref={ticketBox}>
          <Ticket
            key={symbol.id}
            symbol={symbol}
            phase={symbols.phase}
            bid={quoted && quoted.bid > 0n ? quoted.bid : null}
            ask={quoted && quoted.ask > 0n ? quoted.ask : null}
            shownBid={shownBid}
            shownAsk={shownAsk}
            wider={widerWhy(symbol, symbols.phase)}
            fxMark={fxMark === null ? null : BigInt(fxMark)}
            account={account.data}
            step={step}
            deskChainId={config.chainId}
            faucetAmount={usd(config.faucetAmount, 0)}
            declares={declares}
            onStep={onStep}
            busy={busy || testUsdc.busy}
            {...(busyText ? { busyText } : {})}
            pick={pick}
            opensIn={opensIn}
            actionRef={setAction}
            onSize={onSize}
            onOrder={(order) => {
              const { levels, ...rest } = order
              send(symbol.id, rest, false, levels)
            }}
            problem={problem ?? (step === 'collateral' ? testUsdc.problem : null) ?? wallet.problem}
          />
          {last && lastOf && (
            <Receipt
              result={last.result}
              isBuy={last.isBuy}
              kind={lastOf.kind}
              name={lastOf.name}
              chainId={config.chainId}
              sizes={{ ordered: last.size, largest: largestSize(lastOf, last.isBuy) }}
            />
          )}
        </aside>

        <section className="xt-panels" aria-label="Positions, orders and history">
          <TradePanels
            config={config}
            symbols={symbols.symbols}
            account={account.data}
            connected={wallet.address !== undefined}
            chosen={symbol.id}
            onChoose={props.onChoose}
            nowMs={symbols.timeMs}
            busy={busy}
            canClose={session !== null}
            inFlight={inFlight}
            onClose={close}
            onSetLevels={(symbolId, levels) => {
              void act(async () => {
                await setLevels(wallet, config, symbolId, levels)
              })
            }}
            onTakeBackLevels={(symbolId, nonce) => {
              void act(async () => {
                await takeBackLevels(wallet, config, symbolId, nonce)
              })
            }}
          />
        </section>
      </div>

      {/* A phone's Buy and Sell, at the foot of the screen until the ticket's own button is on it. */}
      <div className="xt-buttons" hidden={actionInView}>
        <button
          type="button"
          className="xt-button sell"
          onClick={() => {
            toTicket(false)
          }}
        >
          <span>Sell</span>
          <span className="num">{price(shownBid, symbol.kind)}</span>
        </button>
        <button
          type="button"
          className="xt-button buy"
          onClick={() => {
            toTicket(true)
          }}
        >
          <span>Buy</span>
          <span className="num">{price(shownAsk, symbol.kind)}</span>
        </button>
      </div>
    </div>
  )
}

/** A price of the open API that may be missing, as a number. */
function nullable(value: string | null): bigint | null {
  return value === null ? null : BigInt(value)
}
