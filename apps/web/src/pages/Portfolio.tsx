import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { desk } from '../api/desk.ts'
import { useAccountView, useFaucet } from '../api/hooks.ts'
import { BandRuler } from '../components/BandRuler.tsx'
import { ProblemNote } from '../components/ProblemNote.tsx'
import { Tx } from '../components/Onchain.tsx'
import { Fact, Facts, Page, Section, Waiting } from '../components/Page.tsx'
import { BudgetCut } from '../components/BudgetCut.tsx'
import { CloseRequest } from '../components/CloseRequest.tsx'
import { TopUp } from '../components/TopUp.tsx'
import { price, typedUsd, unitOf, usd, whole, type Kind } from '../format.ts'
import { interestOf } from '../interest.ts'
import { reachInWords } from '../reach.ts'
import { simText, wallClock } from '../time.ts'
import type {
  AccountView,
  ConfigView,
  HistoryEntry,
  PositionView,
  SymbolsView,
  SymbolView,
  Wire,
} from '../types.ts'
import { useRulerSize } from '../useRulerSize.ts'
import { askToWithdraw, depositAll, takeFaucet, takeOut } from '../wallet/session.ts'
import { problemOf } from '../wallet/problems.ts'
import { LOCAL_DESK, useWallet, type Wallet } from '../wallet/wallet.tsx'

const PATHS = ['', 'Internal offset', 'Firm quote', 'Inventory buffer', 'Hedge-first'] as const
const abs = (value: bigint): bigint => (value < 0n ? -value : value)

/**
 * The Portfolio page: what the visitor's account holds in the vault, each position against
 * the band of its symbol, and what the chain has taken for the account.
 */
export function Portfolio(props: {
  readonly config: ConfigView
  readonly symbols: Wire<SymbolsView>
  /** Goes to the Trade page with a symbol chosen. */
  readonly onTrade: (symbolId: number) => void
}) {
  const { config, symbols } = props
  const wallet = useWallet()
  const account = useAccountView(wallet.address)
  const lede =
    'What your account holds in the vault, each position against the band of its symbol, and everything the chain has taken for the account.'

  if (!wallet.address) {
    return (
      <Page title="Portfolio" lede={lede}>
        <Section title="No wallet is connected">
          <div className="act">
            <p className="prose">
              Connect a wallet to see its account. You sign, the relayer sends, and you never pay
              gas. Nothing here has any value: the collateral is a test token from a faucet.
            </p>
            <Connect wallet={wallet} local={LOCAL_DESK && config.chainId === 31_337} />
          </div>
        </Section>
      </Page>
    )
  }
  if (!account.data) {
    return (
      <Page title="Portfolio" lede={lede}>
        <Waiting failed={account.isError} what="your account" />
      </Page>
    )
  }
  const view = account.data
  return (
    <Page title="Portfolio" lede={lede}>
      <Cash config={config} wallet={wallet} account={view} nowMs={symbols.timeMs} />
      <Positions
        config={config}
        account={view}
        symbols={symbols.symbols}
        nowMs={symbols.timeMs}
        onTrade={props.onTrade}
      />
      <History config={config} entries={view.history} symbols={symbols.symbols} />
    </Page>
  )
}

function Connect(props: { readonly wallet: Wallet; readonly local: boolean }) {
  const { wallet, local } = props
  if (local && !wallet.hasBrowserWallet) {
    return (
      <button type="button" className="primary" onClick={wallet.connectLocal}>
        Use a test wallet
      </button>
    )
  }
  // Where the browser has no wallet, the wallet's connect shows where to find one.
  return (
    <div className="act-side">
      <button
        type="button"
        className="primary"
        onClick={wallet.connect}
        disabled={wallet.connecting}
      >
        Connect a wallet
      </button>
      {wallet.problem && (
        <p className="act-note" role="status">
          <ProblemNote text={wallet.problem} />
        </p>
      )}
    </div>
  )
}

/**
 * The collateral, and the one thing to do about it right now: take the faucet's grant,
 * deposit what the wallet holds, take out a withdrawal that is ready, or ask for one.
 */
function Cash(props: {
  readonly config: ConfigView
  readonly wallet: Wallet
  readonly account: Wire<AccountView>
  /** The desk's own time, which the page is told every second: a withdrawal's delay is counted by it. */
  readonly nowMs: number
}) {
  const { config, wallet, account, nowMs } = props
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [amountText, setAmountText] = useState('')
  /** The side the visitor chose where both can be done. Null: the page chooses. */
  const [chosenSide, setChosenSide] = useState<'in' | 'out' | null>(null)
  const free = BigInt(account.free)
  const available = BigInt(account.available)
  // What is locked for orders that the desk is hedging right now. It is part of what the vault calls locked.
  const setAside = account.lockedForOrders.reduce((sum, one) => sum + BigInt(one.amount), 0n)
  const freeBy = account.lockedForOrders.reduce(
    (latest, one) => (BigInt(one.releasedBy) > latest ? BigInt(one.releasedBy) : latest),
    0n,
  )
  const inWallet = BigInt(account.wallet)
  /** Profit that a withdrawal was refused. Null on any ordinary day. */
  const held = account.heldProfit
  const pending = BigInt(account.pendingWithdrawal.amount)
  const readyInMs = Number(account.pendingWithdrawal.readyAt) * 1_000 - nowMs
  const trader = account.address

  const amount = typedUsd(amountText)
  // Two things can be done about collateral, and the page offers one of them at a time: put some
  // in, or take some out. It chooses the one that is under way, and the visitor may choose the other.
  const putIn: 'faucet' | 'deposit' | null =
    inWallet > 0n ? 'deposit' : !account.faucetClaimed ? 'faucet' : null
  const takeOutNow: 'takeOut' | 'wait' | 'ask' =
    pending > 0n ? (readyInMs <= 0 ? 'takeOut' : 'wait') : 'ask'
  // Taking out is on offer only where there is something to take out, or a request stands.
  const canTakeOut = pending > 0n || available > 0n
  const side: 'in' | 'out' =
    putIn === null ? 'out' : !canTakeOut ? 'in' : (chosenSide ?? (pending > 0n ? 'out' : 'in'))
  const doing: 'faucet' | 'deposit' | 'takeOut' | 'wait' | 'ask' =
    side === 'in' && putIn !== null ? putIn : takeOutNow
  // The faucet gives so many grants an hour to all visitors together. When the hour's are gone, the page
  // says so and when the next one comes, and offers none until then.
  const faucet = useFaucet(doing === 'faucet')
  const nextGrantMs = doing === 'faucet' ? (faucet.data?.nextAtMs ?? null) : null
  const grantsGone =
    nextGrantMs === null || !faucet.data
      ? null
      : `The faucet has given the ${faucet.data.perHour} grants it gives in an hour, to all visitors together. The next one comes at ${wallClock(nextGrantMs)}, in ${Math.max(1, Math.ceil((nextGrantMs - nowMs) / 60_000))} min.`
  // The desk relays a withdrawal of at least its least size, or of everything that is free.
  const leastOut = BigInt(config.leastWithdrawal)
  const why =
    doing === 'ask'
      ? amount === null
        ? 'An amount, such as 500 or 250.50.'
        : amount === 0n
          ? 'More than nothing.'
          : amount > available
            ? 'That is more than your free collateral.'
            : amount < leastOut && amount < available
              ? `At least ${usd(leastOut)}, or all of it.`
              : null
      : null

  const act = (work: () => Promise<void>): void => {
    setBusy(true)
    setProblem(null)
    work()
      .catch((error: unknown) => {
        setProblem(problemOf(error))
      })
      .finally(() => {
        setBusy(false)
        void queryClient.invalidateQueries({ queryKey: ['account'] })
        void queryClient.invalidateQueries({ queryKey: ['faucet'] })
      })
  }
  const onSubmit = (): void => {
    if (doing === 'faucet') {
      act(async () => {
        await takeFaucet(trader)
        // What the faucet paid is in the wallet now: the permit is for that amount.
        const now = await desk.account(trader)
        await depositAll(wallet, config, BigInt(now.wallet), BigInt(now.permitNonce))
      })
    } else if (doing === 'deposit') {
      act(() => depositAll(wallet, config, inWallet, BigInt(account.permitNonce)))
    } else if (doing === 'takeOut') {
      act(() => takeOut(trader))
    } else if (doing === 'ask' && amount !== null && why === null) {
      act(async () => {
        await askToWithdraw(wallet, config, amount)
        setAmountText('')
      })
    }
  }
  const label =
    doing === 'faucet'
      ? `Get ${usd(config.faucetAmount, 0)} test collateral`
      : doing === 'deposit'
        ? `Deposit ${usd(inWallet)}`
        : doing === 'takeOut' || doing === 'wait'
          ? `Take out ${usd(pending < free ? pending : free)}`
          : 'Ask to withdraw'
  const note =
    doing === 'faucet'
      ? 'The faucet gives an address its grant once. Your wallet signs a permit, and the relayer deposits it.'
      : doing === 'deposit'
        ? 'Your wallet signs a permit, and the relayer deposits what the wallet holds.'
        : doing === 'takeOut'
          ? 'The delay is over. The vault pays what you deposited yourself, and profit as far as the hour has room for it and the desk is not paused. Nothing is signed.'
          : doing === 'wait'
            ? `Ready in ${Math.ceil(readyInMs / 1_000)} s. The vault pays no sooner than ${config.withdrawDelaySeconds} seconds after it was asked, so that no withdrawal overtakes a fill.`
            : `Your wallet signs the request. From ${config.withdrawDelaySeconds} seconds later the vault pays when it is called for: your own deposits always, profit inside an hourly allowance. Profit that is not realised cannot be withdrawn.`

  return (
    <Section
      title="Collateral"
      note="Every amount on this page is in the test token of the faucet, which has no value."
    >
      <div className="act">
        <Facts>
          <Fact label="Free in the vault" large>
            {usd(free)}
          </Fact>
          <Fact label="Margin of open positions">{usd(BigInt(account.locked) - setAside)}</Fact>
          {setAside > 0n && (
            <Fact
              label="Locked for an order"
              note={`Set aside while the desk hedges your order. What its fill does not need is free again with the fill. Without a fill the desk gives all of it back at once, or, if that did not go through, once the lock's time is over at ${wallClock(Number(freeBy) * 1_000)}: from then on anybody can, with releaseLock on the settlement contract.`}
            >
              {usd(setAside)}
            </Fact>
          )}
          <Fact label="In the wallet, not deposited">{usd(inWallet)}</Fact>
          {held !== null && (
            <Fact label="Profit held back" note={heldNote(held)}>
              {usd(held.amount)}
            </Fact>
          )}
          <Fact
            label="Withdrawal asked for"
            note={
              pending > 0n
                ? readyInMs <= 0
                  ? 'It can be taken out.'
                  : `Ready in ${Math.ceil(readyInMs / 1_000)} s.`
                : undefined
            }
          >
            {pending > 0n ? usd(pending) : 'None'}
          </Fact>
        </Facts>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            onSubmit()
          }}
        >
          {doing === 'ask' && (
            <>
              <label htmlFor="withdraw-amount" className="label">
                Amount to withdraw
              </label>
              <input
                id="withdraw-amount"
                type="text"
                className="num"
                inputMode="decimal"
                autoComplete="off"
                placeholder={usd(available)}
                value={amountText}
                aria-invalid={amountText !== '' && why !== null}
                onChange={(event) => {
                  setAmountText(event.target.value.replace(/[^\d.]/g, ''))
                }}
              />
            </>
          )}
          <button
            type="submit"
            className="primary"
            disabled={
              busy ||
              doing === 'wait' ||
              (doing === 'ask' && why !== null) ||
              (doing === 'faucet' && grantsGone !== null)
            }
          >
            {busy ? 'Working…' : label}
          </button>
          <p className="act-note" role="status">
            {grantsGone ??
              (problem !== null ? (
                <ProblemNote text={problem} />
              ) : doing === 'ask' && amountText !== '' ? (
                (why ?? note)
              ) : (
                note
              ))}
          </p>
          {putIn !== null && canTakeOut && (
            <p className="act-other">
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => {
                  setProblem(null)
                  setChosenSide(side === 'in' ? 'out' : 'in')
                }}
              >
                {side === 'in'
                  ? 'Withdraw instead'
                  : putIn === 'faucet'
                    ? "Take the faucet's grant instead"
                    : `Deposit the ${usd(inWallet)} in the wallet instead`}
              </button>
            </p>
          )}
        </form>
      </div>
    </Section>
  )
}

function Positions(props: {
  readonly config: ConfigView
  readonly account: Wire<AccountView>
  readonly symbols: readonly Wire<SymbolView>[]
  /** The desk's time now. */
  readonly nowMs: number
  readonly onTrade: (symbolId: number) => void
}) {
  const { account, symbols } = props
  const positions = account.positions.filter((position) => BigInt(position.size) !== 0n)
  // Of several positions, the one whose price is nearest to where its margin is used up carries
  // the page's one mark in vermilion.
  let nearest: number | null = null
  let least: bigint | null = null
  for (const position of positions) {
    if (position.mark === null || position.bankruptcyPrice === null) continue
    const mark = BigInt(position.mark)
    if (mark === 0n) continue
    const room = (abs(mark - BigInt(position.bankruptcyPrice)) * 1_000_000n) / mark
    if (least === null || room < least) {
      least = room
      nearest = position.symbolId
    }
  }
  return (
    <Section
      title="Positions"
      note={
        positions.length > 1
          ? 'Each against the band of its symbol. The price in vermilion is the one nearest to where its margin is used up.'
          : 'Each against the band of its symbol, with the price at which its margin is used up.'
      }
    >
      {positions.length === 0 ? (
        <p className="prose">You hold no position.</p>
      ) : (
        <div className="blocks">
          {positions.map((position) => {
            const symbol = symbols.find((one) => one.id === position.symbolId)
            if (!symbol) return null
            return (
              <PositionBlock
                key={position.symbolId}
                position={position}
                symbol={symbol}
                config={props.config}
                available={BigInt(account.available)}
                nowMs={props.nowMs}
                interest={interestOf(account.history, position.symbolId, BigInt(position.size))}
                accent={position.symbolId === nearest}
                onTrade={props.onTrade}
              />
            )
          })}
        </div>
      )}
    </Section>
  )
}

function PositionBlock(props: {
  readonly config: ConfigView
  /** Free collateral, for a margin top-up. */
  readonly available: bigint
  /** The desk's time now. */
  readonly nowMs: number
  readonly position: Wire<PositionView>
  readonly symbol: Wire<SymbolView>
  readonly interest: { readonly paid: bigint; readonly whole: boolean }
  readonly accent: boolean
  readonly onTrade: (symbolId: number) => void
}) {
  const { position, symbol } = props
  const [ref, wide, boxWidth] = useRulerSize<HTMLElement>()
  const size = BigInt(position.size)
  // Null while the desk has no rate for the yen: there is no such price then, and nothing is said of it.
  const used = position.bankruptcyPrice === null ? null : BigInt(position.bankruptcyPrice)
  const low = BigInt(symbol.band.low)
  const high = BigInt(symbol.band.high)
  const kind: Kind = symbol.kind
  return (
    <div className="block">
      <div>
        <div className="block-head">
          <h3>{symbol.name}</h3>
          <span className="num">
            {size > 0n ? 'Long' : 'Short'} {whole(abs(size))} {unitOf(kind, abs(size) !== 1n)}
          </span>
        </div>
        <dl className="pairs">
          <div>
            <dt>Opened at</dt>
            <dd className="num">{price(position.entryPrice, kind)}</dd>
          </div>
          <div>
            <dt>Mark</dt>
            <dd className="num">{price(position.mark, kind)}</dd>
          </div>
          <div>
            <dt>Margin</dt>
            <dd className="num">{usd(position.margin)}</dd>
          </div>
          <div>
            <dt>Profit or loss at the mark</dt>
            <dd className="num">{usd(position.unrealised)}</dd>
          </div>
          <div>
            <dt>Margin used up at</dt>
            <dd className="num">
              {price(used, kind)}
              {/* Only a stock's margin is meant to reach past its band: there, inside is an alarm. What the
                  desk finds lacking by the rule decides, and the notice below says how much. */}
              {kind !== 'stock' || used === null
                ? ''
                : `, ${reachInWords(used, low, high, position.shortOf)}`}
            </dd>
          </div>
          <div>
            <dt>Overnight interest so far</dt>
            <dd className="num">
              {props.interest.paid === 0n
                ? 'None'
                : props.interest.paid > 0n
                  ? `${usd(props.interest.paid)} paid`
                  : `${usd(-props.interest.paid)} received`}
              {props.interest.whole ? '' : ', in the history shown'}
            </dd>
          </div>
        </dl>
        <TopUp
          config={props.config}
          position={position}
          kind={kind}
          name={symbol.name}
          available={props.available}
        />
        <BudgetCut
          config={props.config}
          position={position}
          kind={kind}
          name={symbol.name}
          available={props.available}
          nowMs={props.nowMs}
        />
        <CloseRequest config={props.config} position={position} symbol={symbol} />
        <div className="block-actions">
          <button
            type="button"
            className="quiet"
            onClick={() => {
              props.onTrade(symbol.id)
            }}
          >
            Trade {symbol.name}
          </button>
        </div>
      </div>
      <figure className="block-ruler" ref={ref}>
        <BandRuler
          size={wide === 'full' ? 'compact' : wide}
          accent={props.accent}
          boxWidth={boxWidth}
          kind={kind}
          low={low}
          high={high}
          // The same mark as the figures beside the ruler: both are of one answer of the desk.
          price={position.mark === null ? null : BigInt(position.mark)}
          nextLow={BigInt(symbol.band.nextLow)}
          nextHigh={BigInt(symbol.band.nextHigh)}
          day={symbol.band.day}
          lock={symbol.lock}
          {...(used === null
            ? {}
            : {
                bankruptcy: { price: used, entry: BigInt(position.entryPrice), isLong: size > 0n },
              })}
        />
      </figure>
    </div>
  )
}

function History(props: {
  readonly config: ConfigView
  readonly entries: readonly Wire<HistoryEntry>[]
  readonly symbols: readonly Wire<SymbolView>[]
}) {
  const { config, entries, symbols } = props
  return (
    <Section
      title="History"
      note="The last hundred things the chain took for the account, newest first: fills, reductions the desk made without an order, takeovers and nights of interest."
    >
      {entries.length === 0 ? (
        <p className="prose">Nothing yet.</p>
      ) : (
        <table className="ledger stacks">
          <thead>
            <tr>
              <th>What</th>
              <th>Simulated time</th>
              <th>Symbol</th>
              <th className="r">Size</th>
              <th className="r">Price</th>
              <th className="r">Notional or interest</th>
              <th>How</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry, index) => {
              const symbol = symbols.find((one) => one.id === entry.symbolId)
              const kind: Kind = symbol?.kind ?? 'stock'
              const what =
                entry.kind === 'fill'
                  ? entry.isBuy
                    ? 'Bought'
                    : 'Sold'
                  : entry.kind === 'forced'
                    ? 'Reduced by the desk'
                    : entry.kind === 'budget'
                      ? 'Reduced for the budget'
                      : entry.kind === 'request'
                        ? 'Closed by the desk at your request'
                        : entry.kind === 'takeover'
                          ? 'Taken over by the desk'
                          : entry.kind === 'escape'
                            ? 'Left through the escape hatch'
                            : entry.isBuy
                              ? 'Interest paid'
                              : 'Interest received'
              return (
                <tr key={`${entry.timeMs}-${index}`}>
                  <td data-label="What">{what}</td>
                  <td data-label="Simulated time" className="num">
                    {simText(config, entry.timeMs)}
                  </td>
                  <td data-label="Symbol">{symbol?.name ?? entry.symbolId}</td>
                  <td data-label="Size" className="r num">
                    {entry.kind === 'interest' ? '' : whole(entry.size)}
                  </td>
                  <td data-label="Price" className="r num">
                    {entry.kind === 'interest' ? '' : price(entry.price, kind)}
                  </td>
                  <td data-label="Notional or interest" className="r num">
                    {usd(entry.amount)}
                  </td>
                  <td data-label="How">{entry.path === undefined ? '' : PATHS[entry.path]}</td>
                  <td data-label="Transaction">
                    <Tx chainId={config.chainId} hash={entry.txHash} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </Section>
  )
}

/**
 * What the Portfolio says of held profit: why it is held, and from when each part of it can be taken out
 * without the desk, two simulated days after its own refusal.
 */
function heldNote(held: {
  readonly withoutTheDeskFromMs: number
  readonly parts: readonly {
    readonly amount: bigint | string
    readonly withoutTheDeskFromMs: number
  }[]
}): string {
  const why =
    "the desk was paused, or the hour's allowance for profit was used up. Your own deposits were paid."
  const tool = 'escapeWithdraw on the vault, a transaction of your own that needs test ETH for gas'
  const limits =
    "It pays inside the hour's allowance as the timelock set it, and nothing while the timelock holds profit."
  if (held.parts.length <= 1) {
    return `A withdrawal was refused this profit: ${why} Ask again, or from ${wallClock(held.withoutTheDeskFromMs)} take it out without the desk: ${tool}. ${limits}`
  }
  const each = held.parts.map(
    (part) => `${usd(BigInt(part.amount))} from ${wallClock(part.withoutTheDeskFromMs)}`,
  )
  const list = `${each.slice(0, -1).join(', ')} and ${each.at(-1) ?? ''}`
  return `Withdrawals were refused this profit in ${held.parts.length} parts: ${why} Ask again, or take each part out without the desk two simulated days after it was refused, with ${tool}: ${list}. ${limits}`
}
