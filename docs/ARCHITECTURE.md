# Architecture

> Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives or money are involved. Not an offer of any financial product or service.

How the desk is put together: which part does what, how an order becomes a fill, where each rule is enforced, and what each part keeps. The rules themselves are in [RISK.md](RISK.md), the contracts in [CONTRACTS.md](CONTRACTS.md), the open API in [API.md](API.md), and what running it takes in [OPERATIONS.md](OPERATIONS.md). [SECURITY.md](../SECURITY.md) says what each part could do if it were taken over.

## The parts

```mermaid
flowchart LR
  subgraph outside [The internet]
    web([Web app<br/>a static site])
    other([Any other client<br/>of the open API])
  end
  subgraph desk [The desk: five processes on a private network]
    engine[Engine<br/>quotes, execution paths, hedges, books<br/>holds the desk signer's key]
    kernel[Risk kernel<br/>checks, second signature, the day, fail closed<br/>holds the risk signer's key]
    relayer[Relayer<br/>sends signed data, pays the gas, faucet<br/>holds the relayer's key]
    recon[Reconciliation<br/>three layers, the daily statement<br/>holds the attestor's key]
    sim[Simulator, SIM<br/>market, exchange book, liquidity providers<br/>holds no key]
  end
  subgraph chain [Base Sepolia]
    contracts[Five contracts and a timelock]
  end
  operator([The operator's machine<br/>admin, guardian and deployer keys])

  web -- the open API --> engine
  other -- the open API --> engine
  engine -- asks for the second signature --> kernel
  kernel -- forced actions to carry out --> engine
  engine -- signed data to send --> relayer
  engine -- hedge orders --> sim
  kernel -- prices and hedge records --> sim
  recon -- the providers' statements --> sim
  recon -- the desk's records --> engine
  recon -- where a difference stands --> kernel
  relayer -- fills, deposits, withdrawals, faucet --> contracts
  kernel -- rolls the day, tightens --> contracts
  recon -- attests --> contracts
  operator -- reopens through the timelock --> contracts
  operator -- drills --> sim
```

The engine, the risk kernel, reconciliation and the relayer each read the chain through a connection of their own. The simulator reads no chain. The open API is the only thing the internet reaches.

| Part           | Where                 | What it owns                                                                                                                                                                                                                                                                                  |
| -------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts      | `contracts`           | Every position, all collateral, and every limit but the same-direction budget. Of the disaster budget they hold half on each side of a stock. They accept a fill only with three signatures and inside every limit they hold.                                                                 |
| Parameters     | `packages/params`     | The tables, the formulas and the starting values. The contracts mirror them and are tested against the same vectors.                                                                                                                                                                          |
| Simulator      | `services/sim`        | The world outside the desk: the session clock, the market, the exchange book, fourteen fictional liquidity providers, the drills.                                                                                                                                                             |
| Market data    | `packages/marketdata` | The reference price from many sources, and the price the desk can hedge at.                                                                                                                                                                                                                   |
| Engine         | `services/engine`     | The client's side of the desk: quotes, the execution paths, hedging, the books, overnight interest.                                                                                                                                                                                           |
| Risk kernel    | `services/risk`       | The second signature. It checks every fill by its own count, keeps the day, decides forced actions, and closes what has lost a part.                                                                                                                                                          |
| Relayer        | `services/relayer`    | It sends what others signed and pays the gas, so a client needs none.                                                                                                                                                                                                                         |
| Reconciliation | `services/recon`      | It compares the desk's records with the providers' and the chain's, and posts the daily statement.                                                                                                                                                                                            |
| Stack          | `services/stack`      | Everything that joins the services: the open API, the calls between processes, the terminal demo, the scenario tests.                                                                                                                                                                         |
| Web app        | `apps/web`            | The web app asks the open API and nothing else, except the WalletConnect relay when the user has picked WalletConnect, including reconnecting a WalletConnect session they started earlier, and WalletConnect's verify frame, which lets the wallet confirm the request comes from this site. |

## An order becomes a fill

The path most orders take is hedge-first: the desk covers the trade before it fills the client. Such an order is locked onchain before the hedge is sent, so that nothing in the client's hands can make the fill fail once the desk has traded for it.

```mermaid
sequenceDiagram
  participant C as Client
  participant E as Engine
  participant K as Risk kernel
  participant P as Liquidity providers, SIM
  participant R as Relayer
  participant S as Contracts

  C->>E: asks for quotes
  E-->>C: quotes signed by the desk, valid two seconds
  C->>E: an order, signed by the wallet or a session key
  E->>K: may this open, at any price up to the order's worst?
  K-->>E: yes, and room is held for it
  E->>K: a lock on the order, signed by the desk
  K-->>E: the same lock, signed by the risk kernel
  E->>R: order, lock and three signatures
  R->>S: lock
  Note over S: the most margin a fill can need leaves the client's free collateral
  E->>P: the hedge, with a limit that leaves the client's worst price reachable
  P-->>E: filled
  Note over E: the client's price is the hedge's cost plus the markup
  E->>K: the fill, signed by the desk, with the hedge it rests on
  Note over K: reads the hedge at the provider itself
  K-->>E: the same fill, signed by the risk kernel
  E->>R: order, lock, fill and the desk's two signatures
  E-->>C: filled at this price, hedged at that one
  R->>S: settleLocked
  S-->>E: the fill's event
  Note over E: the books take the fill in
```

If the order cannot be locked, nothing is hedged. If the hedge is not filled, the desk gives the lock back at once, with its signature, and the margin is free again a block later. A lock whose release did not go through stays with the engine until the chain shows it gone: once its time is over the engine sends `releaseLock`, which needs no signature. The fill under a lock carries no signature of the client's and takes its margin from the lock, so the client can neither move the margin away nor retire the key in between. If the settlement fails all the same, which a pause or a forced action on the position can bring about, the hedge is closed at once and the client's side is taken back out of the books.

The lock costs the desk a transaction whether a fill follows or not. An account whose locked orders that open could not be filled inside their own worst price three times in a day opens nothing more that day. A provider that did not fill is not held against the account. A locked order that only reduces and misses its worst price is counted apart, and its position takes no new lock for ten seconds. An order whose last second has begun is not locked.

An order takes its path by one decision, made from what is known when it arrives.

| Path                | When                                                                                                  | What covers the desk                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1. Internal offset  | The order reduces what the desk holds for itself.                                                     | The desk's own position gets smaller.                                                                 |
| 2. Firm quote       | A provider's firm quote covers the size.                                                              | That quote, taken as shown.                                                                           |
| 3. Inventory buffer | A stock order under one board lot, or a small order in the index or the currency pair, in calm times. | The desk's own book, inside a cap. The desk hedges it when it holds too much or has held it too long. |
| 4. Hedge-first      | Everything else.                                                                                      | A hedge that is filled before the client is.                                                          |

Paths 2 and 4 hedge before they fill, and lock before they hedge. Paths 1 and 3 settle in one transaction: the desk has traded with nobody for them, so a fill that is refused leaves nothing to close. What the desk does to a position without an order follows the same rule, because there too the hedge is closed before the fill is sent: a reduction by force and a reduction for the budget are locked onchain first, and a close on request is dated with the reading of the chain in which the request stood, which the contract takes though the request is taken back meanwhile.

A stock order can take two paths: 350 shares are 300 hedge-first and 50 through the buffer, because a hedge at the exchange comes in board lots. The pieces of an order reach the chain a block apart, which is why an order is valid for four seconds. A fill on the desk's own book is priced after a short delay, at the price after it. On alert, and for an account that keeps beating the desk, nothing is filled without a hedge.

## Where a rule is enforced

A rule that bounds a loss is enforced in more than one place where it can be, and the stricter count refuses first. One is held in one place: the same-direction budget adds up the symbols, which no contract does, so it is the risk kernel's alone. The disaster budget is held twice: the kernel counts the whole book against it, and the contracts hold each side of a stock to half of it.

| Rule                                   | Engine                                  | Risk kernel                                                       | Contracts                                                      |
| -------------------------------------- | --------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------- |
| A price is never better than the hedge | Builds the price from the hedge cost    | Signs nothing beyond its own bound from its own mark              | Refuses a fill outside the day's band                          |
| The margin rule                        | Offers no leverage beyond it            | Checks it by its own reading of the chain                         | Checks it in the same call as the fill                         |
| The budget of a symbol's side          | Shows what leverage still fits          | Counts the scenario loss and an allowance for the cost of closing | Count the same, at every fill that opens or adds: the backstop |
| The disaster budget                    |                                         | Counts the whole book against it                                  | Hold each side of a stock to half of it: the second cap        |
| The same-direction budget              |                                         | Counts the whole book against it                                  | Not onchain: this one is the kernel's                          |
| Session and symbol state               | Refuses what the session does not allow | Refuses on stress level, and closes what has lost a part          | Enforce the state and the day session from the time            |
| Reductions without the client          | Signs and hedges them                   | Decides which, and the smallest size that restores the rule       | Accept them only for a position that is reducible              |

Automation may only tighten. The kernel and the guardian can close and lower at once. Reopening and raising go through the timelock, with a person and a delay. Two things come back by themselves, and neither passes a limit that a person set: the capital behind the budgets, which a statement or the kernel lowered, comes back up with a later statement, as far as the vault holds desk capital and never above the figure the timelock last set, and a symbol that the kernel holds closed for a difference in the records opens when those records agree.

## Time

One simulated Tokyo trading day takes 1,800 seconds. The phase is a pure function of the time and of an epoch fixed at deployment, so the contracts, every service and the web app agree on it without talking to each other.

No service reads the system clock. Each takes a scheduler from `packages/runtime`. Tests and the terminal demo run on a virtual one, with a local chain that produces one block for each second of virtual time, so six simulated days pass in under a minute and every run is the same. The contracts use `block.timestamp` and never a block number: Base produces a block every 200 ms and five blocks share one timestamp.

Random numbers in the simulator are addressed by seed, stream, day and index. A simulator that starts again in the middle of a day shows the same market.

Nothing that is public at one moment says where a simulated price goes next. One number moves the whole market in a session. It moves every stock and the index at the same steps of the day, in the stocks' paths and in the index's alike, and what the index does while the stock market is closed comes from a stream that no other price has a part of. A test holds this on two seeds: the forecast that the independent review built from the ten closes, which moved with the index's end of the day at 0.74 to 0.79, moves with it at under 0.05.

## What each part keeps

Three kinds of state, and each has one home.

- **On the chain:** positions, margins, collateral, the limits and the daily statements. A service reads them again whenever it starts.
- **In the market:** prices and the providers' accounts. They follow from the seed, the clock, the events that were added and the orders the desk sent.
- **In a service's own store:** what is in neither. The engine's books and its record of what it told clients, the kernel's record of what it signed and of the day, reconciliation's statements and breaks, the simulator's events and orders.

A service writes to its store before it acts on what it writes: a signature before it is given out, a posting before it is made, a provider's answer before it is booked. So a restart loses nothing, and it never reopens what automation closed. [RISK.md](RISK.md), section 18, has the rule for each service, and `services/stack/test/restart.test.ts` kills each one in the middle of a simulated day.

## Two ways to run it

The same service classes run in both. A service knows neither.

- **The stack.** `pnpm demo` and the scenario tests run every service in one process, in virtual time. The services reach each other through ports that behave like a network: a call can be late, lost or refused, and a service that is killed is gone with its timers.
- **Five processes.** `pnpm stack:local` and a hosted desk run each service as a process of its own, with one key, one token and one directory. They reach each other over HTTP through `packages/wire`. Each thing a service offers names the callers it is offered to.

Whatever one service needs of another goes through an interface that both ways implement, in `services/stack/src/stack.ts` and `services/stack/src/wire/ports.ts`.

A request to a node costs money, so a service asks the chain for everything one decision needs at once and keeps what it can: the limits, the open positions, the place it has read the events up to. [OPERATIONS.md](OPERATIONS.md) has the count for a simulated day.

## The web app

A static site. The web app asks the open API and nothing else, except the WalletConnect relay when the user has picked WalletConnect, including reconnecting a WalletConnect session they started earlier, and WalletConnect's verify frame, which lets the wallet confirm the request comes from this site. It reads no chain and holds no wallet's key. A visitor takes the faucet's grant and deposits it with a permit, signs once for a session key, which the tab keeps, and then trades with one click while the relayer pays the gas. Quotes carry the desk's signature. The page checks every one against the desk's signer and says so if one does not check.

It has eight pages:

| Page      | What it shows                                                                                                                                                                                                                          |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trade     | The two-way quote for each size, the band ruler with the price and the price at which the margin is used up, and the ticket.                                                                                                           |
| Portfolio | The account: collateral with the faucet, deposit and withdrawal, each position against the band of its symbol, and the history. A position that lacks margin before a close is told so here and on Trade, with one click that adds it. |
| Markets   | The simulated day as a strip with the time on it, what can be done in every symbol right now, and the band of each stock.                                                                                                              |
| Risk      | What the worst scenario would cost the desk now, the three budgets, each symbol's use of its budget, and the sources behind each price.                                                                                                |
| Books     | The daily statements with their transactions, how far the hedges cover the clients, and the differences reconciliation has found.                                                                                                      |
| Drills    | What is running now, what each drill is there to show, and every event that has begun with what the chain took while it was in force. Nothing that is still ahead.                                                                     |
| Stats     | Fills and volume by simulated day, with labelled bots and team wallets in columns of their own.                                                                                                                                        |
| About     | What this is and what it is not, and the addresses of the contracts.                                                                                                                                                                   |

A page is a column of panels, and a table becomes a list at the width of a phone. What matters most on a page stands at its top. The look is an exchange's: neutral greys, with green and red for buying and selling and for up and down alone, and the brand's vermilion only in the logo and under the tab that is open. A page that cannot be shown says so, and the others still open.

## Tests

- **Vectors.** The contracts and `packages/params` are tested against one shared file of test vectors.
- **Contracts.** Unit, fuzz and invariant tests, with a floor under the coverage.
- **Scenarios.** `services/stack/test` plays G1 to G4 against the simulator and a local chain. [RISK.md](RISK.md), section 15, quotes the figures they pin.
- **Restarts and processes.** Each service is killed in the middle of a day, in the stack and as a real process.
- **Budgets of other kinds.** A test holds the ceiling of requests to a node, and another fails when an exported parameter is read nowhere.
