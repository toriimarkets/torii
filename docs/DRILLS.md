# Drills

> Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives or money are involved. Not an offer of any financial product or service.

A drill makes something go wrong on purpose, so that the desk can be seen to deal with it. Five of the seven drills are events of the simulated world: something happens to the market or to a liquidity provider. One is orders of labelled bot accounts. One is done to a process.

Every drill here is also a test. `services/stack/test/drills.test.ts` and the scenario tests of the guarantees play them on a local chain in simulated time, and `pnpm demo` shows them one after another in the terminal.

## The seven drills

| Drill           | What happens                                                                                      | What must be seen                                                                                                                                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lp-outlier`    | One liquidity provider quotes 1.5% off the market for 20 seconds.                                 | The provider is dropped from the reference price, which does not move with it. No position is reduced.                                                                                                                                                                                                  |
| `hedge-reject`  | The providers reject half of the hedge orders for 60 seconds.                                     | An order whose hedge is rejected is refused with `HEDGE_UNAVAILABLE`. Nothing is filled unhedged.                                                                                                                                                                                                       |
| `lp-disconnect` | The main stock provider is unreachable for 3 minutes. With `--both`, the second one too.          | Stock orders are hedged at the second provider. With both gone, no stock order is filled, the status says so after ten seconds, and stocks are closed to new positions onchain after a minute.                                                                                                          |
| `fast-market`   | Every price moves four times as much as usual for 2 minutes.                                      | Stress level 1: wider spreads, no instant paths, a quote that stands for one second, and the largest size not quoted.                                                                                                                                                                                   |
| `limit-lock`    | A stock sits at its limit with no trade for two simulated days and opens on the third with a gap. | Day 1: the stock is frozen and nothing is owed. Day 2: positions on the losing side with nothing left are taken over. Day 3: the limit is four times as wide, the stock opens with the gap, what was taken over is closed, and the loss is paid by the insurance fund, inside the budget of the symbol. |
| `budget-full`   | Labelled bot accounts buy one stock at full leverage until its budget is full.                    | The next order at full leverage is refused with `BUDGET_FULL` and "Max leverage now N x". The same order with that much more margin is accepted. The bots then sell everything back.                                                                                                                    |
| `kernel-down`   | The risk kernel's process is stopped.                                                             | No order is filled, to open or to close: `RISK_KERNEL_UNAVAILABLE`. Nothing settles without the kernel's signature, and a `settle` sent without it reverts. Started again, it signs again, after a minute on alert.                                                                                     |

## Starting one

```sh
pnpm drill list
pnpm drill lp-outlier [--lp LP-03]
pnpm drill hedge-reject
pnpm drill lp-disconnect [--both]
pnpm drill fast-market
pnpm drill limit-lock [--symbol 5] [--side down]
pnpm drill budget-full [--symbol 11] [--sell-back]
pnpm drill kernel-down
```

The first five go to the simulator, with the operator's token: `DESK_SIMULATOR_URL` and `OPERATOR_TOKEN` in `.env`. Only the operator may add an event to the simulated market. No service of the desk can.

`budget-full` is a client of the open API like any other: `DESK_API_URL` and the keys of the bot accounts in `.env`. The bots take the faucet's grant if they have not had it. Their fills are counted apart and are in no client number. The desk takes the bots' orders up to the whole of what it may ask its node in ten minutes, and its services' own work comes out of the same count. So before each order the drill waits until that count leaves room for the order, for the sale of every position the bots would hold after it, and for about two minutes of the desk's own work, and gives the order up after twelve minutes without room: no bot is left holding what it could not sell for want of room. A sale that is refused for anything else is said, and the drill goes on with the next bot. What a bot still holds is in the last line, and `pnpm drill budget-full --sell-back` sells it back later: what each bot holds of the stock, as the open API shows its account, with the same waits.

`kernel-down` is done to the kernel's machine with its host's own tool, which the operator has signed in. The command finds the one machine of the kernel's application, stops it, has a bot account send an order and reads the desk's status, starts the machine, and waits until an order is filled again. It needs `HOST_APP_PREFIX`, `DESK_API_URL` and the key of the first bot account. If the command stops half-way, it says how to start the machine by hand. On one's own machine, `services/stack/test/processes.test.ts` plays the same drill with `SIGKILL` in the host tool's place.

A limit lock begins with the next simulated day and takes three: an hour and a half.

## The calendar

The simulator lays out drills by itself, a simulated day ahead. A simulated day takes half an hour, so a real day has 48, and every real day sees every drill of the simulated world.

| Drill           | On which simulated days                                                         | When in the day     |
| --------------- | ------------------------------------------------------------------------------- | ------------------- |
| `lp-outlier`    | Every third                                                                     | 12% of the day gone |
| `hedge-reject`  | Every sixth                                                                     | 20%                 |
| `fast-market`   | Every eighth                                                                    | 42%                 |
| `lp-disconnect` | Every twelfth                                                                   | 50%                 |
| `limit-lock`    | Once in 48, in the stock set aside for it. The day and the side are not public. | From the open       |

A limit lock is a scripted path of three days: two at the limit, and a gap on the third. It is played in one stock, Kioxia Holdings (285A), which is set aside for it: only the desk's own labelled bots open positions there, and the risk kernel signs nobody else's. The reason is that a lock pays whoever holds both sides of the stock. The short of such a pair is taken over and loses its margin and no more, the long gains the whole move, and the desk pays the difference, inside the budget of that side. Nobody needs to know when a lock comes for that: it is enough to hold both sides of every stock and wait, and the calendar plays a lock every real day. In a stock that no visitor holds a position in, the drill costs the desk what its own bots lose. The day of a lock and its side follow from the simulator's seed, which is a secret of its host: whoever knew them would know the prices to come. The day before a lock begins has its other drills like any day: they follow the table above, and one that was due and did not come would say that a lock begins at the next open. The three days of the lock have no other drill. In the other nine stocks no drill moves a price. `pnpm drill limit-lock` plays the lock in the same stock unless `--symbol` names another, which on a desk that visitors trade on gives them the straddle back.

`GET /v1/drills` shows every event that has begun, and nothing that is still ahead. The simulator itself tells the engine, which serves the open API, of an event only once it has begun. The operator can read the whole log from the simulator with the operator's token.

`budget-full` and `kernel-down` are not on the calendar: one needs the bots' keys and the other the host.

## The walk-through

`pnpm demo` plays thirteen steps on a chain of its own, in simulated time, and is the same for everybody who runs it. A chain that others use cannot be moved forward in time. `pnpm walkthrough` therefore plays the steps that fit inside one simulated day against the desk whose addresses are in `.env`, through its open API and in real time, and prints where each transaction can be looked at.

| Step                                   | What it shows                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Faucet, session key, deposit           | A client pays no gas: the relayer sends what the client signed.                                               |
| Buy the currency pair                  | An instant path: the desk's own book, at the price after a fixed delay.                                       |
| Buy 300 shares                         | Hedge-first: the hedge's price and the client's, and where the margin is used up against the band of the day. |
| Buy 20 shares, and sell 20             | The inventory buffer, then an internal offset.                                                                |
| `lp-outlier`                           | The provider is dropped from the reference price, and the desk's price does not follow it.                    |
| `hedge-reject`                         | An order whose hedge is rejected is refused.                                                                  |
| `budget-full`                          | A full budget, the leverage that still fits, and the same order accepted with that margin.                    |
| A fill with the desk's signature alone | The contract refuses it, and the reverted transaction is on the chain.                                        |
| The daily statement                    | The last statement onchain with its transaction, how far the hedges cover the clients, and any break.         |
| The night, with `--night`              | It waits for the simulated evening: a stock position can then be closed and not opened.                       |
| The accounts close what they hold      | Nothing is left behind.                                                                                       |

The day's turn, the statement of the day and the limit lock take simulated days. The desk shows them by itself.

It trades with the labelled bot accounts and with nobody else's key: the first two as two clients, and all eight to fill a budget. No public number counts them. A step says what happened, not what was planned: while a symbol is on alert, for instance, the desk's own book takes nothing, and the walk-through then says that even 20 shares were hedged first.

What a step needs, it says when it is left out. The two drills that are events need the operator's way to the simulator (`DESK_SIMULATOR_URL`, `OPERATOR_TOKEN`). The fill with one signature needs the desk signer's key and a key that holds gas, the deployer's, because the relayer refuses to send what it knows will revert. `--leave-out` names steps to skip.

On one's own machine, `pnpm stack:local` writes the operator's settings for that desk to a file and prints its path. `DESK_ENV_FILE=<that file> pnpm walkthrough` runs against it, and so does `pnpm drill`.

## After a limit lock

A stock that locked at its limit is frozen onchain, and automation never reopens anything. It stays frozen until a person runs `pnpm reopen` on the machine that holds the admin key, and waits out the timelock's two minutes. The command refuses while the stock still sits at its limit. Once the stock trades away from its limit again, the status and the alert say that its lock has ended and the freeze still stands: lift it that day, since while it stands a statement of the attestor's key alone sets the price at which a position leaves through the escape hatch ([OPERATIONS.md](OPERATIONS.md), what needs a person).

So after each day's lock drill one stock is frozen until the operator reopens it. That is the drill working as it should: what a person must do is part of what it shows.
