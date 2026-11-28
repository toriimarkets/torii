import { useRisk } from '../api/hooks.ts'
import { BandRuler } from '../components/BandRuler.tsx'
import { Meter } from '../components/Meter.tsx'
import { Fact, Facts, Page, Section, Waiting } from '../components/Page.tsx'
import { leverage, percent, price, usd } from '../format.ts'
import { until } from '../time.ts'
import type { RiskView, SymbolsView, SymbolView, Wire } from '../types.ts'
import { useRulerSize } from '../useRulerSize.ts'

const CLASS = { fx: 'The currency pair', index: 'The index', stock: 'Stocks' } as const
const big = (value: string | null): bigint | null => (value === null ? null : BigInt(value))
const share = (used: bigint | null, budget: bigint): string =>
  used === null || budget <= 0n ? 'not known' : percent((used * 10_000n) / budget, 1)

/**
 * The Risk page: what the worst of the scenarios would cost the desk now, the three budgets
 * that bound it, what each symbol uses of its budget, and the sources behind each price.
 * It is public: a client can see what stands behind the counterparty.
 */
export function Risk(props: { readonly symbols: Wire<SymbolsView> }) {
  const risk = useRisk()
  const lede =
    'The desk is the counterparty of every client, and bears whatever a client loses beyond the margin. The worst-case loss is decided first: three budgets bound it. The budget of each side of each symbol is held by the contracts, which settle no fill that would take a side past it, and they hold each side of a stock to half the disaster budget as well. The risk kernel counts the whole book against the disaster budget and against the third, for every symbol going the same way at once, and signs no fill that would pass either.'
  if (!risk.data) {
    return (
      <Page title="Risk" lede={lede}>
        <Waiting failed={risk.isError} what="the risk figures" />
      </Page>
    )
  }
  const view = risk.data
  const worst = big(view.worstCase)
  const disaster = BigInt(view.budgets.disaster.budget)
  const single = BigInt(view.budgets.singleSymbol)
  const same = BigInt(view.budgets.sameDirection.budget)
  // The fullest side of any one symbol, by the risk kernel's count.
  let fullest: { name: string; side: string; used: bigint } | null = null
  for (const line of view.symbols) {
    const name = props.symbols.symbols.find((one) => one.id === line.symbolId)?.name ?? ''
    for (const [side, used] of [
      ['long', big(line.usedLong)],
      ['short', big(line.usedShort)],
    ] as const) {
      if (used !== null && (fullest === null || used > fullest.used)) fullest = { name, side, used }
    }
  }
  return (
    <Page title="Risk" lede={lede}>
      <Facts>
        <Fact
          label="If the worst scenario happened now"
          large
          note="What the desk would lose beyond the clients' margins, by the risk kernel's count of the whole book: the largest of the scenario losses below. Like every amount on this page, it is in test collateral, which has no value."
        >
          {worst === null ? 'Not known' : usd(worst, 0)}
        </Fact>
        <Fact label="Disaster budget">{usd(disaster, 0)}</Fact>
        <Fact label="Capital the budgets are a share of">{usd(view.capital, 0)}</Fact>
        <Fact label="Insurance fund">{usd(view.insuranceFund, 0)}</Fact>
        <Fact label="Desk capital in the vault">{usd(view.deskCapitalInVault, 0)}</Fact>
      </Facts>

      <Section
        title="The three budgets"
        note="Each is a share of capital, set before any position exists. The bar is what is used. The mark on the last one is the worst case of this moment."
      >
        <div className="blocks">
          <Budget
            title="One symbol, one side"
            what="A stock locks at its limit for two days and moves another one and a half limits on the third."
            used={fullest?.used ?? null}
            budget={single}
            detail={
              fullest === null
                ? 'The risk kernel could not count it just now.'
                : fullest.used > 0n
                  ? `The fullest is the ${fullest.side} side of ${fullest.name}.`
                  : 'No side of any symbol uses any of it.'
            }
          />
          <Budget
            title="Same direction, everything up"
            what="Every stock locks at its upper limit for two days, and the index and the currency pair gap up with them."
            used={big(view.budgets.sameDirection.up)}
            budget={same}
          />
          <Budget
            title="Same direction, everything down"
            what="The same, with everything going down."
            used={big(view.budgets.sameDirection.down)}
            budget={same}
          />
          <Budget
            title="Disaster"
            what="Two stocks lock at their limit for two days, and on the third both run the full four-times limit: the two that would cost the most."
            used={big(view.budgets.disaster.used)}
            budget={disaster}
            tick={worst}
            accent
          />
        </div>
      </Section>

      <Section
        title="Each symbol"
        note="What the long side and the short side use of the symbol's budget. The bar is the risk kernel's count of the book today, which adds the cost of closing. The tick is the contracts' count, made when each position was opened: the backstop."
      >
        <div className="blocks">
          {view.symbols.map((line) => {
            const symbol = props.symbols.symbols.find((one) => one.id === line.symbolId)
            return symbol ? (
              <SymbolBlock
                key={line.symbolId}
                line={line}
                symbol={symbol}
                nowMs={props.symbols.timeMs}
              />
            ) : null
          })}
        </div>
      </Section>

      <Section
        title="Reference prices and their sources"
        note="A reference price comes from several sources. One that is far from the others is dropped for that moment, and a price that rests on too few is no price. SIM: every source here is simulated."
      >
        <table className="ledger stacks">
          <thead>
            <tr>
              <th>Symbol</th>
              <th className="r">Reference price</th>
              <th>In</th>
              <th>Dropped for being off the market</th>
              <th>Silent</th>
            </tr>
          </thead>
          <tbody>
            {view.symbols.map((line) => {
              const symbol = props.symbols.symbols.find((one) => one.id === line.symbolId)
              return (
                <tr key={line.symbolId}>
                  <td data-label="Symbol">{symbol?.name ?? line.symbolId}</td>
                  <td data-label="Reference price" className="r num">
                    {price(line.mark, symbol?.kind ?? 'stock')}
                  </td>
                  <td data-label="In" className="num long">
                    {line.adopted.length === 0 ? 'None' : line.adopted.join(', ')}
                  </td>
                  <td
                    data-label="Dropped"
                    className={line.outliers.length > 0 ? 'num strong' : 'num'}
                  >
                    {line.outliers.join(', ')}
                  </td>
                  <td data-label="Silent" className="num soft">
                    {line.silent.join(', ')}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </Section>

      <Section
        title="Liquidity providers"
        note="What the desk hedges, it hedges with these providers, and it does not lean on one more than it has decided to. SIM: the providers are simulated and have fictional names."
      >
        {view.providers.length === 0 ? (
          <p className="prose">The desk holds no hedge with any provider right now.</p>
        ) : (
          <table className="ledger stacks">
            <thead>
              <tr>
                <th>Provider</th>
                <th className="r">Margin used, of what it allows</th>
                <th>Hedges it holds</th>
              </tr>
            </thead>
            <tbody>
              {view.providers.map((provider) => (
                <tr key={provider.lpId}>
                  <td data-label="Provider" className="num">
                    {provider.lpId}
                  </td>
                  <td data-label="Margin used" className="r num">
                    {percent(provider.marginUseBps, 1)}
                  </td>
                  <td data-label="Hedges it holds" className="long">
                    {provider.shares.map((part) => (
                      <span key={part.assetClass} className="line">
                        {CLASS[part.assetClass]}:{' '}
                        <span className="num">{usd(part.notional, 0)}</span>, which is{' '}
                        <span className="num">{percent(part.shareBps, 0)}</span> of the desk's
                        hedges there{part.atLimit ? ', and at its limit' : ''}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <ul className="lines">
          {view.hedges.map((hedge) => (
            <li key={hedge.assetClass}>
              <span className="when">
                {CLASS[hedge.assetClass]} · <span className="num">{usd(hedge.notional, 0)}</span> of
                hedges · {hedge.providers} providers
              </span>
              {hedge.note}
            </li>
          ))}
        </ul>
      </Section>
    </Page>
  )
}

function Budget(props: {
  readonly title: string
  /** The scenario the budget is for, in a sentence. */
  readonly what: string
  readonly used: bigint | null
  readonly budget: bigint
  readonly detail?: string
  readonly tick?: bigint | null
  readonly accent?: boolean
}) {
  const { used, budget } = props
  return (
    <div className="block">
      <div>
        <div className="block-head">
          <h3>{props.title}</h3>
        </div>
        <p className="note">{props.what}</p>
      </div>
      <div className="metered">
        <Meter
          used={used}
          budget={budget}
          label={`${props.title}: used of the budget`}
          {...(props.tick === undefined ? {} : { tick: props.tick })}
          {...(props.accent ? { accent: true } : {})}
        />
        <p className="meter-line num">
          <span>
            {used === null ? 'Not known' : usd(used, 0)} of {usd(budget, 0)}
          </span>
          <span>{used === null ? '' : share(used, budget)}</span>
        </p>
        {props.detail && <p className="note">{props.detail}</p>}
        {props.tick !== undefined && props.tick !== null && (
          <p className="note">
            The mark is the worst case now, <span className="num">{usd(props.tick, 0)}</span>: the
            largest of the scenario losses.
          </p>
        )}
      </div>
    </div>
  )
}

function SymbolBlock(props: {
  readonly line: Wire<RiskView>['symbols'][number]
  readonly symbol: Wire<SymbolView>
  /** The desk's time now. */
  readonly nowMs: number
}) {
  const { line, symbol, nowMs } = props
  const [ref, wide] = useRulerSize<HTMLElement>()
  const budget = BigInt(line.budget)
  return (
    <div className="block">
      <div>
        <div className="block-head">
          <h3>{symbol.name}</h3>
          <span className="label">
            Budget of a side <span className="num">{usd(budget, 0)}</span>
          </span>
        </div>
        <div className="metered" style={{ marginTop: 'var(--s3)' }}>
          {(
            [
              ['Long', big(line.usedLong), BigInt(line.countedLong), symbol.maxLeverageX100?.long],
              [
                'Short',
                big(line.usedShort),
                BigInt(line.countedShort),
                symbol.maxLeverageX100?.short,
              ],
            ] as const
          ).map(([side, used, counted, most]) => {
            const which = side === 'Long' ? 'long' : 'short'
            const over = line.over.find((one) => one.side === which)
            return (
              <div key={side} className="metered">
                <p className="meter-line num">
                  <span>
                    {used === null
                      ? `${side}: not known`
                      : `${side}: ${usd(used, 0)} used, ${share(used, budget)}`}
                  </span>
                  <span>Most leverage {most === undefined ? '—' : leverage(most)}</span>
                </p>
                <Meter
                  used={used}
                  budget={budget}
                  tick={counted}
                  label={`${symbol.name}, ${side.toLowerCase()} side: used of its budget`}
                />
                {line.places && (
                  <p className="note num">
                    {line.places[which]} / {line.places.most} positions
                  </p>
                )}
                {over && (
                  <p className="note">
                    Over its budget by <span className="num">{percent(over.giveUpBps)}</span> as it
                    was last counted. Every position on this side gives up that share
                    {over.owing === 0
                      ? ', and none of them still owes any that the desk could take.'
                      : `: ${over.owing} still ${over.owing === 1 ? 'owes' : 'owe'} it, and the desk reduces them ${until(over.reducesAtMs, nowMs)}.`}
                  </p>
                )}
              </div>
            )
          })}
        </div>
      </div>
      <figure className="block-ruler" ref={ref}>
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
    </div>
  )
}
