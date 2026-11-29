import { NOT_IN_THE_UNITED_STATES } from '@desk/sdk/client'
import type { SymbolsView, Wire } from '../types.ts'
import type { ReactNode } from 'react'
import { short } from '../format.ts'
import { useWallet } from '../wallet/wallet.tsx'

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
 * What every page has: the notice that this is a simulation, the name, the pages, the clock
 * of the simulated day, and the wallet. A visitor whose requests come from the United States
 * is told under the notice that nothing opens from there, and what can still be done.
 */
export function Shell(props: {
  readonly appName: string
  readonly page: PageId
  readonly onPage: (page: PageId) => void
  readonly clock: Wire<Pick<SymbolsView, 'day' | 'phase' | 'jst'>> | undefined
  readonly localChain: boolean
  /** Whether the desk takes no opening from where this visitor's requests come from: the United States. */
  readonly notHere: boolean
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
        <nav aria-label="Pages">
          <ul className="pages">
            {PAGES.map(([id, name]) => (
              <li key={id}>
                <a
                  href={`#${id}`}
                  aria-current={props.page === id ? 'page' : undefined}
                  onClick={() => {
                    props.onPage(id)
                  }}
                >
                  {name}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="clock" aria-live="off">
          {props.clock ? (
            <>
              <span className="label">Simulated Tokyo time · day {props.clock.day}</span>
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
              {wallet.hasBrowserWallet && (
                <button
                  type="button"
                  className="quiet"
                  onClick={wallet.connect}
                  disabled={wallet.connecting}
                >
                  Connect a wallet
                </button>
              )}
              {wallet.problem && (
                <span className="label" role="status" title={wallet.problem}>
                  Not connected
                </span>
              )}
              {props.localChain && (
                <button type="button" className="quiet" onClick={wallet.connectLocal}>
                  Use a test wallet
                </button>
              )}
              {!wallet.hasBrowserWallet && !props.localChain && (
                <span className="label">No wallet in this browser</span>
              )}
            </>
          )}
        </div>
      </header>
      <main tabIndex={-1}>{props.children}</main>
    </div>
  )
}
