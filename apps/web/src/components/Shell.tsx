import { NOT_IN_THE_UNITED_STATES } from '@desk/sdk/client'
import type { SymbolsView, Wire } from '../types.ts'
import type { ReactNode } from 'react'
import { STOCKS_OPEN_AT } from '../opens.ts'
import { HOW_IT_WORKS, NAMES, TRADING, type PageId } from '../pages.ts'
import { useWallet } from '../wallet/wallet.tsx'
import { WalletArea } from './WalletArea.tsx'
import { WalletChoice } from './WalletChoice.tsx'

const PHASES: Record<string, string> = {
  morning: 'Morning session',
  lunch: 'Lunch break',
  afternoon: 'Afternoon session',
  afterClose: 'After close',
  night: 'Night',
  lateNight: 'Late night to pre-open',
}

/**
 * What every page has: the notice that this is a simulation, the name, the trading pages, the
 * clock of the simulated day, the wallet, and at the foot of the page one link, to the pages
 * that explain how the desk works, which link to one another. A visitor whose requests come from the United States
 * is told under the notice that nothing opens from there, and what can still be done. While
 * stocks are shut for the night, a line under it says when they open, and offers the
 * currency pair, which trades.
 */
export function Shell(props: {
  readonly appName: string
  readonly page: PageId
  readonly onPage: (page: PageId) => void
  readonly clock: Wire<Pick<SymbolsView, 'day' | 'phase' | 'jst'>> | undefined
  readonly localChain: boolean
  /** Whether the desk takes no opening from where this visitor's requests come from: the United States. */
  readonly notHere: boolean
  /** While stocks are shut: how many real minutes until they open. Null: they are open. */
  readonly stocksOpenIn: number | null
  /** What the night's line offers: the currency pair on the Trade page. */
  readonly onTradeFx: () => void
  /** Opens the four steps of a first trade. */
  readonly onStartHere: () => void
  /** Whether the masthead offers Start here: until the wallet has a first fill. The pages on how the desk works always do. */
  readonly startHereInMasthead: boolean
  readonly children: ReactNode
}) {
  const wallet = useWallet()
  return (
    <div className="shell">
      {/* The first stop of the keyboard: past the pages and the wallet, to the page itself. */}
      <a
        className="skip"
        href={`#${props.page}`}
        onClick={(event) => {
          event.preventDefault()
          document.querySelector('main')?.focus()
        }}
      >
        Skip to the page
      </a>
      <p className="notice" role="note">
        Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives
        or money are involved. Not an offer of any financial product or service.
      </p>
      {props.notHere && (
        <p className="notice notice-here" role="status">
          {NOT_IN_THE_UNITED_STATES}
        </p>
      )}
      {props.stocksOpenIn !== null && (
        <p className="notice notice-night" role="status">
          Stocks are shut for the night. They open at {STOCKS_OPEN_AT} simulated time, in about{' '}
          <span className="num">{props.stocksOpenIn}</span> min: until then a stock position only
          closes.{' '}
          <a
            href="#trade"
            onClick={() => {
              props.onTradeFx()
            }}
          >
            Trade USD/JPY
          </a>
        </p>
      )}
      {wallet.notice && (
        <p className="notice notice-wallet" role="status">
          {wallet.notice}{' '}
          <button type="button" className="link" onClick={wallet.closeNotice}>
            Dismiss
          </button>
        </p>
      )}
      <header className="masthead">
        <a
          className="wordmark"
          href="#trade"
          onClick={() => {
            props.onPage('trade')
          }}
        >
          <svg viewBox="0 0 32 20" aria-hidden="true" className="wordmark-mark">
            <path d="M2 12h28M2 6v12M30 6v12" stroke="currentColor" strokeWidth="1.6" fill="none" />
            <path d="M20 1l-3.4 6.4h6.8z" fill="var(--vermilion)" />
            <path d="M20 7v8" stroke="var(--vermilion)" strokeWidth="1.6" />
          </svg>
          <span>{props.appName}</span>
        </a>
        <nav aria-label="Pages" className="pages-nav">
          <PageLinks pages={TRADING} page={props.page} onPage={props.onPage} />
          {props.startHereInMasthead && (
            <button type="button" className="link start-here-link" onClick={props.onStartHere}>
              Start here
            </button>
          )}
        </nav>
        <div className="clock" aria-live="off">
          {props.clock ? (
            <>
              <span className="label">
                Simulated Tokyo time · <span className="nowrap">day {props.clock.day}</span>
              </span>
              <span className="clock-time num">{props.clock.jst}</span>
              <span className="clock-phase">{PHASES[props.clock.phase] ?? props.clock.phase}</span>
            </>
          ) : (
            <span className="label">The desk does not answer</span>
          )}
        </div>
        <WalletArea wallet={wallet} localChain={props.localChain} />
      </header>
      <main tabIndex={-1}>
        {HOW_IT_WORKS.includes(props.page) && (
          <nav aria-label={`How ${props.appName} works`} className="how-nav">
            <span className="label">How {props.appName} works</span>
            <PageLinks pages={HOW_IT_WORKS} page={props.page} onPage={props.onPage} />
            <button type="button" className="link start-here-link" onClick={props.onStartHere}>
              Start here
            </button>
          </nav>
        )}
        {props.children}
      </main>
      <footer className="foot">
        <a
          href="#about"
          onClick={() => {
            props.onPage('about')
          }}
        >
          How {props.appName} works
        </a>
      </footer>
      <WalletChoice />
    </div>
  )
}

/** The links of a list of pages, with the page on show marked. */
function PageLinks(props: {
  readonly pages: readonly PageId[]
  readonly page: PageId
  readonly onPage: (page: PageId) => void
}) {
  return (
    <ul className="pages">
      {props.pages.map((id) => (
        <li key={id}>
          <a
            href={`#${id}`}
            aria-current={props.page === id ? 'page' : undefined}
            onClick={() => {
              props.onPage(id)
            }}
          >
            {NAMES[id]}
          </a>
        </li>
      ))}
    </ul>
  )
}
