import { Addr } from '../components/Onchain.tsx'
import { Page, Section } from '../components/Page.tsx'
import { usd } from '../format.ts'
import { APP_NAME } from '../name.ts'
import type { ConfigView } from '../types.ts'

/**
 * The About page: what this is and what it is not, in plain words, and where the contracts
 * are. It repeats the notice that stands on every page.
 */
export function About(props: { readonly config: ConfigView }) {
  const { config } = props
  const contracts = [
    ['Settlement', config.contracts.settlement, 'Positions, fills, forced actions, session keys'],
    ['Limits', config.contracts.limits, 'Bands, states, budgets, caps, the signing keys'],
    ['Vault', config.contracts.vault, 'All collateral'],
    ['Attestor', config.contracts.recon, 'The daily statement of the book'],
    ['Test collateral', config.contracts.collateral, 'The test token, with a faucet'],
    ['Timelock', config.contracts.timelock, 'Whatever loosens a limit waits here'],
  ] as const
  return (
    <Page
      title="About"
      lede="Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives or money are involved. Not an offer of any financial product or service."
    >
      <div className="two-columns">
        <Section title="What this is">
          <div className="prose">
            <p>
              {APP_NAME} is a simulation of a two-way dealing desk for Japanese assets, on a test
              network. The desk quotes a price to buy at and a price to sell at. A client trades
              against the desk. As a rule the desk covers a trade with a simulated liquidity
              provider before it fills the client, and earns the markup. In calm times it may fill a
              small order against its own book, inside a cap, and hedge that afterwards.
            </p>
            <p>
              The desk bears whatever a client loses beyond the margin. So the worst-case loss is
              decided first, and the system is built so that it cannot be exceeded. The band of the
              day, the margin rule, the budget of each side of each symbol and a second cap on each
              side of a stock, half the disaster budget, are in contracts: a fill that would break
              one does not settle. The risk kernel counts the whole book against the disaster budget
              too, and the budget for every symbol going the same way at once is the kernel&apos;s
              alone. No fill settles without its signature.
            </p>
            <p>
              The market is simulated. A simulated Tokyo trading day takes{' '}
              {Math.round(config.daySeconds / 60)} minutes. The liquidity providers are simulated
              and have fictional names. The collateral is a test token from a faucet:{' '}
              {usd(config.faucetAmount, 0)} for an address, once.
            </p>
          </div>
        </Section>

        <Section title="What this is not">
          <div className="prose">
            <p>
              Nothing here is an offer to trade, and nothing here has any value. No real stock, no
              derivative and no money is bought, sold or held. No real market data is used: every
              price is made by the simulator.
            </p>
            <p>
              Company names label simulated reference instruments. They are used to tell the
              instruments apart. The companies are not affiliated with this site and do not endorse
              it. The index instrument is called Japan 225 and shows no real index level.
            </p>
            <p>
              The code is unaudited. A live product would be offered only where the law allows it.
              Nothing here is an offer.
            </p>
            <p>Not available to U.S. persons.</p>
            <p>
              No position opens from a network address in the United States, and before an
              account&apos;s first position its owner confirms not being a U.S. person and not being
              in the United States. Where an address is comes from a copy of a country database kept
              with the desk: no visitor&apos;s address is sent anywhere to be looked up.{' '}
              <a href="https://db-ip.com" target="_blank" rel="noreferrer noopener">
                IP Geolocation by DB-IP
              </a>
              , from its IP to Country Lite, licensed under{' '}
              <a
                href="https://creativecommons.org/licenses/by/4.0/"
                target="_blank"
                rel="noreferrer noopener"
              >
                CC BY 4.0
              </a>{' '}
              and reduced to whether an address is in the United States.
            </p>
            <p>
              What we keep of your network address. To run and protect the desk, the services keep a
              visitor&apos;s network address in a few places: in a log line when an address is
              turned away or the faucet warns, in log files deleted seven days after the day they
              are written; beside a position, while it stays open, to apply the limit on positions
              for each address; with a position&apos;s take profit and stop loss, while they stand,
              to count what is sent for them; and the addresses turned away, given test tokens or
              registering a session key, for up to a day and then until the next such entry is
              written. The host&apos;s daily backups of the services&apos; disks keep these up to
              five days longer. The open API also keeps addresses in memory for its rate limits,
              until the service restarts. No address is sent anywhere to be looked up. The hosts of
              this site and of the open API keep their own logs under their own terms.
            </p>
          </div>
        </Section>
      </div>

      <Section
        title="Where the limits are"
        note="Built on Base. These are the contracts on the test network, chain id as shown. None of them can be upgraded. Tightening a limit is instant, and loosening one waits in the timelock. One figure comes back up by itself: a daily statement raises the capital behind the budgets again after a fall, never above what the timelock set."
      >
        <table className="ledger stacks">
          <thead>
            <tr>
              <th>Contract</th>
              <th>Address</th>
              <th>What it holds</th>
            </tr>
          </thead>
          <tbody>
            {contracts.map(([name, address, holds]) => (
              <tr key={name}>
                <td data-label="Contract">{name}</td>
                <td data-label="Address">
                  <Addr chainId={config.chainId} address={address} />
                </td>
                <td data-label="What it holds" className="long">
                  {holds}
                </td>
              </tr>
            ))}
            <tr>
              <td data-label="Key">The desk signer</td>
              <td data-label="Address">
                <Addr chainId={config.chainId} address={config.deskSigner} />
              </td>
              <td data-label="What it does" className="long">
                Signs every quote and every fill
              </td>
            </tr>
            <tr>
              <td data-label="Key">The risk signer</td>
              <td data-label="Address">
                <Addr chainId={config.chainId} address={config.riskSigner} />
              </td>
              <td data-label="What it does" className="long">
                Signs the same fill with another key, in another process. Without it nothing settles
              </td>
            </tr>
          </tbody>
          <caption>
            Chain id {config.chainId}. A fill needs three signatures: the client's on the order, and
            these two on the fill.
          </caption>
        </table>
      </Section>

      <Section title="How a client trades without gas">
        <div className="prose">
          <p>
            A client signs and never sends a transaction. The wallet signs a permit to deposit the
            test collateral, and then signs once for a session key that lives in the browser tab for
            an hour and may place orders up to a cap: the desk registers a key only for a wallet
            that has had the faucet&apos;s grant or holds a deposit, at most three an hour from one
            network address. After that an order is one click, signed by the session key, and a
            relayer pays the gas. A wallet that is a contract, or that has given its address code,
            registers its session key itself, with one transaction of its own, and signs with the
            key what a key may sign: such a wallet can answer otherwise in the block than when the
            relayer tries it, so the relayer sends nothing that the wallet&apos;s own signature
            authorises. The desk takes the key&apos;s orders once it has read the chain&apos;s event
            of it, within ten minutes, and such a wallet asks for a withdrawal on the vault itself.
            A withdrawal is signed by the wallet itself. The vault pays it when it is called for,{' '}
            {config.withdrawDelaySeconds} seconds later or after that: what the account deposited
            itself always, and profit as far as the hour&apos;s allowance for profit has room, and
            not while the desk is paused.
          </p>
          <p>
            Profit that a withdrawal was refused leaves without the desk two simulated days after it
            was refused, and nearly four for an amount refused once the account&apos;s own requests
            had filled the four parts the vault keeps. A position whose owner asked the desk to
            close it and was not answered leaves without the desk from the first daily statement
            posted two simulated days or more after the request, at that statement&apos;s mark. And
            if the desk stopped posting its daily statement, clients could take their collateral out
            without anyone&apos;s signature after two simulated days.
          </p>
        </div>
      </Section>
    </Page>
  )
}
