import { useStats } from '../api/hooks.ts'
import { Fact, Facts, Page, Section, Waiting } from '../components/Page.tsx'
import { usd, whole } from '../format.ts'

/**
 * The Stats page: fills and volume by simulated day. The accounts of labelled bots and of
 * the team are in columns of their own and in no number that is given for clients.
 */
export function Stats() {
  const stats = useStats()
  const lede =
    'How much the desk is used. The numbers at the head count clients only. Labelled bots and the wallets of the team trade here too, for the drills and for testing: they stand in columns of their own and are added to nothing.'
  if (!stats.data) {
    return (
      <Page title="Stats" lede={lede}>
        <Waiting failed={stats.isError} what="the numbers" />
      </Page>
    )
  }
  const view = stats.data
  const days = [...view.days].sort((a, b) => b.day - a.day)
  return (
    <Page title="Stats" lede={lede}>
      <Facts>
        <Fact
          label="Client wallets with a fill so far"
          large
          note="Each wallet once, however often it traded."
        >
          {whole(BigInt(view.totals.clients.wallets))}
        </Fact>
        <Fact label="Fills of clients' orders">{whole(BigInt(view.totals.clients.fills))}</Fact>
        <Fact label="Their volume, in test collateral">{usd(view.totals.clients.volume, 0)}</Fact>
        <Fact label="Most client wallets in one simulated day">{view.mostClientWallets}</Fact>
        <Fact label="Simulated days with a fill">{view.daysWithAFill}</Fact>
      </Facts>

      <Section
        title="By simulated day"
        note={`${view.note} A simulated day takes half an hour, so a real day is 48 lines.`}
      >
        {days.length === 0 ? (
          <p className="prose">Nothing was filled yet.</p>
        ) : (
          <div className="ledger-wrap">
            <table className="ledger stacks heads-wrap">
              <thead>
                <tr>
                  <th>Simulated day</th>
                  <th className="r">Client wallets</th>
                  <th className="r">Fills</th>
                  <th className="r">Volume</th>
                  <th className="r apart">Bots: fills</th>
                  <th className="r">Volume</th>
                  <th className="r apart">Team: fills</th>
                  <th className="r">Volume</th>
                </tr>
              </thead>
              <tbody>
                {days.slice(0, 96).map((day) => (
                  <tr key={day.day}>
                    <td data-label="Simulated day" className="num">
                      Day {day.day}
                    </td>
                    <td data-label="Client wallets" className="r num strong">
                      {day.clients.wallets}
                    </td>
                    <td data-label="Client fills" className="r num strong">
                      {day.clients.fills}
                    </td>
                    <td data-label="Client volume" className="r num strong">
                      {usd(day.clients.volume, 0)}
                    </td>
                    <td data-label="Bots, apart: fills" className="r num soft apart">
                      {day.bots.fills}
                    </td>
                    <td data-label="Bots, apart: volume" className="r num soft">
                      {usd(day.bots.volume, 0)}
                    </td>
                    <td data-label="Team, apart: fills" className="r num soft apart">
                      {day.team.fills}
                    </td>
                    <td data-label="Team, apart: volume" className="r num soft">
                      {usd(day.team.volume, 0)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td data-label="All days" className="strong">
                    All days
                  </td>
                  <td data-label="Client wallets" className="r num strong">
                    {view.totals.clients.wallets}
                  </td>
                  <td data-label="Client fills" className="r num strong">
                    {view.totals.clients.fills}
                  </td>
                  <td data-label="Client volume" className="r num strong">
                    {usd(view.totals.clients.volume, 0)}
                  </td>
                  <td data-label="Bots, apart: fills" className="r num soft apart">
                    {view.totals.bots.fills}
                  </td>
                  <td data-label="Bots, apart: volume" className="r num soft">
                    {usd(view.totals.bots.volume, 0)}
                  </td>
                  <td data-label="Team, apart: fills" className="r num soft apart">
                    {view.totals.team.fills}
                  </td>
                  <td data-label="Team, apart: volume" className="r num soft">
                    {usd(view.totals.team.volume, 0)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </Section>
    </Page>
  )
}
