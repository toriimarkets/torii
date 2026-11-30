import { ApiError, hashQuote, signerOf } from '@desk/sdk/client'
import { domainOf } from '@desk/stack/client'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useAccountView, useHere, useQuotes } from '../api/hooks.ts'
import { BandRuler } from '../components/BandRuler.tsx'
import { BudgetCut } from '../components/BudgetCut.tsx'
import { Levels } from '../components/Levels.tsx'
import { PriceChart } from '../components/PriceChart.tsx'
import { QuoteBoard } from '../components/QuoteBoard.tsx'
import { Receipt } from '../components/Receipt.tsx'
import { StartHere, type FirstOrder } from '../components/StartHere.tsx'
import { SymbolList } from '../components/SymbolList.tsx'
import {
  Ticket,
  type Step,
  type TicketOrder,
  type TicketPick,
  type TicketPreview,
} from '../components/Ticket.tsx'
import { TopUp } from '../components/TopUp.tsx'
import { price, unitOf, usd, whole } from '../format.ts'
import { largestSize, noPriceLine } from '../largest.ts'
import { nowOf } from '../now.ts'
import { minutesToOpen, stocksShut } from '../opens.ts'
import { reachInWords } from '../reach.ts'
import { spreadText, widerWhy } from '../spread.ts'
import type { ConfigView, OrderResult, SymbolsView, Wire } from '../types.ts'
import { useRulerSize } from '../useRulerSize.ts'
import {
  declare,
  depositAll,
  forgetSession,
  loadSession,
  placeOrder,
  setLevels,
  startSession,
  takeBackLevels,
  takeFaucet,
  type Session,
} from '../wallet/session.ts'
import { Plain, problemOf } from '../wallet/problems.ts'
import { LOCAL_DESK, useWallet } from '../wallet/wallet.tsx'

const FX = 1
/** What a symbol's level says to a client: that it is near its daily limit, or locked at it. Below that, nothing. */
const AT_THE_LIMIT: Readonly<Partial<Record<number, string>>> = {
  2: 'Near its limit',
  3: 'Locked at its limit',
}

/**
 * The Trade page: the symbols on the left; the chosen symbol's two prices from the client's side, its chart and its
 * prices by size, its band and the visitor's position in the middle; the ticket on the right. A visitor who has never
 * traded is shown the four steps of a first trade above it all.
 */
export function Trade(props: {
  readonly config: ConfigView
  readonly symbols: Wire<SymbolsView>
  /** The symbol on the page, and what choosing another one does. */
  readonly chosen: number
  readonly onChoose: (symbolId: number) => void
  /** Whether the four steps of a first trade are shown. */
  readonly startHere: boolean
  /** Closes them: `done` once the first trade is filled. */
  readonly onStartHereClose: (done: boolean) => void
  readonly onPortfolio: () => void
}) {
  const { config, symbols } = props
  const wallet = useWallet()
  const queryClient = useQueryClient()
  const symbol = symbols.symbols.find((one) => one.id === props.chosen) ?? symbols.symbols[0]
  const [size, setSize] = useState<bigint | null>(null)
  const [preview, setPreview] = useState<TicketPreview | null>(null)
  const [pick, setPick] = useState<TicketPick | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [busy, setBusy] = useState(false)
  /** Whether an order is under way: the account is asked for more often then. */
  const [ordering, setOrdering] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [last, setLast] = useState<{
    result: Wire<OrderResult>
    isBuy: boolean
    symbolId: number
    size: bigint
  } | null>(null)

  const account = useAccountView(wallet.address, ordering)
  const quotes = useQuotes(symbol?.id ?? 3, size)
  const here = useHere()

  // The ruler is drawn in the box its column has room for, so that its figures stay readable.
  const [rulerRef, rulerSize, rulerWidth] = useRulerSize<HTMLElement>()
  // The band ruler is folded away on this page until it is asked for: one line says the band.
  const [bandOpen, setBandOpen] = useState(false)
  const bandId = useId()

  // A wallet that comes back finds the session this tab still holds.
  useEffect(() => {
    setSession(wallet.address ? loadSession(wallet.address) : null)
    setProblem(null)
  }, [wallet.address])

  // Every signature on the board is checked here, against the desk's signer.
  const verified = useMemo(() => {
    if (!quotes.data) return false
    try {
      return quotes.data.quotes.every(
        ({ quote, signature }) =>
          signerOf(hashQuote(domainOf(config, 'settlement'), quote), signature) ===
          config.deskSigner,
      )
    } catch {
      return false
    }
  }, [quotes.data, config])

  const onSize = useCallback((next: bigint | null) => {
    setSize(next)
  }, [])
  const onPreview = useCallback((next: TicketPreview | null) => {
    setPreview(next)
  }, [])

  if (!symbol) return <p className="empty">The desk lists no symbol.</p>

  const quoted = quotes.data?.quotes.find(({ quote }) => quote.size === size)?.quote
  // The two large prices are the signed quote for the size on the ticket: the same figures as its line below.
  const first = quoted ?? quotes.data?.quotes[0]?.quote
  const headline = first && {
    size: first.size,
    bid: first.bid > 0n ? first.bid : null,
    ask: first.ask > 0n ? first.ask : null,
  }
  const headlineSize = headline?.size ?? BigInt(symbol.quoteSizes[0] ?? symbol.sizeStep)
  const position = account.data?.positions.find((one) => one.symbolId === symbol.id)
  const funded = account.data ? BigInt(account.data.free) + BigInt(account.data.locked) > 0n : false
  const opens = here.data?.opens !== false
  // Before its first position an account declares that its owner is not a U.S. person and not in the United States.
  // From the United States nothing opens and no declaration is taken: what reduces a position is taken.
  const declares = opens && account.data?.declaredAtMs === null
  // The collateral before the session: the desk registers a session key only for a wallet that has had the faucet's
  // grant or holds a deposit. The session and the declaration then take one signature of the wallet's.
  const step: Step = !wallet.address
    ? 'connect'
    : !funded
      ? 'collateral'
      : !session || declares
        ? 'start'
        : null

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
    if (step === 'collateral' && wallet.address) {
      const trader = wallet.address
      void act(async () => {
        const before = account.data ?? (await account.refetch()).data
        // An account the desk could not read just now, because others used up the minute's reads, is not
        // known to have had the grant. The faucet is asked: it pays an address once, and after it the desk
        // reads the account as one it has just touched.
        if (!before) await takeFaucet(trader).catch(() => undefined)
        else if (!before.faucetClaimed) await takeFaucet(trader)
        const now = (await account.refetch()).data
        if (!now || BigInt(now.wallet) === 0n) {
          throw new Plain(
            'This wallet holds no test collateral, and the faucet gives an address its grant once.',
          )
        }
        await depositAll(wallet, config, BigInt(now.wallet), BigInt(now.permitNonce))
      })
    }
  }

  const send = (
    symbolId: number,
    order: Omit<TicketOrder, 'levels'>,
    reduceOnly = false,
    levels: TicketOrder['levels'] = null,
  ): void => {
    if (!session) return
    setOrdering(true)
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
          throw new Plain('Your session has ended. Sign once to start a new one.', {
            cause: error,
          })
        }
        throw error
      } finally {
        setOrdering(false)
      }
    })
  }

  // While an order is under way the ticket says so as an exchange does: it is filling.
  const busyText = ordering ? 'Filling…' : undefined

  const fxMark = symbols.symbols.find((one) => one.id === FX)?.mark ?? null
  const mark = symbol.mark === null ? null : BigInt(symbol.mark)
  const held = position ? BigInt(position.size) : 0n
  const now = nowOf(symbol)
  const night = stocksShut(symbols.phase)
  const opensIn = night && symbol.kind === 'stock' ? minutesToOpen(config, symbols.timeMs) : null
  const wider = widerWhy(symbol, symbols.phase)
  // Where the margin is used up, against the band: the position's if there is one, the ticket's if not.
  const usedUp = position
    ? position.bankruptcyPrice === null
      ? null
      : {
          price: BigInt(position.bankruptcyPrice),
          of: 'Your position',
          shortOf: position.shortOf,
        }
    : preview
      ? { price: preview.price, of: 'The order on the ticket', shortOf: null }
      : null
  const low = BigInt(symbol.band.low)
  const high = BigInt(symbol.band.high)
  const nextLow = BigInt(symbol.band.nextLow)
  const nextHigh = BigInt(symbol.band.nextHigh)

  return (
    <div className="trade-page">
      {props.startHere && (
        <StartHere
          symbols={symbols}
          chainId={config.chainId}
          account={account.data}
          opens={opens}
          step={step}
          declares={declares}
          busy={busy}
          problem={problem ?? wallet.problem}
          onStep={onStep}
          onBuy={(order: FirstOrder) => {
            props.onChoose(order.symbolId)
            send(order.symbolId, {
              isBuy: true,
              size: order.size,
              worstPrice: order.worstPrice,
              marginBps: order.marginBps,
            })
          }}
          last={last}
          onPortfolio={props.onPortfolio}
          onClose={props.onStartHereClose}
        />
      )}
      <div className="trade">
        <SymbolList symbols={symbols.symbols} chosen={symbol.id} onChoose={props.onChoose} />

        <section className="board" aria-label={symbol.name}>
          <header className="board-head">
            <div>
              <p className="label">
                <span className="num">{symbol.code}</span> ·{' '}
                {symbol.kind === 'stock'
                  ? 'Simulated reference stock'
                  : symbol.kind === 'fx'
                    ? 'Currency pair'
                    : 'Index'}
              </p>
              <h1>{symbol.name}</h1>
            </div>
            <p className="board-state">
              <span className={`state state-can-${now.can}`}>{now.label}</span>
              {AT_THE_LIMIT[symbol.stress] !== undefined && now.can !== 'frozen' && (
                <span className="state">{AT_THE_LIMIT[symbol.stress]}</span>
              )}
              {now.why && <span className="board-why">{now.why}</span>}
            </p>
          </header>

          <div className="two-way">
            <div>
              <p className="label" title="What the desk buys at">
                You sell at
              </p>
              <p className="big num">
                {price(headline?.bid ?? symbol.bid, symbol.kind)}
                <span className="unit">JPY</span>
              </p>
            </div>
            <div className="two-way-mark">
              <p className="label">
                For <span className="num">{whole(headlineSize)}</span>{' '}
                {unitOf(symbol.kind, headlineSize !== 1n)} · SIM
              </p>
              <p className="num two-way-spread">
                Spread{' '}
                {spreadText(headline?.bid ?? symbol.bid, headline?.ask ?? symbol.ask, symbol.kind)}
              </p>
              <p className="num">Reference price {price(symbol.mark, symbol.kind)}</p>
            </div>
            <div className="right">
              <p className="label" title="What the desk sells at">
                You buy at
              </p>
              <p className="big num">
                {price(headline?.ask ?? symbol.ask, symbol.kind)}
                <span className="unit">JPY</span>
              </p>
            </div>
          </div>
          {wider && (
            <p className="wider" role="status">
              {wider}
            </p>
          )}

          <div className="chart-and-quotes">
            <PriceChart symbol={symbol} clock={config} />
            <QuoteBoard
              kind={symbol.kind}
              quotes={quotes.data?.quotes ?? []}
              noPrice={{
                buy: noPriceLine(symbol, symbols.phase, 'buy'),
                sell: noPriceLine(symbol, symbols.phase, 'sell'),
                both: noPriceLine(symbol, symbols.phase, 'both'),
              }}
              size={size}
              deskSigner={quotes.data?.deskSigner ?? null}
              verified={verified}
              onPick={({ isBuy, size: picked }) => {
                setPick((before) => ({ isBuy, size: picked, seq: (before?.seq ?? 0) + 1 }))
              }}
            />
          </div>

          {/* Today's band in one line, and tomorrow's once it is announced. The ruler and what it says unfold below. */}
          <section className="band-line" aria-label="Today's limit band">
            <p className="band-figures">
              <span className="onchain">
                Limit down <span className="num">{price(low, symbol.kind)}</span>
              </span>
              {' · '}
              <span>
                Base <span className="num">{price(low + (high - low) / 2n, symbol.kind)}</span>
              </span>
              {' · '}
              <span className="onchain">
                Limit up <span className="num">{price(high, symbol.kind)}</span>
              </span>
            </p>
            {nextHigh > 0n && (
              <p className="band-tomorrow">
                Tomorrow: <span className="num">{price(nextLow, symbol.kind)}</span> to{' '}
                <span className="num">{price(nextHigh, symbol.kind)}</span>
              </p>
            )}
            <button
              type="button"
              className="band-toggle"
              aria-expanded={bandOpen}
              aria-controls={bandId}
              onClick={() => {
                setBandOpen((open) => !open)
              }}
            >
              {bandOpen ? 'Fold the limit band away' : 'How the limit band protects you'}
            </button>
          </section>

          {bandOpen && (
            <figure className="ruler" id={bandId} ref={rulerRef}>
              <BandRuler
                size={rulerSize}
                boxWidth={rulerWidth}
                kind={symbol.kind}
                low={BigInt(symbol.band.low)}
                high={BigInt(symbol.band.high)}
                price={mark}
                nextLow={BigInt(symbol.band.nextLow)}
                nextHigh={BigInt(symbol.band.nextHigh)}
                day={symbol.band.day}
                lock={symbol.lock}
                {...(position && position.bankruptcyPrice !== null
                  ? {
                      bankruptcy: {
                        price: BigInt(position.bankruptcyPrice),
                        entry: BigInt(position.entryPrice),
                        isLong: held > 0n,
                      },
                    }
                  : {})}
                {...(preview ? { preview } : {})}
              />
              <figcaption>
                <span className="onchain">
                  The band of simulated day {symbol.band.day}, held onchain.
                </span>{' '}
                {symbol.kind === 'stock'
                  ? 'A stock cannot trade outside it, and a position posts enough margin to reach its far end.'
                  : 'A fill outside it does not settle.'}
                {usedUp && (
                  <>
                    {' '}
                    <span className="ruler-says">
                      {usedUp.of}: margin used up at{' '}
                      <span className="num">{price(usedUp.price, symbol.kind)}</span>
                      {/* Only a stock's margin is meant to reach past its band: there, inside is an alarm. */}
                      {symbol.kind !== 'stock'
                        ? '.'
                        : `, ${reachInWords(usedUp.price, low, high, usedUp.shortOf)}.`}
                    </span>
                  </>
                )}
              </figcaption>
            </figure>
          )}

          {position && (
            <section className="position" aria-label={`Your position in ${symbol.name}`}>
              <dl>
                <div>
                  <dt>Your position</dt>
                  <dd className="num">
                    {held > 0n ? 'Long' : 'Short'} {whole(held < 0n ? -held : held)}{' '}
                    {unitOf(symbol.kind, held !== 1n && held !== -1n)}
                  </dd>
                </div>
                <div>
                  <dt>Opened at</dt>
                  <dd className="num">{price(position.entryPrice, symbol.kind)}</dd>
                </div>
                <div>
                  <dt>Margin</dt>
                  <dd className="num">{usd(position.margin)}</dd>
                </div>
                <div>
                  <dt>Profit or loss at the mark</dt>
                  <dd className="num">{usd(position.unrealised)}</dd>
                </div>
              </dl>
              <button
                type="button"
                className="quiet"
                disabled={busy || !session || !quoted}
                onClick={() => {
                  const all = held < 0n ? -held : held
                  const isBuy = held < 0n
                  const shown = symbol[isBuy ? 'ask' : 'bid']
                  if (shown === null) return
                  const base = BigInt(shown)
                  send(
                    symbol.id,
                    {
                      isBuy,
                      size: all,
                      worstPrice: isBuy ? (base * 10_100n) / 10_000n : (base * 9_900n) / 10_000n,
                      marginBps: 0n,
                    },
                    true,
                  )
                }}
              >
                Close it
              </button>
            </section>
          )}
          {position && wallet.address && (
            <Levels
              key={`${String(symbol.id)}:${position.levels?.nonce ?? 'none'}`}
              symbol={symbol}
              position={position}
              nowMs={symbols.timeMs}
              busy={busy}
              onSet={(levels) => {
                void act(async () => {
                  await setLevels(wallet, config, symbol.id, levels)
                })
              }}
              onTakeBack={(nonce) => {
                void act(async () => {
                  await takeBackLevels(wallet, config, symbol.id, nonce)
                })
              }}
            />
          )}
          {position && account.data && (
            <TopUp
              config={config}
              position={position}
              kind={symbol.kind}
              name={symbol.name}
              available={BigInt(account.data.available)}
            />
          )}
          {position && account.data && (
            <BudgetCut
              config={config}
              position={position}
              kind={symbol.kind}
              name={symbol.name}
              available={BigInt(account.data.available)}
              nowMs={props.symbols.timeMs}
            />
          )}

          {last?.symbolId === symbol.id && (
            <Receipt
              result={last.result}
              isBuy={last.isBuy}
              kind={symbol.kind}
              name={symbol.name}
              chainId={config.chainId}
              sizes={{ ordered: last.size, largest: largestSize(symbol, last.isBuy) }}
            />
          )}
        </section>

        <aside className="ticket-column" aria-label="Order">
          <Ticket
            key={symbol.id}
            symbol={symbol}
            phase={symbols.phase}
            bid={quoted && quoted.bid > 0n ? quoted.bid : null}
            ask={quoted && quoted.ask > 0n ? quoted.ask : null}
            fxMark={fxMark === null ? null : BigInt(fxMark)}
            account={account.data}
            step={step}
            declares={declares}
            onStep={onStep}
            busy={busy}
            {...(busyText ? { busyText } : {})}
            pick={pick}
            opensIn={opensIn}
            second={props.startHere}
            onSize={onSize}
            onPreview={onPreview}
            onOrder={(order) => {
              const { levels, ...rest } = order
              send(symbol.id, rest, false, levels)
            }}
            problem={problem ?? wallet.problem}
          />
        </aside>
      </div>
    </div>
  )
}
