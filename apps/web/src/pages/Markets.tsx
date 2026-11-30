import { Page, Section } from '../components/Page.tsx'
import { leverage, price } from '../format.ts'
import { nowOf } from '../now.ts'
import { spreadText } from '../spread.ts'
import { simTime } from '../time.ts'
import type { ConfigView, SymbolsView, Wire } from '../types.ts'

const STOCKS_MAY = {
  open: 'Open',
  reduced: 'Open, smaller size, wider spread',
  paused: 'No trading',
  closeOnly: 'Close only',
} as const

/** What a symbol's level says to a client: that it is near its daily limit, or locked at it. Below that, nothing. */
const AT_THE_LIMIT: Readonly<Partial<Record<number, string>>> = {
  2: 'Near its limit',
  3: 'Locked at its limit',
}

const clock = (minute: number): string => {
  const inDay = minute % 1_440
  return `${String(Math.floor(inDay / 60)).padStart(2, '0')}:${String(inDay % 60).padStart(2, '0')}`
}
/** A stretch of real time: whole minutes as minutes, anything else in seconds. */
const real = (seconds: number): string =>
  seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${Math.round(seconds)} s`

/**
 * The Markets page, as an exchange's list of markets: every symbol in one table at the top, with its price, the two
 * prices a client trades at and the spread, what it takes now, today's band and the most leverage; a symbol's name
 * leads to its Trade page. Under it, the simulated day: its phases, the time of each, and what each lets a client do.
 */
export function Markets(props: {
  readonly config: ConfigView
  readonly symbols: Wire<SymbolsView>
  /** Goes to the Trade page with a symbol chosen. */
  readonly onTrade: (symbolId: number) => void
}) {
  const { config, symbols } = props
  const at = simTime(config, symbols.timeMs)
  const phaseNow = config.phases.find((phase) => phase.id === symbols.phase)
  return (
    <Page title="Markets" lede="Every price here is simulated, in simulated Tokyo time.">
      <Section title="All symbols">
        <table className="ledger stacks heads-wrap markets">
          <thead>
            <tr>
              <th>Symbol</th>
              <th className="r">Price</th>
              <th className="r">Sell</th>
              <th className="r">Buy</th>
              <th className="r">Spread</th>
              <th>Now</th>
              <th className="r">Today&apos;s band</th>
              <th className="r">Most leverage, long / short</th>
            </tr>
          </thead>
          <tbody>
            {symbols.symbols.map((symbol) => {
              const now = nowOf(symbol)
              const limit = now.can === 'frozen' ? undefined : AT_THE_LIMIT[symbol.stress]
              return (
                <tr key={symbol.id}>
                  <td data-label="Symbol" className="m-name">
                    <button
                      type="button"
                      className="row-link"
                      onClick={() => {
                        props.onTrade(symbol.id)
                      }}
                    >
                      {symbol.name}
                    </button>{' '}
                    <span className="num soft">{symbol.code}</span>
                  </td>
                  <td data-label="Price" className="r num strong m-price">
                    {price(symbol.mark, symbol.kind)}
                  </td>
                  <td data-label="Sell" className="r num down m-sell">
                    {price(symbol.bid, symbol.kind)}
                  </td>
                  <td data-label="Buy" className="r num up m-buy">
                    {price(symbol.ask, symbol.kind)}
                  </td>
                  <td data-label="Spread" className="r num m-spread">
                    {spreadText(symbol.bid, symbol.ask, symbol.kind)}
                  </td>
                  <td data-label="Now" className={now.can === 'open' ? 'm-now' : 'm-now strong'}>
                    {now.label}
                    {limit !== undefined && <span className="soft">, {limit.toLowerCase()}</span>}
                  </td>
                  <td data-label="Today's band" className="r num m-band">
                    {price(symbol.band.low, symbol.kind)} – {price(symbol.band.high, symbol.kind)}
                  </td>
                  <td data-label="Most leverage, long / short" className="r num m-leverage">
                    {symbol.maxLeverageX100
                      ? `${leverage(symbol.maxLeverageX100.long)} / ${leverage(symbol.maxLeverageX100.short)}`
                      : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </Section>

      <Section
        title={`Simulated day ${symbols.day}`}
        note={`One simulated trading day takes ${Math.round(config.daySeconds / 60)} minutes of real time.`}
      >
        <figure className="strip">
          <div
            className="strip-bar"
            role="img"
            aria-label={`The simulated day. It is ${symbols.jst}${phaseNow ? `, ${phaseNow.label}` : ''}.`}
          >
            {config.phases.map((phase, index) => (
              <span
                key={phase.id}
                className={
                  phase.stocks === 'paused'
                    ? 'strip-phase is-paused'
                    : phase.stocks === 'closeOnly'
                      ? 'strip-phase is-closed'
                      : 'strip-phase'
                }
                style={{ flex: `${phase.seconds} 1 0` }}
              >
                <span className="strip-number num">{index + 1}</span>
              </span>
            ))}
            {at && (
              <span className="strip-now" style={{ left: `${(at.share * 100).toFixed(2)}%` }}>
                <span
                  className={
                    at.share < 0.08
                      ? 'strip-now-label is-left num'
                      : at.share > 0.92
                        ? 'strip-now-label is-right num'
                        : 'strip-now-label num'
                  }
                >
                  {symbols.jst.slice(0, 5)}
                </span>
              </span>
            )}
          </div>
        </figure>
        <table className="ledger stacks strip-table">
          <thead>
            <tr>
              <th>Phase</th>
              <th>Simulated time, Tokyo</th>
              <th>Real time</th>
              <th>Stocks</th>
              <th>Japan 225 and USD/JPY</th>
            </tr>
          </thead>
          <tbody>
            {config.phases.map((phase, index) => (
              <tr key={phase.id} className={phase.id === symbols.phase ? 'is-now' : undefined}>
                <td data-label="Phase">
                  <span className="num soft">{index + 1}</span> {phase.label}
                  {phase.id === symbols.phase ? ', now' : ''}
                </td>
                <td data-label="Simulated time, Tokyo" className="num">
                  {clock(phase.jstStartMinute)} to {clock(phase.jstEndMinute)}
                </td>
                <td data-label="Real time" className="num">
                  {real(phase.seconds)}
                </td>
                <td data-label="Stocks">{STOCKS_MAY[phase.stocks]}</td>
                <td data-label="Japan 225 and USD/JPY">
                  {phase.indexFxPauseSeconds > 0
                    ? `Open, with a pause of ${real(phase.indexFxPauseSeconds)}`
                    : 'Open'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </Page>
  )
}
