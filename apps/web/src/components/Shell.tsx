import { NOT_IN_THE_UNITED_STATES } from '@desk/sdk/client'
import type { ConfigView, SymbolsView, Wire } from '../types.ts'
import { useState, type ReactNode } from 'react'
import { useAccountView } from '../api/hooks.ts'
import { usd } from '../format.ts'
import { STOCKS_OPEN_AT } from '../opens.ts'
import { HOW_IT_WORKS, NAMES, TRADING, type PageId } from '../pages.ts'
import { offerOf } from '../first-steps.ts'
import { phaseName } from '../phase-names.ts'
import { chooseTheme, useTheme } from '../theme.ts'
import { useGetTestUsdc } from '../wallet/test-usdc.ts'
import { useWallet } from '../wallet/wallet.tsx'
import { WalletArea } from './WalletArea.tsx'
import { WalletChoice } from './WalletChoice.tsx'

/** The notice on every page that this is a simulation. */
const SIMULATION =
  'Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives or money are involved. Not an offer of any financial product or service.'

/**
 * What every page has: the notice that this is a simulation, in one thin line; the top bar with the logo, the trading
 * pages, the account's balance with "Get test USDC" beside it, and the wallet; and at the foot of the page the link to the
 * pages that explain how the
 * desk works, which link to one another, and the switch of the theme. Where the line of the notice is too narrow for
 * it, as on a phone, it shows its start and opens to the whole on a tap. A visitor whose requests come from the United
 * States is told under it that nothing opens from there, and what can still be done. Off the Trade page, whose
 * symbol's bar says the session, the bar has the clock of the simulated day, and while stocks are shut for the night a
 * line says when they open, and offers the currency pair, which trades.
 */
export function Shell(props: {
  readonly appName: string
  /** The desk's settings, which "Get test USDC" needs for the deposit's permit. Undefined while the desk is not read. */
  readonly config: ConfigView | undefined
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
  readonly children: ReactNode
}) {
  const wallet = useWallet()
  const theme = useTheme()
  const account = useAccountView(wallet.address)
  const testUsdc = useGetTestUsdc(props.config)
  const [noticeOpen, setNoticeOpen] = useState(false)
  const onTrade = props.page === 'trade'
  // The collateral the account holds in the vault: free, and posted as margin.
  const balance = account.data ? BigInt(account.data.free) + BigInt(account.data.locked) : null
  // Beside the balance: the faucet's grant while the address has not had it, then a deposit while the wallet holds test
  // USDC, then nothing. The faucet pays each address once.
  const offer = offerOf(account.data)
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
      <p className="notice notice-sim" role="note">
        <button
          type="button"
          className={noticeOpen ? 'notice-line open' : 'notice-line'}
          aria-expanded={noticeOpen}
          onClick={() => {
            setNoticeOpen((was) => !was)
          }}
        >
          {SIMULATION}
        </button>
      </p>
      {props.notHere && (
        <p className="notice notice-here" role="status">
          {NOT_IN_THE_UNITED_STATES}
        </p>
      )}
      {props.stocksOpenIn !== null && !onTrade && (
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
      {/* Why test USDC could not be got, where the ticket that would say it is not on the page. */}
      {testUsdc.problem !== null && !onTrade && (
        <p className="notice notice-wallet" role="status">
          {testUsdc.problem}{' '}
          <button type="button" className="link" onClick={testUsdc.dismiss}>
            Dismiss
          </button>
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
            <path d="M20 1l-3.4 6.4h6.8z" fill="var(--brand)" />
            <path d="M20 7v8" stroke="var(--brand)" strokeWidth="1.6" />
          </svg>
          <span>{props.appName}</span>
        </a>
        <nav aria-label="Pages" className="pages-nav">
          <PageLinks pages={TRADING} page={props.page} onPage={props.onPage} />
        </nav>
        {!onTrade && (
          <div className="clock" aria-live="off">
            {props.clock ? (
              <>
                <span className="clock-time num">{props.clock.jst}</span>
                <span className="clock-phase">
                  Tokyo, simulated · day {props.clock.day} · {phaseName(props.clock.phase)}
                </span>
              </>
            ) : (
              <span className="clock-phase">The desk does not answer</span>
            )}
          </div>
        )}
        {/* With a wallet, its balance, and beside it what test USDC can still be brought in. */}
        {wallet.address !== undefined && (
          <p className="balance">
            <span className="balance-label">Balance</span>{' '}
            <span className="num">
              {balance !== null ? usd(balance) : account.isError ? '—' : 'Loading…'}
            </span>
            {offer !== null && (
              <button
                type="button"
                className="link balance-get"
                disabled={testUsdc.busy || props.config === undefined}
                onClick={testUsdc.run}
              >
                {offer === 'get'
                  ? testUsdc.busy
                    ? 'Getting test USDC…'
                    : 'Get test USDC'
                  : testUsdc.busy
                    ? 'Depositing…'
                    : 'Deposit'}
              </button>
            )}
          </p>
        )}
        <div className="masthead-end">
          <WalletArea wallet={wallet} localChain={props.localChain} />
        </div>
      </header>
      <main tabIndex={-1}>
        {HOW_IT_WORKS.includes(props.page) && (
          <nav aria-label={`How ${props.appName} works`} className="how-nav">
            <span className="label">How {props.appName} works</span>
            <PageLinks pages={HOW_IT_WORKS} page={props.page} onPage={props.onPage} />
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
        <button
          type="button"
          className="link theme-toggle"
          onClick={() => {
            chooseTheme(theme === 'dark' ? 'light' : 'dark')
          }}
        >
          {theme === 'dark' ? 'Light theme' : 'Dark theme'}
        </button>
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
