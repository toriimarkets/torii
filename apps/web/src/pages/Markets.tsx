import { BandRuler } from '../components/BandRuler.tsx'
import { Page, Section } from '../components/Page.tsx'
import { leverage, percent, price } from '../format.ts'
import { nowOf } from '../now.ts'
import { spreadText } from '../spread.ts'
import { simTime } from '../time.ts'
import type { ConfigView, SymbolsView, SymbolView, Wire } from '../types.ts'
import { useRulerSize } from '../useRulerSize.ts'

const STRESS = ['As usual', 'On alert', 'Near its limit', 'Locked at its limit'] as const
const STOCKS_MAY = {
  open: 'Open',
  reduced: 'Open, smaller size, wider spread',
  paused: 'No trading',
  closeOnly: 'Close only',
} as const

const clock = (minute: number): string => {
  const inDay = minute % 1_440
  return `${String(Math.floor(inDay / 60)).padStart(2, '0')}:${String(inDay % 60).padStart(2, '0')}`
}
/** A stretch of real time: whole minutes as minutes, anything else in seconds. */
const real = (seconds: number): string =>
  seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${Math.round(seconds)} s`

/**
 * The Markets page: where the simulated day stands, what can be done in every symbol right
 * now, and the band of each stock.
 */
export function Markets(props: {
  readonly config: ConfigView
  readonly symbols: Wire<SymbolsView>
}) {
  const { config, symbols } = props
  const at = simTime(config, symbols.timeMs)
  const day = config.phases.reduce((sum, phase) => sum + phase.seconds, 0)
  const daySession = config.phases
    .filter((phase) => phase.stocks === 'open' || phase.stocks === 'reduced')
    .reduce((sum, phase) => sum + phase.seconds, 0)
  const stocks = symbols.symbols.filter((symbol) => symbol.kind === 'stock')
  const phaseNow = config.phases.find((phase) => phase.id === symbols.phase)
  return (
    <Page
      title="Markets"
      lede="Where the simulated day stands, what can be done in every symbol at this moment, and the band each stock may trade in today. Every price here is simulated."
    >
      <Section
        title={`Simulated day ${symbols.day}`}
        note={`One simulated Tokyo trading day takes ${Math.round(config.daySeconds / 60)} minutes of real time. The strip is the day, and each phase is as wide as the real time it takes.`}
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
        <p className="plain">
          A stock position can be opened in the day session only, which is the first{' '}
          {percent(Math.round((daySession * 10_000) / day), 0)} of the day. The contracts work that
          out from the time of the block, so nobody has to switch it. At night a stock position can
          be closed and not opened, and in the minute after the close stocks do not trade.
        </p>
      </Section>

      <Section
        title="Every symbol"
        note="What a client can do now is the state the limits contract holds, narrowed by the session and by what the risk kernel sees."
      >
        <table className="ledger stacks heads-wrap">
          <thead>
            <tr>
              <th>Symbol</th>
              <th>Now</th>
              <th>Stress level</th>
              <th className="r">Reference price</th>
              <th className="r" title="What the desk buys at">
                You sell at
              </th>
              <th className="r" title="What the desk sells at">
                You buy at
              </th>
              <th className="r">Spread</th>
              <th className="r">Limit used</th>
              <th className="r">Most leverage, long</th>
              <th className="r">Short</th>
            </tr>
          </thead>
          <tbody>
            {symbols.symbols.map((symbol) => {
              const now = nowOf(symbol)
              return (
                <tr key={symbol.id}>
                  <td data-label="Symbol">
                    <span className="num soft">{symbol.code}</span> {symbol.name}
                  </td>
                  <td data-label="Now" className={now.can === 'open' ? undefined : 'strong'}>
                    {now.label}
                  </td>
                  <td data-label="Stress level">{STRESS[symbol.stress]}</td>
                  <td data-label="Reference price" className="r num">
                    {price(symbol.mark, symbol.kind)}
                  </td>
                  <td data-label="You sell at" className="r num">
                    {price(symbol.bid, symbol.kind)}
                  </td>
                  <td data-label="You buy at" className="r num">
                    {price(symbol.ask, symbol.kind)}
                  </td>
                  <td data-label="Spread" className="r num">
                    {spreadText(symbol.bid, symbol.ask, symbol.kind)}
                  </td>
                  <td data-label="Limit used" className="r num">
                    {symbol.kind === 'stock'
                      ? `${percent(symbol.limitUsedBps, 0)}${symbol.limitSide ? ` ${symbol.limitSide}` : ''}`
                      : ''}
                  </td>
                  <td data-label="Most leverage, long" className="r num">
                    {symbol.maxLeverageX100 ? leverage(symbol.maxLeverageX100.long) : '—'}
                  </td>
                  <td data-label="Most leverage, short" className="r num">
                    {symbol.maxLeverageX100 ? leverage(symbol.maxLeverageX100.short) : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </Section>

      <Section
        title="The band of each stock"
        note="From limit down to limit up, as the limits contract holds it for the day, with the price on it. A second line under a ruler is tomorrow's band, once it is announced."
      >
        <div className="rulers">
          {stocks.map((symbol) => (
            <StockRuler key={symbol.id} symbol={symbol} />
          ))}
        </div>
      </Section>
    </Page>
  )
}

function StockRuler(props: { readonly symbol: Wire<SymbolView> }) {
  const { symbol } = props
  const [ref, wide] = useRulerSize<HTMLElement>()
  const now = nowOf(symbol)
  return (
    <figure ref={ref}>
      <figcaption>
        <strong>{symbol.name}</strong>
        <span className="label">{now.label}</span>
      </figcaption>
      <BandRuler
        size={wide === 'full' ? 'compact' : wide}
        accent={false}
        kind={symbol.kind}
        low={BigInt(symbol.band.low)}
        high={BigInt(symbol.band.high)}
        price={symbol.mark === null ? null : BigInt(symbol.mark)}
        nextLow={BigInt(symbol.band.nextLow)}
        nextHigh={BigInt(symbol.band.nextHigh)}
        day={symbol.band.day}
        lock={symbol.lock}
      />
    </figure>
  )
}
