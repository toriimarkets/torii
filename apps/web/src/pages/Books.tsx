import { useRecon } from '../api/hooks.ts'
import { Meter } from '../components/Meter.tsx'
import { Addr, Tx } from '../components/Onchain.tsx'
import { Fact, Facts, Page, Section, Waiting } from '../components/Page.tsx'
import { percent, short, usd, whole } from '../format.ts'
import type { Break, ConfigView, SymbolsView, Wire } from '../types.ts'

/** A difference of each kind, in words. */
const KIND: Record<Break['kind'], string> = {
  'provider only': 'A provider has an execution the desk has not',
  'desk only': 'The desk has an execution a provider has not',
  'size or price': 'An execution differs in size or price',
  'fees or interest': 'Fees or interest differ',
  position: 'The three counts of a position differ',
  vault: 'The vault holds something other than its accounts add up to',
}

/**
 * The Books page: the statement of the desk's book for the last simulated day, how far the
 * hedges cover what clients hold, the differences reconciliation has found, and the
 * statements before it, each with the transaction that posted it.
 */
export function Books(props: { readonly config: ConfigView; readonly symbols: Wire<SymbolsView> }) {
  const { config } = props
  const recon = useRecon()
  const lede =
    "Every simulated day the desk posts a statement of its book onchain: what clients hold in each symbol, what the desk holds against it at its providers, and the mark. Before it goes out, the desk's records are held against the providers' and the chain's. A statement that went out on a day when they could not be read says so below."
  if (!recon.data) {
    return (
      <Page title="Books and reconciliation" lede={lede}>
        <Waiting failed={recon.isError} what="the books" />
      </Page>
    )
  }
  const view = recon.data
  const { report } = view
  const nameOf = (symbolId: number | null): string =>
    symbolId === null
      ? 'No symbol'
      : (props.symbols.symbols.find((one) => one.id === symbolId)?.name ?? String(symbolId))
  const held = (report?.symbols ?? []).filter(
    (line) =>
      BigInt(line.clientNet) !== 0n ||
      BigInt(line.hedgeNet) !== 0n ||
      BigInt(line.deskInventory) !== 0n,
  )
  return (
    <Page title="Books and reconciliation" lede={lede}>
      {report ? (
        <Facts>
          <Fact
            label="Last statement"
            large
            note={
              <>
                Posted by <Tx chainId={config.chainId} hash={view.txHash} /> to the attestor,{' '}
                <Addr chainId={config.chainId} address={config.contracts.recon} />.
              </>
            }
          >
            Day {report.day}
          </Fact>
          <Fact label="Desk capital it reported">{usd(report.capital.total, 0)}</Fact>
          <Fact
            label="Lines of the providers' statements held against the desk's records"
            note={report.checked ? undefined : "The desk's records could not be read that day."}
          >
            {whole(BigInt(report.statementLines))}
          </Fact>
          <Fact label="Statements so far">{view.statements}</Fact>
          <Fact label="Its hash, as the chain holds it">
            <span className="onchain nowrap" title={report.reportHash}>
              {short(report.reportHash, 8, 4)}
            </span>
          </Fact>
        </Facts>
      ) : (
        <p className="plain">
          No statement is onchain yet. The first one is posted when simulated day 0 has ended.
        </p>
      )}

      <Section
        title="Differences"
        note="A difference between two records of the same thing counts when it is found twice, five seconds apart. Nothing new is opened in its symbol until the records agree again."
      >
        {view.breaks.length === 0 ? (
          <p className="prose">
            No difference stands between the chain, the desk's books and the providers' accounts.
          </p>
        ) : (
          <>
            {/* The page's one mark in vermilion: that something differs, and how much. */}
            <p className="prose mark-now">
              {view.breaks.length === 1
                ? 'One difference stands now.'
                : `${view.breaks.length} differences stand now.`}
            </p>
            <ul className="lines">
              {view.breaks.map((one, index) => (
                <li key={`${one.kind}-${index}`}>
                  <span className="when">
                    {nameOf(one.symbolId)}
                    {one.venue ? ` · ${one.venue}` : ''} · {KIND[one.kind]}
                  </span>
                  {one.detail}
                </li>
              ))}
            </ul>
          </>
        )}
      </Section>

      <Section
        title="How far the hedges cover the clients"
        note="From the last statement: clients' net position in a symbol, what the desk holds against it at its providers, and what the desk holds for its own account, which is the hedges less the clients. The contract takes a statement only if that holds and the clients' figure is the chain's own count."
      >
        {held.length === 0 ? (
          <p className="prose">
            {report ? 'Nobody held a position when that day ended.' : 'Nothing to show yet.'}
          </p>
        ) : (
          <table className="ledger stacks">
            <thead>
              <tr>
                <th>Symbol</th>
                <th className="r">Clients, net</th>
                <th className="r">Hedges, net</th>
                <th className="r">The desk's own</th>
                <th className="r">Covered</th>
                <th>&nbsp;</th>
              </tr>
            </thead>
            <tbody>
              {held.map((line) => {
                const clients = BigInt(line.clientNet)
                const hedges = BigInt(line.hedgeNet)
                const covered = clients === 0n ? null : (hedges * 10_000n) / clients
                return (
                  <tr key={line.symbolId}>
                    <td data-label="Symbol">{nameOf(Number(line.symbolId))}</td>
                    <td data-label="Clients, net" className="r num">
                      {whole(clients)}
                    </td>
                    <td data-label="Hedges, net" className="r num">
                      {whole(hedges)}
                    </td>
                    <td data-label="The desk's own" className="r num">
                      {whole(line.deskInventory)}
                    </td>
                    <td data-label="Covered" className="r num">
                      {covered === null ? 'Nothing to cover' : percent(covered, 0)}
                    </td>
                    <td>
                      {covered !== null && (
                        <Meter
                          used={covered < 0n ? 0n : covered}
                          budget={10_000n}
                          label={`Hedges cover ${percent(covered, 0)} of the clients' position`}
                        />
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </Section>

      <Section
        title="Statements"
        note="The statements of the last simulated days, newest first. A statement that was sent by a reconciliation that stopped before it heard of the block has no transaction here: the chain has it all the same."
      >
        {view.recent.length === 0 ? (
          <p className="prose">None yet.</p>
        ) : (
          <table className="ledger stacks heads-wrap">
            <thead>
              <tr>
                <th>Simulated day</th>
                <th>Transaction</th>
                <th>Hash</th>
                <th className="r">Statement lines checked</th>
                <th className="r">Differences in it</th>
                <th className="r">Capital reported</th>
              </tr>
            </thead>
            <tbody>
              {view.recent.map((line) => (
                <tr key={line.day}>
                  <td data-label="Simulated day" className="num">
                    Day {line.day}
                  </td>
                  <td data-label="Transaction">
                    <Tx chainId={config.chainId} hash={line.txHash} />
                  </td>
                  <td data-label="Hash">
                    <span className="onchain num" title={line.reportHash}>
                      {short(line.reportHash, 10, 6)}
                    </span>
                  </td>
                  <td data-label="Statement lines checked" className="r num">
                    {line.checked ? whole(BigInt(line.statementLines)) : 'Not checked'}
                  </td>
                  <td
                    data-label="Differences in it"
                    className={line.breaks > 0 ? 'r num strong' : 'r num'}
                  >
                    {line.breaks}
                  </td>
                  <td data-label="Capital reported" className="r num">
                    {usd(line.capital, 0)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </Page>
  )
}
