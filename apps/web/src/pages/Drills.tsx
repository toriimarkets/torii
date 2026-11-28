import { useDrills } from '../api/hooks.ts'
import { Page, Section, Waiting } from '../components/Page.tsx'
import { simText } from '../time.ts'
import type { ConfigView, DrillsView, SymbolsView, Wire } from '../types.ts'

type Logged = Wire<DrillsView>['log'][number]

/** What each drill does and what must be seen when it runs, after `docs/DRILLS.md`: change the two together. */
const DRILLS = [
  [
    'lp-outlier',
    'One liquidity provider quotes 1.5% off the market for 20 seconds.',
    'The provider is dropped from the reference price, which does not move with it. No position is reduced.',
  ],
  [
    'hedge-reject',
    'The providers reject half of the hedge orders for 60 seconds.',
    'An order whose hedge is rejected is refused. Nothing is filled unhedged.',
  ],
  [
    'lp-disconnect',
    'The main stock provider is unreachable for 3 minutes.',
    'Stock orders are hedged at the second provider. With both gone, no stock order is filled, and stocks are closed to new positions after a minute.',
  ],
  [
    'fast-market',
    'Every price moves four times as much as usual for 2 minutes.',
    'Wider spreads, no fill without a hedge, a quote that stands for one second, and the largest size not quoted.',
  ],
  [
    'limit-lock',
    'The stock set aside for it sits at its limit with no trade for two simulated days and opens on the third with a gap. Only the desk’s own labelled bots hold positions in that stock.',
    'The stock is frozen. Positions with nothing left at the limit are taken over. On the third day what was taken over is closed. The loss is inside the budget of that side of the stock, and the insurance fund pays it as far as the fund reaches, desk capital the rest.',
  ],
  [
    'budget-full',
    'Labelled bot accounts buy one stock at full leverage until its budget is full.',
    'The next order at full leverage is refused, with the leverage that still fits. The same order with that much more margin is accepted.',
  ],
  [
    'kernel-down',
    "The risk kernel's process is stopped.",
    'No order is filled, to open or to close: nothing settles without its signature. Started again, it signs again.',
  ],
] as const

/**
 * The Drills page: what is running now, what each drill is there to show, and every event of
 * the simulated market that has begun. Nothing that is still ahead is shown: the open API
 * does not say it, because a limit lock is three days of prices to come.
 */
export function Drills(props: {
  readonly config: ConfigView
  readonly symbols: Wire<SymbolsView>
}) {
  const { config, symbols } = props
  const drills = useDrills()
  const lede =
    'A drill makes something go wrong on purpose, so that the desk can be seen to deal with it. The simulator runs five of them by itself, on a calendar. Two are started by the operator.'
  if (!drills.data) {
    return (
      <Page title="Drills" lede={lede}>
        <Waiting failed={drills.isError} what="the drills" />
      </Page>
    )
  }
  const view = drills.data
  const now = symbols.timeMs
  const nameOf = (symbolId: number): string =>
    symbols.symbols.find((one) => one.id === symbolId)?.name ?? `symbol ${symbolId}`
  const running = view.log.filter((entry) => stateOf(entry, now, symbols.day) === 'Running now')
  return (
    <Page title="Drills" lede={lede}>
      <Section
        title="Running now"
        note="A simulated day takes half an hour, so every real day sees every drill of the calendar. When the limit lock comes, in which stock and at which limit, is not shown before it begins: a lock is three simulated days of prices to come."
      >
        <ul className="lines">
          {running.map((entry, index) => (
            <li key={`running-${index}`}>
              <span className="when">
                <span className="mark-now">Running now</span> · {windowOf(config, entry)}
              </span>
              {describe(entry, nameOf)}
            </li>
          ))}
          {running.length === 0 && <li>No drill is running at this moment.</li>}
        </ul>
      </Section>

      <Section title="What each drill is there to show">
        <table className="ledger stacks">
          <thead>
            <tr>
              <th>Drill</th>
              <th>What happens</th>
              <th>What must be seen</th>
            </tr>
          </thead>
          <tbody>
            {DRILLS.map(([name, happens, seen]) => (
              <tr key={name}>
                <td data-label="Drill" className="num nowrap">
                  {name}
                </td>
                <td data-label="What happens" className="long">
                  {happens}
                </td>
                <td data-label="What must be seen" className="long">
                  {seen}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section
        title="The log"
        note="Every event of the simulated market that has begun, newest first: those of the calendar and those the operator started. With each, what the chain took while it was in force: fills of orders, reductions the desk made without an order, and takeovers. For an event of one stock, that is counted in that stock."
      >
        {view.log.length === 0 ? (
          <p className="prose">No event has begun yet.</p>
        ) : (
          <table className="ledger stacks">
            <thead>
              <tr>
                <th>What</th>
                <th>When</th>
                <th>Added</th>
                <th>State</th>
                <th>The chain took meanwhile</th>
              </tr>
            </thead>
            <tbody>
              {view.log.slice(0, 120).map((entry, index) => {
                const state = stateOf(entry, now, symbols.day)
                return (
                  <tr key={`${entry.atMs}-${index}`}>
                    <td data-label="What">{describe(entry, nameOf)}</td>
                    <td data-label="When" className="num">
                      {windowOf(config, entry)}
                    </td>
                    <td data-label="Added" className="num soft">
                      {simText(config, entry.atMs)}
                    </td>
                    <td data-label="State" className={state === 'Running now' ? 'strong' : 'soft'}>
                      {state}
                    </td>
                    <td data-label="The chain took meanwhile" className="num">
                      {tookText(entry.took)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </Section>
    </Page>
  )
}

/** What the chain took while an event was in force, in words. */
function tookText(took: Logged['took']): string {
  const count = (many: number, one: string, more: string): string =>
    many === 0 ? '' : `${many} ${many === 1 ? one : more}`
  const parts = [
    count(took.fills, 'fill', 'fills'),
    count(took.forced, 'reduction by the desk', 'reductions by the desk'),
    count(took.takeovers, 'takeover', 'takeovers'),
  ].filter(Boolean)
  return parts.length === 0 ? 'Nothing' : parts.join(', ')
}

/** An event of the simulated market, in a sentence. */
function describe(entry: Logged, nameOf: (symbolId: number) => string): string {
  const { event } = entry
  switch (event.kind) {
    case 'lpOutlier':
      return `${event.lpId} quotes ${(Math.abs(event.offsetBps) / 100).toFixed(1)}% ${event.offsetBps < 0 ? 'under' : 'over'} the market.`
    case 'hedgeReject':
      return `The providers reject ${Math.round(event.rejectRate * 100)}% of the hedge orders.`
    case 'lpDisconnect':
      return `${event.lpId} is unreachable.`
    case 'fastMarket':
      return `Every price moves ${event.factor} times as much as usual.`
    case 'halt':
      return `Trading in ${nameOf(event.symbolId)} is halted.`
    case 'exDividend':
      return `${nameOf(event.symbolId)} goes ex-dividend.`
    case 'scriptedDay':
      return `${nameOf(event.symbolId)} follows a script for the day: a limit lock, or the gap after one.`
  }
}

/** When an event is in force: a stretch of time, or a simulated day. */
function windowOf(config: ConfigView, entry: Logged): string {
  const { event } = entry
  if ('fromMs' in event) {
    const seconds = Math.round((event.toMs - event.fromMs) / 1_000)
    return `${simText(config, event.fromMs)}, for ${seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`}`
  }
  return `day ${event.day}, all of it`
}

/** Every event in the log has begun: it runs now, or it is over. */
function stateOf(entry: Logged, nowMs: number, today: number): 'Running now' | 'Over' {
  const { event } = entry
  if ('fromMs' in event) return nowMs < event.toMs ? 'Running now' : 'Over'
  return event.day >= today ? 'Running now' : 'Over'
}
