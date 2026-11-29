import { ApiError, hashQuote, signerOf } from '@desk/sdk/client'
import { domainOf } from '@desk/stack/client'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAccountView, useHere, useQuotes } from '../api/hooks.ts'
import { BandRuler } from '../components/BandRuler.tsx'
import { QuoteBoard } from '../components/QuoteBoard.tsx'
import { Receipt } from '../components/Receipt.tsx'
import { SymbolList } from '../components/SymbolList.tsx'
import { Ticket, type Step, type TicketOrder, type TicketPreview } from '../components/Ticket.tsx'
import { BudgetCut } from '../components/BudgetCut.tsx'
import { TopUp } from '../components/TopUp.tsx'
import { price, unitOf, usd, whole } from '../format.ts'
import { nowOf } from '../now.ts'
import { reachInWords } from '../reach.ts'
import type { ConfigView, OrderResult, SymbolsView, Wire } from '../types.ts'
import { useRulerSize } from '../useRulerSize.ts'
import {
  declare,
  depositAll,
  forgetSession,
  loadSession,
  placeOrder,
  startSession,
  takeFaucet,
  type Session,
} from '../wallet/session.ts'
import { NO_WALLET } from '../wallet/found.ts'
import { useWallet } from '../wallet/wallet.tsx'

const FX = 1
const STRESS_TEXT = ['', 'On alert', 'Near its limit', 'Locked at its limit'] as const

/**
 * The Trade page: the symbols on the left, the chosen symbol's price, band and quotes in the
 * middle, the ticket on the right.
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
  const [preview, setPreview] = useState<TicketPreview | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [busy, setBusy] = useState(false)
  /** Whether an order is under way: the account is asked for more often then. */
  const [ordering, setOrdering] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [last, setLast] = useState<{
    result: Wire<OrderResult>
    isBuy: boolean
    symbolId: number
  } | null>(null)

  const account = useAccountView(wallet.address, ordering)
  const quotes = useQuotes(symbol?.id ?? 3, size)
  const here = useHere()

  // The ruler is drawn in the box its column has room for, so that its figures stay readable.
  const [rulerRef, rulerSize] = useRulerSize<HTMLElement>()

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
  // The collateral before the session: the desk registers a session key only for a wallet that has had the
  // faucet's grant or holds a deposit. Neither needs a session: the faucet asks nothing, and the deposit is
  // a permit the wallet signs.
  // Before its first position an account declares that its owner is not a U.S. person and not in the United
  // States. From the United States nothing opens and no declaration is taken: the ticket goes on to the order,
  // and what reduces a position is taken.
  const step: Step = !wallet.address
    ? 'connect'
    : !funded
      ? 'collateral'
      : !session
        ? 'session'
        : here.data?.opens !== false && account.data?.declaredAtMs === null
          ? 'declare'
          : null

  /** Does what stands between the visitor and an order. Whatever fails is said in a sentence. */
  const act = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setProblem(null)
    try {
      await work()
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'That did not work.')
    } finally {
      setBusy(false)
      await queryClient.invalidateQueries({ queryKey: ['account'] })
    }
  }

  const onStep = (): void => {
    if (step === 'connect') {
      if (wallet.hasBrowserWallet) wallet.connect()
      else if (config.chainId === 31_337) wallet.connectLocal()
      else setProblem(NO_WALLET)
      return
    }
    if (step === 'session') {
      void act(async () => {
        setSession(await startSession(wallet, config))
      })
      return
    }
    if (step === 'declare' && session) {
      void act(async () => {
        await declare(session, config)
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
          throw new Error(
            'This wallet holds no test collateral, and the faucet gives an address its grant once.',
          )
        }
        await depositAll(wallet, config, BigInt(now.wallet), BigInt(now.permitNonce))
      })
    }
  }

  const send = (order: TicketOrder, reduceOnly = false): void => {
    if (!session) return
    setOrdering(true)
    void act(async () => {
      try {
        const result = await placeOrder(session, config, {
          symbolId: symbol.id,
          ...order,
          reduceOnly,
        })
        setLast({ result, isBuy: order.isBuy, symbolId: symbol.id })
      } catch (error) {
        // The contract no longer knows the key: the session ran out, or was retired. A new one is one signature.
        if (error instanceof ApiError && error.message.includes('not signed by its trader')) {
          forgetSession(session.trader)
          setSession(null)
          throw new Error('Your session has ended. Sign once to start a new one.', {
            cause: error,
          })
        }
        throw error
      } finally {
        setOrdering(false)
      }
    })
  }

  // An order that the desk hedges first is locked onchain before the hedge: the margin a fill can need
  // is set aside, and from then on the fill cannot fail for anything of the client's.
  const lockedNow = account.data?.lockedForOrders.some((one) => one.symbolId === symbol.id)
  const busyText = ordering && lockedNow ? 'Margin locked. Hedging…' : undefined

  const fxMark = symbols.symbols.find((one) => one.id === FX)?.mark ?? null
  const mark = symbol.mark === null ? null : BigInt(symbol.mark)
  const held = position ? BigInt(position.size) : 0n
  const now = nowOf(symbol)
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

  return (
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
            {symbol.stress > 0 && now.can !== 'frozen' && (
              <span className="state">{STRESS_TEXT[symbol.stress]}</span>
            )}
            {now.why && <span className="board-why">{now.why}</span>}
          </p>
        </header>

        <div className="two-way">
          <div>
            <p className="label">Desk buys at</p>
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
            <p className="num">Reference price {price(symbol.mark, symbol.kind)}</p>
          </div>
          <div className="right">
            <p className="label">Desk sells at</p>
            <p className="big num">
              {price(headline?.ask ?? symbol.ask, symbol.kind)}
              <span className="unit">JPY</span>
            </p>
          </div>
        </div>

        <figure className="ruler" ref={rulerRef}>
          <BandRuler
            size={rulerSize}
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
              The band of simulated day {symbol.band.day}, as the limits contract holds it.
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

        <QuoteBoard
          kind={symbol.kind}
          quotes={quotes.data?.quotes ?? []}
          size={size}
          deskSigner={quotes.data?.deskSigner ?? null}
          verified={verified}
        />

        {last?.symbolId === symbol.id && (
          <Receipt
            result={last.result}
            isBuy={last.isBuy}
            kind={symbol.kind}
            name={symbol.name}
            chainId={config.chainId}
          />
        )}
      </section>

      <aside className="ticket-column" aria-label="Order">
        <Ticket
          key={symbol.id}
          symbol={symbol}
          bid={quoted && quoted.bid > 0n ? quoted.bid : null}
          ask={quoted && quoted.ask > 0n ? quoted.ask : null}
          fxMark={fxMark === null ? null : BigInt(fxMark)}
          account={account.data}
          step={step}
          onStep={onStep}
          busy={busy}
          {...(busyText ? { busyText } : {})}
          onSize={onSize}
          onPreview={onPreview}
          onOrder={send}
          problem={problem ?? wallet.problem}
        />
      </aside>
    </div>
  )
}
