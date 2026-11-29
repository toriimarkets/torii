# Torii

> Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives or money are involved. Not an offer of any financial product or service.

Not available to U.S. persons.

**Decide the worst-case loss first.**

Torii is a simulation of a two-way dealing desk for Japanese assets, settled in a test stablecoin on Base Sepolia. The desk quotes a bid and an ask. A client trades against the desk. As a rule the desk covers a trade with a simulated liquidity provider before it fills the client, and earns the markup. In calm times it fills a small order against its own book, inside a cap, and hedges that afterwards.

The first design rule is to decide the worst-case loss first, and then to make the system unable to exceed it. The band of the day, the margin rule, the budget of each side of each symbol and a second cap on each side of a stock, half the disaster budget, are held by contracts, which settle no fill outside them. The risk kernel, whose signature every fill needs, counts the whole book against the disaster budget as well, and it alone holds the budget for every symbol going the same way at once: no contract adds up the symbols.

## Try it

The desk runs on Base Sepolia, and its web app is at **[toriimarkets.pages.dev](https://toriimarkets.pages.dev)**. You need a browser wallet and nothing else, not even test ETH: you only sign, and the desk's relayer sends each transaction and pays its gas.

1. **Connect.** Open the site and connect your wallet on Base Sepolia, chain id 84532.
2. **Take test collateral.** On the Portfolio page, take the faucet's grant: 5,000 in a test dollar, once for each address. Your wallet signs a permit, and the relayer deposits it in the vault.
3. **Trade, and look.** On the Trade page, pick a symbol and read its band ruler: the day's lower and upper limit, the price, and where your margin would be used up. Buy or sell, and the fill links to its transaction on the explorer. Then open the Risk page: what the desk could lose, against the budgets that the contracts hold it to.

A simulated trading day lasts 30 minutes: a morning session, a lunch break, an afternoon session and a night. Single stocks only close at night, and the currency pair and the index trade on.

## What is simulated

- **Every price.** A seeded simulated market. No live or delayed exchange, off-exchange or index data is connected. The index is called Japan 225 and shows no real level, and company names only label simulated reference instruments.
- **The liquidity providers.** The desk hedges with fourteen fictional providers: LP-01 to LP-12 for the currency pair and the index, LP-S1 and LP-S2 for the stocks.
- **The money.** The collateral is a test dollar from the faucet, with no value. The gas is the test network's, and the desk pays it.
- **The drills.** A provider that quotes off the market, rejected hedges, a fast market, a full budget, and a limit lock that the calendar plays once a day in one stock set aside for it, Kioxia Holdings, in which only the desk's own bots open positions. The Drills page shows them.

What is not simulated is the rule-keeping. The contracts on Base Sepolia settle every fill only with three signatures and only inside the day's band, the margin rule, the budgets and the caps; the five services that run the desk are real processes on a host; and a statement of each simulated day goes onchain. The desk's own labelled bot accounts trade in its drills and walk-throughs, and no usage number counts them.

## What exists today

| Part                                 | What it holds                                                                                                                                      | State               |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `packages/params`                    | Daily limit table, tick tables, the band function, scenario formulas, the risk budget, session phases, test vectors                                | Built               |
| `contracts`                          | Collateral token, margin vault, limits, settlement and reconciliation attestor, with a deployment script                                           | Built               |
| `services/sim`                       | The session clock, the simulated market and exchange book, fourteen fictional liquidity providers, and the events of the drills                    | Built               |
| `packages/marketdata`                | The reference price from many sources, and the price the desk can actually hedge at                                                                | Built               |
| `services/engine`                    | Quotes, the four execution paths, hedging, forced actions, and the books                                                                           | Built               |
| `services/risk`                      | The risk kernel: checks before a trade, the second signature, the three budgets, the day's bands, forced reductions, fail closed                   | Built               |
| `services/relayer`, `services/recon` | The relayer that pays the gas. Reconciliation in three layers, and the daily statement of the book with its attestation                            | Built               |
| `services/stack`                     | Every service in one process on a local chain: the demo in the terminal and the scenario tests                                                     | Built               |
| Restarts                             | Each service writes down what it could not read again. A test kills and restarts each one in the middle of a simulated day                         | Built               |
| Open API                             | Quotes signed by the desk, orders, accounts, the risk and reconciliation pages, and a stream: [docs/API.md](docs/API.md)                           | Built               |
| Processes                            | Each service as a process of its own, with a key, a token and a directory of its own: `pnpm stack:local`                                           | Built               |
| Drills and the operator's commands   | `pnpm drill` with a calendar, `pnpm reopen`, and an alert when something needs a person: [docs/DRILLS.md](docs/DRILLS.md)                          | Built               |
| The walk-through                     | `pnpm walkthrough`: the demo path against a running desk, through its open API, with a place to look at each transaction                           | Built               |
| The host                             | One image for the five services, a file for each application, and a command that tells each its settings: [docs/OPERATIONS.md](docs/OPERATIONS.md) | Running             |
| `apps/web`                           | The web app, a client of the open API: Trade, Portfolio, Markets, Risk, Books, Drills, Stats and About, with the band ruler on the first four      | Running             |
| The outside watch                    | A Worker on a schedule elsewhere that says when the host, or the desk's own alerts, are down: [docs/OPERATIONS.md](docs/OPERATIONS.md)             | Built, not deployed |

## The demo in the terminal

```sh
pnpm demo
```

It starts a local chain, deploys the contracts, runs every service against the simulator and walks through thirteen steps in under a minute of real time, which are six simulated days: a deposit without gas, the execution paths, a liquidity provider that quotes off the market, a rejected hedge, a full budget that lowers the leverage on offer, a fill that reverts without the risk kernel's signature, the check before the close, the night, the daily statement with the night's interest, and a stock that locks at its limit for two days. It ends by checking the desk's books against the chain and the providers. It needs Foundry's `anvil`.

Against a desk that is running, `pnpm walkthrough` plays the steps that fit inside one simulated day through the open API, with labelled bot accounts, and prints where each transaction can be looked at. [docs/DRILLS.md](docs/DRILLS.md) has the steps.

## The four guarantees

The system is built to keep four guarantees. They are the acceptance criteria of the build.

- **G1. One limit day costs a stock position no more than its margin.** A stock position is opened only with margin that reaches the far end of the day's band, and the desk reduces whatever no longer reaches the band it is about to meet, before the close and at night, so the gap into the next day is covered with it. The rule is checked when a fill opens a position and kept by reductions after that: between a new band and the reduction that follows it a position can be short of the band, and a stock that is locked cannot be reduced at all, which is what G2 is for. The index and the currency pair have no exchange limit behind them and are held by a maintenance level instead.
- **G2. Single-symbol budget.** From a day on which the side opened inside its budget: if one stock locks at its limit with no trades for two consecutive days and then moves another 1.5 normal limits on day 3 before it can be closed, the loss on that stock is at most the single-symbol budget. The contracts hold each side of each symbol to that budget at every fill that opens or adds, counted against the scenario from a base that follows the market. A side that the market or a fall of the capital leaves over its budget opens nothing, and the desk reduces it. Where that reduction could not be made before the stock locked, the side goes into the lock over its budget: nobody can be reduced in a lock, the desk's own book neither. What the lock then costs beyond the budget is bad debt like the rest, paid by the insurance fund first and by desk capital after it, and the Risk page shows the side as over for as long as it is.
- **G3. Disaster budget.** From a day on which each side opened inside its caps: if the two worst stocks both run the full four-times expanded limit on day 3, the total loss is at most the disaster budget. The contracts hold each side of a stock to a second cap, half the disaster budget, counted against that scenario at every fill that opens or adds: any two sides together are inside the whole. The risk kernel counts the whole book against the same budget as well, by its own figures at the mark of the moment, before it signs a fill that opens. The third budget, for every symbol going the same way at once, is the kernel's alone: no contract adds up the symbols. A side that could not be reduced before a lock goes into it over its cap, as in G2.
- **G4. Fail closed.** If a component fails, the system tightens by itself to close-only or frozen. Automation only tightens, with two exceptions: a symbol that the risk kernel holds closed for a difference in the records opens again when the records agree, and the capital behind the budgets, once it was lowered, comes back up with a later daily statement, as far as the vault holds desk capital and never above the figure the timelock last set. Every other loosening needs a person and the timelock's delay.

What it cannot promise is zero loss in every case. A lock of several days cannot be removed by technology. It is capped by a budget set in advance.

Each guarantee is a scenario test that runs every service against the simulator and a local chain:

| Guarantee      | What is played                                                                                                    | Bad debt                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| G1             | A day that trades down to the limit. An overnight gap of one full limit. A halt that resumes far down in the band | None                                |
| G2             | One cap full on the losing side, two locked days, then one and a half limits                                      | 58,270 against a budget of 60,000   |
| G3             | The two worst caps full, two locked days, then the four-times limit                                               | 252,799 against a budget of 600,000 |
| Same direction | Every cap full, ten stocks locked for two days, the index and the currency pair gapping with them                 | 244,857 against a budget of 600,000 |
| G4             | Each service taken away in turn                                                                                   | No fill that adds risk settles      |

A cap is full by the count of the risk kernel, which adds an allowance for the cost of closing to every scenario loss. In G2 the kernel held 59,215 against the budget: 58,186 at the scenario price and 1,029 for closing. Buying back cost 84 beyond that price. [docs/RISK.md](docs/RISK.md) has the caps, says what each test holds still, and says what the budgets do not count.

## How it works

```mermaid
flowchart LR
  client([Client]) -- signs an order --> engine[Engine<br/>quotes, hedges, books]
  engine -- the hedge goes first --> lps[Liquidity providers<br/>SIM]
  engine -- asks for the second signature --> kernel[Risk kernel<br/>checks by its own count]
  engine -- order, fill, three signatures --> relayer[Relayer<br/>pays the gas]
  relayer -- settle --> contracts[Contracts on Base Sepolia<br/>band, margin, budgets, caps]
  kernel -- rolls the day, tightens --> contracts
  recon[Reconciliation<br/>desk, providers, chain] -- daily statement --> contracts
```

A client signs an order and pays no gas. As a rule the engine has the order locked onchain, covers the trade at a simulated liquidity provider, and then fills the client at the hedge's price plus a markup. A small order in calm times it fills against the desk's own book, inside a cap, at what a hedge would cost at that moment. The engine signs the fill, and the risk kernel signs the same fill with another key, after checking it by its own count of the market and of the budgets. The contracts settle a fill only with all three signatures and only inside what they hold: the day's price band, the margin rule, the budget of each side of each symbol, and the caps, among them a second cap on each side of a stock that is half the disaster budget. The count of the whole book against the disaster budget, and the budget for every symbol going the same way at once, are the risk kernel's. Reconciliation holds the desk's records against the providers' and the chain's, and posts a statement for every simulated day. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the parts, the four execution paths and where each rule is enforced.

## Limit-band margin

Margin is tied to the exchange's daily price limit by code, so a position cannot go bankrupt inside the band it can trade in. `packages/params` computes the band, and `LimitTable.sol` computes the same band onchain. Both are tested against one shared file of test vectors. [docs/RISK.md](docs/RISK.md) has the rules and the numbers.

## The contracts

Five contracts and a timelock, none of them upgradeable. [docs/CONTRACTS.md](docs/CONTRACTS.md) is the reference.

- A fill settles only with three signatures: the client's on the order, and the desk's and the risk kernel's, with different keys, on the same fill. Anyone may submit it. Where the desk hedges before it fills, the client's signature is checked when the order is locked, before the hedge, and the fill takes its margin from the lock.
- Every fill must be inside the day's price band. A stock position must post enough margin to reach the far end of the band, at the worst exchange rate of the day.
- Each symbol and side has a loss budget, and no fill takes a side over it. A stock position counts what its scenario would cost beyond its margin, measured from the price it was opened at, with the cost of closing. The contracts count each side against the scenario it will meet, not the one of the day its positions were opened: a side is counted again when its scenario has become worse, and nothing opens on it until it is.
- Tightening is instant. Loosening goes through a timelock. One figure comes back up by itself: a daily statement raises the capital behind the budgets again after a fall, as far as the vault holds desk capital and never above what the timelock last set.
- If the daily statement is missed, nothing new can be opened from the next simulated day. After two days without one, clients can take their margin back, less any loss at the last attested mark, and withdraw without anyone's signature. That exit pays no profit: nothing leaves desk capital at a price the desk and the risk kernel did not both sign.

Test coverage of the contracts, from `pnpm contracts:coverage`:

| Contract or library | Lines | Branches |
| ------------------- | ----- | -------- |
| `DeskSettlement`    | 100%  | 100%     |
| `DeskBook`          | 100%  | 100%     |
| `DeskFills`         | 100%  | 100%     |
| `DeskForced`        | 100%  | 100%     |
| `DeskLimits`        | 100%  | 98.2%    |
| `DeskMath`          | 100%  | 100%     |
| `LimitTable`        | 100%  | 100%     |
| `MarginVault`       | 100%  | 100%     |
| `Meter`             | 100%  | 100%     |
| `ReconAttestor`     | 100%  | 100%     |
| `Signers`           | 100%  | 100%     |
| `TestUSDC`          | 100%  | 100%     |

The two branches not taken are one choice that `DeskLimits` makes in two places: the downward scenario move when it is the larger of the two. On every price of both tick grids the upward move is the larger, which a test checks.

The code is unaudited.

## Why Base

- **A guard for every fill.** A fill is one transaction that checks three signatures, the price band, the margin rule, the budgets and the caps. With 200 ms blocks and low fees that is practical for every single fill, so none of the limits that the contracts hold rests on a service behaving well between two batches.
- **Collateral in a stablecoin.** Margin, profit and loss are amounts of one dollar token, here a test token. The vault's accounts are the whole of the money: nothing is owed off the chain.
- **An open interface.** The limits, the positions and the daily statements are onchain, and the desk's API is documented in [docs/API.md](docs/API.md). The web app is one client of that API and has no other way in, so a second front end needs nobody's permission.

## Deployment

Base Sepolia, chain id 84532. The web app is at [toriimarkets.pages.dev](https://toriimarkets.pages.dev), and the open API it uses, which anybody may use, at `https://toriimarkets-engine.fly.dev` ([docs/API.md](docs/API.md)). The deployment's record, [contracts/deployments/84532.json](contracts/deployments/84532.json), holds the same addresses and one value worked out from the files of the contracts' sources as they were deployed.

| Contract         | Address                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `DeskSettlement` | [`0xBcc10708885E3cBa9cC93b16384fd7aFA44FA10a`](https://sepolia.basescan.org/address/0xBcc10708885E3cBa9cC93b16384fd7aFA44FA10a) |
| `DeskLimits`     | [`0xb080ee4636BF70e6432743bE241736BE6BCbB04C`](https://sepolia.basescan.org/address/0xb080ee4636BF70e6432743bE241736BE6BCbB04C) |
| `MarginVault`    | [`0x3eC589485D2326164759B8add639C25FDF2842Dd`](https://sepolia.basescan.org/address/0x3eC589485D2326164759B8add639C25FDF2842Dd) |
| `ReconAttestor`  | [`0xAbff83d6fA3E4094adC5d25494955ceAD0E4C3B3`](https://sepolia.basescan.org/address/0xAbff83d6fA3E4094adC5d25494955ceAD0E4C3B3) |
| `TestUSDC`       | [`0x261432BF7c6D5B35F881eC451F9a61E97749f6E4`](https://sepolia.basescan.org/address/0x261432BF7c6D5B35F881eC451F9a61E97749f6E4) |
| Timelock         | [`0x8991A1886ECaff46E166cED9d9350D2c64d43ba3`](https://sepolia.basescan.org/address/0x8991A1886ECaff46E166cED9d9350D2c64d43ba3) |
| `DeskFills`      | [`0x1C8af295712E8CA3af195527aaCbd9CAcF3E176C`](https://sepolia.basescan.org/address/0x1C8af295712E8CA3af195527aaCbd9CAcF3E176C) |
| `DeskForced`     | [`0xA1f9E93064D8d8B06DB46c52C0c674bFda35827C`](https://sepolia.basescan.org/address/0xA1f9E93064D8d8B06DB46c52C0c674bFda35827C) |

Simulated day 0 opened at 2026-11-27 14:00 UTC. A simulated day takes 1800 seconds. The contracts deployed are those of [`contracts/src`](contracts/src) as published here, unchanged since the deployment and verified on the explorer. `node scripts/contract-sources.mjs` gives the value in the record, and a test holds the repository to it.

## Run it on your own machine

You need Node 22, pnpm 12 and Foundry.

```sh
git clone --recurse-submodules <this repository>
pnpm install            # also switches on the commit hooks
pnpm test               # TypeScript tests and Foundry tests
pnpm demo               # the whole desk on a local chain, in the terminal
pnpm rpc:count          # the requests each service sends to its node in a simulated day
pnpm lint
pnpm contracts:coverage # coverage of the contracts, with a floor
pnpm sim:clock --epoch now
```

## Roadmap

- **v0.1.0:** the full testnet demo, with signed quotes, four execution paths, session switching, daily reconciliation attestations and failure drills.
- Feed the insurance fund from spread income: 10% of each day's net spread income, until the fund holds two single-symbol budgets. In v0.1.0 the fund is its seed of one budget and the fees on forced reductions.
- Live liquidity providers. Licensing and legal structure come first.
- The currency pair and the index first, then single stocks.
- Accept tokenized stocks on Base as margin collateral, with haircuts.

## Security

This code is unaudited and runs on a testnet only. The market and the liquidity providers are simulated. Do not use it with anything of value.

[SECURITY.md](SECURITY.md) says how to report a problem, what each part of the desk could do if it were taken over or fell away, and what is not ready for production. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) shows how the parts fit together.

## Licence

All rights reserved. The source is public to be read and evaluated, and [LICENSE](LICENSE) says what that allows. The contracts under `contracts/src` are under the MIT licence, as they were deployed and verified.
