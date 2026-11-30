import { NOT_IN_THE_UNITED_STATES } from '@desk/sdk/client'
import type { SymbolsView, Wire } from '../types.ts'
import type { ReactNode } from 'react'
import { short } from '../format.ts'
import { STOCKS_OPEN_AT } from '../opens.ts'
import { splitProblem } from '../wallet/problems.ts'
import { useWallet } from '../wallet/wallet.tsx'
import { WalletChoice } from './WalletChoice.tsx'

const PHASES: Record<string, string> = {
  morning: 'Morning session',
  lunch: 'Lunch break',
  afternoon: 'Afternoon session',
  afterClose: 'After close',
  night: 'Night',
  lateNight: 'Late night to pre-open',
}

export const PAGES = [
  ['trade', 'Trade'],
  ['portfolio', 'Portfolio'],
  ['markets', 'Markets'],
  ['risk', 'Risk'],
  ['books', 'Books'],
  ['drills', 'Drills'],
  ['stats', 'Stats'],
  ['about', 'About'],
] as const
export type PageId = (typeof PAGES)[number][0]

/**
 * The pages in the groups the masthead shows: a client's own, the desk's view of itself, which anybody may read, and
 * the page about the site.
 */
const GROUPS: readonly { readonly label: string | null; readonly pages: readonly PageId[] }[] = [
  { label: null, pages: ['trade', 'portfolio', 'markets'] },
  { label: 'Desk view, shown in public', pages: ['risk', 'books', 'drills', 'stats'] },
  { label: null, pages: ['about'] },
]
const NAMES: Readonly<Record<PageId, string>> = Object.fromEntries(PAGES) as Record<PageId, string>

/**
 * What every page has: the notice that this is a simulation, the name, the pages, the clock
 * of the simulated day, and the wallet. A visitor whose requests come from the United States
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
          {GROUPS.map((group) => (
            <div key={group.pages.join()} className="pages-group">
              {group.label && <span className="label pages-label">{group.label}</span>}
              <ul className="pages">
                {group.pages.map((id) => (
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
            </div>
          ))}
          <button type="button" className="link start-here-link" onClick={props.onStartHere}>
            Start here
          </button>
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
        <div className="wallet">
          {wallet.address ? (
            <button type="button" className="quiet" onClick={wallet.disconnect}>
              <span className="onchain num">{short(wallet.address)}</span>
              <span className="visually-hidden">. Disconnect</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                className="quiet"
                onClick={wallet.connect}
                disabled={wallet.connecting}
              >
                Connect a wallet
              </button>
              {wallet.problem && (
                <span className="label" role="status" title={splitProblem(wallet.problem).sentence}>
                  Not connected
                </span>
              )}
              {props.localChain && (
                <button type="button" className="quiet" onClick={wallet.connectLocal}>
                  Use a test wallet
                </button>
              )}
            </>
          )}
        </div>
      </header>
      <main tabIndex={-1}>{props.children}</main>
      <WalletChoice />
    </div>
  )
}
