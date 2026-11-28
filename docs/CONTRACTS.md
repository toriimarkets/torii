# Contracts

> Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives or money are involved. Not an offer of any financial product or service.

This document says what each contract does, who may change what, and which rules a fill must pass. It is the reference for anyone who reviews the code in `contracts/src`. The numbers behind the rules are in [RISK.md](RISK.md).

The contracts are unaudited. They run on Base Sepolia and on a local chain. The deployment scripts refuse every other chain.

## The five contracts

```mermaid
flowchart LR
  client([Client]) -- signs an order --> relayer([Anyone, in practice the relayer])
  desk([Desk signer]) -- signs the fill --> relayer
  risk([Risk signer]) -- signs the same fill --> relayer
  relayer -- settle --> S[DeskSettlement<br/>positions and fills]
  S -- reads the terms of every fill --> L[DeskLimits<br/>bands, states, budgets, caps, keys, pause]
  S -- lock, release, bad debt --> V[MarginVault<br/>all collateral]
  S -- statement up to date, marks --> R[ReconAttestor<br/>daily statement]
  R -- checks the client net --> S
  R -- reports capital --> L
  V -- holds --> T[TestUSDC]
  risk -- rolls the day, tightens --> L
  att([Attestor]) -- attests --> R
  admin([Admin key]) -- schedules, waits, executes --> TL[Timelock] -- loosens --> L
```

| Contract         | What it holds                                                                                                | Who changes it                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `TestUSDC`       | The test collateral, symbol tUSDC, six decimals, with permit. A faucet gives each address 5,000 once.        | Faucet role mints within that rule. Nothing else mints after deployment.   |
| `MarginVault`    | All collateral: each client's free collateral and margin, desk capital, the insurance fund.                  | Only `DeskSettlement` moves collateral between accounts.                   |
| `DeskLimits`     | Every limit a fill is judged by: bands, symbol states, budgets, caps, the signing keys and the pause switch. | The risk signer tightens at once. The timelock loosens after a delay.      |
| `DeskSettlement` | Positions, fills, forced actions, session keys.                                                              | Anyone may submit. What is submitted must carry the right signatures.      |
| `ReconAttestor`  | The desk's daily statement, the marks, the heartbeat.                                                        | The attestor key posts. The contract checks what it can against the chain. |

The admin is an OpenZeppelin `TimelockController`. Nobody holds its own admin role, so its delay can only change through itself.

None of the contracts is upgradeable. The five point at each other with immutables. The vault and the attestor are deployed before the settlement contract exists, so they are given the address it is about to get; the settlement contract's constructor then checks that all of them agree and reverts if they do not.

Code size keeps `DeskLimits` and `DeskSettlement` apart: one contract with both would be over the 24 KB limit. The split is also the split of duties. `DeskSettlement` reads the limits and writes nothing there.

For the same reason the settlement contract's code is in three parts. `DeskSettlement` itself holds the state and checks who signed. What a fill or a forced action then does to the state is in two libraries it is linked with: `DeskFills` (a client's fill, and adding margin) and `DeskForced` (a forced reduction, a takeover, the closing of a takeover book, the escape hatch, overnight interest). A library's code runs in the settlement contract's place, on its state, and every event comes from the settlement contract's address. Which libraries those are is written into the contract's code when it is deployed and cannot change: this is not a way to upgrade. `DeskBook.sol` has what the three share: the state as one struct, the types, the events and the errors. A fill costs about 8,300 gas more for it.

## Units

- A price is JPY x 1e4. An FX rate is USD/JPY x 1e4.
- A size is a whole number of units: 1 USD for the currency pair, JPY 1 times the index level for the index, one share for a stock.
- Collateral has six decimals.
- A ratio is in basis points.
- Time is `block.timestamp`. The chain produces a block every 200 ms and five blocks share one timestamp, so nothing counts blocks.

Every rounding goes against the position. Notional, margin, loss and budget usage round up. Profit rounds down. `DeskMath.sol` holds the arithmetic, `packages/params` holds the same functions in TypeScript, and both are tested against one vector file.

## The keys

| Key         | What it may do                                                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client      | Signs orders, session keys, withdrawal requests and margin top-ups.                                                                                             |
| Session key | Signs orders and margin top-ups for one client, up to a cap per order, until it expires or is retired.                                                          |
| Desk signer | Signs fills. The engine holds it.                                                                                                                               |
| Risk signer | Signs the same fills, with a different key. Rolls the day. May tighten any state or limit at once, and may pause.                                               |
| Attestor    | Posts the daily statement.                                                                                                                                      |
| Guardian    | May pause and may tighten a symbol's state.                                                                                                                     |
| Admin       | Proposes and executes on the timelock. Everything that loosens goes this way: reopening a symbol, raising a limit, unpausing, replacing keys, listing a symbol. |
| Relayer     | Submits transactions and runs the faucet. It has no other authority: anyone may submit valid data.                                                              |

Two keys must agree on every fill. The contract refuses a configuration in which the desk signer and the risk signer are the same key.

## A fill

A client signs an `Order`. The desk and the risk kernel both sign one `Fill` of it.

```
Order   { trader, symbolId, isBuy, size, worstPrice, marginBps, reduceOnly, expiry, nonce, originId }
Fill    { orderHash, price, size, fxRate, path, hedgeRef, issuedAt, deadline }
Session { trader, key, validUntil, maxNotionalPerOrder }
```

All of them are EIP-712 typed data. A client can be a smart account (ERC-1271). Such an account is asked whether it signed with a fixed amount of gas, 150,000, and the call is refused beforehand if the transaction could not hand over that much: the relayer pays for the transaction, and a signer with all of its gas could burn it, or tell a trial call from the transaction by the gas it is handed and say yes only in the trial. A contract can still answer by the block it runs in, yes at the latest block, where the relayer tries a transaction, and no in the next, where it lands, so the desk's relayer sends no registration of a session key for a trader that has code: such a trader registers its key with `registerSession` itself, and trades through the key once the desk has read the event of it.

`settle(order, clientSig, fill, deskSig, riskSig)` checks, in this order:

1. The client signed the order, with the wallet or with a registered session key that outlives the order.
2. The desk signer and the risk signer signed this fill of this order, and the fill was not used before.
3. The price is no worse than the client's worst price.
4. The price is inside the symbol's band, and the FX rate is inside the currency pair's band.
5. The fill was issued before the order expired, it settles before its deadline, and the deadline is at most 30 s after it was issued.
6. The position carries the required margin after the fill.

The guards of the same call:

- **State.** `Open` allows everything. `CloseOnly` allows reductions. `Frozen` allows no client fill.
- **Session.** A stock position can be opened or increased only in the day session, which is the first three fifths of a simulated day. The contract computes this from the time. Nobody has to switch it.
- **Fresh bands.** Opening needs today's band for the symbol and for the currency pair. If nobody rolled the day, positions can only shrink, and only while the market is inside the band that stands: a reduction at a price outside it is refused, and after that the escape hatch is the way out.
- **The daily statement.** A position can be opened on a day only if the day before has been attested. One missed statement stops everything new when the next day starts.
- **Budget.** Per symbol and side, and per account: see below.
- **Caps.** Open notional over all symbols, and notional per second.
- **Pause.** Nothing settles.

An order can settle in several fills, up to its size. `orderFilled` counts what is spent of it: by a fill, or by a lock. A fill never takes a position through zero: a flip is two fills, a close and an open.

For the currency pair a fill's price and its FX rate are one number, and the contract requires that they are equal: the pair's profit and loss converts at its own price.

### An order that the desk hedges first

`settle` is one step: the client's authority, the margin and the fill are one transaction. That is right where the desk does not trade for the order before the fill, because a fill that is refused then leaves nothing to close. Where the desk hedges first, the same order of things would let a client make the fill fail after the hedge: by moving free collateral away, by retiring the session key that signed, by a smart account that changes its answer. So such an order takes two steps.

```
OrderLock { orderHash, size, price, fxRate, issuedAt, deadline }
```

**`lock(order, clientSig, orderLock, deskSig, riskSig)`**, before the hedge.

- The client's authority is checked as in `settle`, and for the last time.
- The desk signer and the risk signer sign the lock. A lock is used once.
- A fill under it is no larger than `size`, lies between the order's worst price and the lock's `price`, and converts at the lock's `fxRate`. It settles until `deadline`, which is at most 30 s after `issuedAt`.
- The order must be valid, and for no longer than the 7 s the desk keeps an order. The lock spends `size` of the order, whether a fill follows or not, so nobody locks one order again and again.
- Everything that could refuse the fill is decided here, for every fill the lock allows: the bands at both ends of the range, a session key's cap and the cap on one second at the far end, and for an order that opens the state, the session, fresh bands, the daily statement, the margin rule and the budget, at each end of the range for the whole size. What a fill needs is a straight line in its size and in its price, so no fill between the ends needs more than the larger of the two.
- A side whose count is too far behind the price refuses a lock by the lock's own `price`, which is where the market stands. The order's worst price is counted like the other end and refuses nothing by that rule: it is where a fill may land, and the market is not there. So a lock whose range crosses a step of the exchange's limits is counted for the scenario beyond the step, and is not turned away for a price nobody has traded at.
- The most margin such a fill can post moves out of the client's free collateral. The most room and notional count as used. A lock for an order that reduces holds nothing.
- One lock stands for an account in a symbol at a time. While it stands, the position changes through its fill only: a fill in one step and a second lock are refused, and the escape hatch waits.

**`settleLocked(order, orderLock, fill, deskSig, riskSig)`**, after the hedge. It needs the desk's two signatures over the fill and nothing of the client.

- The fill must be inside the lock, before the lock's deadline, and inside the bands of that moment.
- Neither the symbol's state nor a full budget refuses it: the lock decided those, and the desk has hedged since. Only a pause stops it.
- The fill is counted against the scenario of its own moment, in place of the room the lock held. It posts its share of margin by the order's rate. Where the whole position needs more at that moment, because a band was announced in between, the rest comes out of what the lock holds, as far as that reaches.
- One fill ends the lock. What it did not need of the margin goes back to free collateral.

**A lock ends without a fill** in four ways, and each gives the margin and the room back. Anyone calls `releaseLock` once the deadline has passed, and a pause does not stop that. Before the deadline the desk signer's signature over that lock releases it (`releaseLockEarly`), which the desk does at once when its hedge did not trade. If that transaction does not go through, the desk sends `releaseLock` once the deadline has passed, and again until the lock is gone: the contract does not end a lock by itself. A forced reduction and a takeover do not wait for a lock: they end it, so that an order on its way cannot keep a position that is due from being reduced, and the fill of that lock no longer settles. And the client's next order, or the escape hatch, ends a lock whose time is over.

For the currency pair a lock names its price as its FX rate, and a fill under it converts at its own price, wherever that is in the range. A thousand dollars of the pair are a thousand dollars at every price, so the margin and the room do not depend on where the fill lands.

A session key is registered once, with the client's signature, for a time that has not yet ended. The client retires it with `revokeSession`, or with a signed revocation that anyone can submit through `revokeSessionFor`, since a client holds no gas. The key can sign its own revocation too. A retired key cannot be registered again.

## The margin rule

For every symbol, a position must carry the initial margin rate on its entry notional. For a stock that is the daily limit over the base price. For the index it is 12% and for the currency pair 4%.

A stock position must also carry enough margin that the price can go from its entry to the far end of the band without using the margin up. The loss is in yen and the margin is in dollars, so the contract converts the loss at the **lowest FX rate of the day's FX band**. A stronger yen makes a yen loss cost more dollars, and the yen tends to strengthen on the days Japanese stocks fall. With this rule the margin covers the loss at any price inside the price band and any FX rate inside the FX band.

```
required = max( entry notional x initial margin rate ,
                size x distance from entry to the far end of the band, in collateral at the FX floor )
```

If tomorrow's band was announced, a stock position must meet it as well, so that nothing is opened today that would be reduced by force at the close.

What this costs: with the currency pair in the middle of its band, a stock position at full leverage posts about 8.7% more than the limit alone. For a stock at 3,418 yen with a 700 yen limit that is 22.3% of notional instead of 20.5%, or 4.5 times leverage instead of 4.9.

The whole position must meet the rule after an increase, not only the part that was added.

## The loss budget

Each side of each symbol has a loss budget of 3% of capital. What a side uses of it is counted against the scenario the side will meet, not the scenario of the day its positions were opened. Budgets and usage are in collateral.

### A stock: counted position by position

A stock position is counted against two prices: where its side loses in the single-symbol scenario, and where it loses in the disaster scenario.

```
usage        = max( 0, loss from the entry price to the single-symbol price + cost of closing there - margin )
second usage = max( 0, loss from the entry price to the disaster price      + cost of closing there - margin )
```

- The scenario prices are those of [RISK.md](RISK.md), from the base of the count. In the single-symbol scenario they are the base plus and minus one move, the larger of the two, which is the upward one in yen. The lower price is floored at zero. The disaster scenario has a move of its own each way.
- The cost of closing is 0.5% of what the shares are worth at that price. A position that the desk must buy or sell back is not closed at the scenario price but a spread, some ticks and a commission beyond it.
- The loss is in yen. It is counted in dollars at the rate the limits contract keeps for that: the currency pair's base of the day, or a lower rate once the risk signer has named one by day or announced one for tomorrow.

For a stock at 3,418 yen the single-symbol prices are 968 and 5,868. A short of 100 shares at full leverage, sold at the base, has 2,450 yen a share to go: 1,533.84 of loss and 18.37 for closing, less 476.55 of margin, is 1,075.66. A long has the same way to go, and closing 100 shares at 968 costs 3.03: it counts 1,060.32.

**When a side is counted again.** `DeskLimits` keeps, for each stock, the base its scenarios start from. That base changes with the day's roll, with each announcement of tomorrow's band, and by day with `markStep`, by which the risk signer names the price of the moment. With a new base, each side whose own two prices have become worse is to be counted again. That is not always the side the base moved against: the exchange's limits step with the price, and long and short share the larger move, so a base that rises past such a step widens the scenario on both sides. A side whose prices have not become worse keeps its figures, which are then more than a new count would give it. A lower rate for the yen makes every stock position's figure too small, on both sides, so it is a count of every stock.

**Nothing opens on a side until its count is complete.** The count is `recount(symbol, side, accounts)` in the settlement contract. Anyone may call it. The risk kernel does, right behind whatever started the count. It counts each position that it is given against the count of the moment, and the side's takeover book with them. Until every position of the side carries the count, the settlement contract takes no fill that opens or increases a position on that side.

**A fill is counted against the worse of two.** The prices its side was last counted against, and the prices of the scenario that starts from the fill's own price. For an increase the whole position is counted so. Where the scenario from the fill's price is worse than the side's by more than a quarter of the daily limit, the fill is refused: the older positions of the side are counted for less than the scenario from there would cost, and a newcomer would take room that they will need at the next announcement. That is the case when the price has moved that far since the count, and at once when it has passed a step of the limits. The risk kernel has the side counted from the price of the moment first, and it does so at half that distance.

On a day when two closes at a limit have made one side's limit four times as wide, nothing opens on the side that loses there.

**One count is one transaction.** A count that needs several can be kept from finishing, and while it is not finished nothing opens on the side and nobody on it is reduced for the budget. So a side holds at most 700 positions. One count costs about 106,000 gas and 16,460 for each position, measured: a side that is full takes 11.6 million, and Base takes 16,777,216 in one transaction. A test counts a full side and holds the 700 against 70% of that. Adding to a position takes no place, a position that is closed gives its place back, and places do not expire.

**The least margin a position carries.** A place must cost something, or one grant of the faucet fills a side with positions of a few dollars. So a position carries at least 1,000 of margin, in every symbol and whatever its size. A grant of 5,000 opens five positions at most.

An order names its margin as a rate, and the least margin is an amount. A fill that opens a position, or adds to one that carries less, posts its share by the order's rate and what the position then still lacks of the least margin, both out of the account's free collateral. A rate that reached the amount at one price and for one size would fall short at a better price and for a part of the order, and the desk has hedged by then. A lock sets the same amount aside.

A client's order that reduces a position leaves the least margin on it, or closes it: a fill that would leave less is refused, unless what is left of its order takes the rest of the position. Closing the whole position is always possible, and the desk may fill such an order in parts. Margin is released in proportion, so if the desk fills only a part of an order for a whole position, what stands is a position with less than the least margin, until its owner closes it. Forced actions and overnight interest may leave less too.

The tests of the other rules, in the contracts and in the services, run without the least margin: their positions are single board lots at full leverage, so that the margin rule and the budgets are what bind. The least margin has tests of its own, and the demo, the drills and the test of the five processes run on the deployment's figure.

### The index and the currency pair: a straight line

These two are counted by rate, whatever margin is posted:

```
usage = notional x ( scenario move + cost of closing - maintenance rate )
```

A position in these two may lose down to maintenance before the desk may reduce it, so only the maintenance margin can be counted on when the scenario comes. Adding margin frees no budget. The use is a straight line in the size, so it follows from the size of the side, and nothing is counted position by position.

- **The index:** 16% and 0.1% for closing, less 6%, is 10.1% of the notional. The notional is taken at the price the limits contract keeps for the index: its base of the day, or tomorrow's once that is announced and higher, or a higher price that the risk signer has named by day. The cap per side is about 594,000.
- **A short in the currency pair:** 8% and 0.1%, less 2%, is 6.1% of its dollars. The cap is about 983,000.
- **A long in the currency pair** holds dollars and owes yen. Its loss is paid in dollars at the rate after the fall, so a fall of 8% costs 8.7% of what its yen were worth before it, and what they are worth grows as the rate falls. So a long is counted on what the yen it owes are worth at the rate the limits contract keeps: 8.7% and 0.1%, less 2%, is 6.8% of that. Maintenance is measured on the same worth: a long may be reduced when its equity is below 2% of what its yen are worth at the price. With both, the count is exact: a long that may not be reduced costs no more than its count when the rate falls by 8%, whatever margin it carries and however far it has fallen already. The cap is about 882,000 at the rate of entry.

### The caps

- What a side uses may not pass the symbol's budget, 3% of capital. For a stock that includes its takeover book, and for every symbol what the locks that stand on the side hold.
- One account may use at most a fifth of a symbol's budget. A stock position that opens or grows is held to that share against the scenario from the far end of the day's band on its losing side as well, the lower end for a long and the upper for a short, or against the prices it is counted against if those are worse. The check is made at a fill and at both ends of a lock. Within a day the risk signer steps the base inside the band. For a short the scenario from the band's upper end is the worst that any count of that day can meet, a step of the exchange's limits included. For a long the lower end is not: long and short share one scenario move, the larger, which steps up where the exchange's limits step, so from just above such a step inside the band a long's scenario price is lower than from the band's lower end, 700 from 3,600 against 968 from 3,418 in a band of 3,418 to 4,818. The contract holds a long against the band's lower end, and the risk kernel, whose signature every fill needs, against the lowest scenario price that any base inside the band gives (`shareFarOutPrices` in `packages/params`), and the open API with it. So a position with margin to the scenario price, which uses nothing of the budget today, uses no more than one account's share through every step of the day it was opened on: a short by the contract's check, and a long by the kernel's. What a position comes to use on a later day, from that day's band, is the rule for a side that stands over its budget.
- A stock's side may not use more than 15% of capital by its second usage. A position that carries the margin for the whole single-symbol scenario uses nothing of the budget at any size, and the disaster scenario goes further than its margin.
- A fill is held to a cap only if it adds to what the side uses: a side that stands over for another reason does not refuse a fill that adds nothing.
- A position's figures are counted anew whenever the position changes: with a fill, with margin added, and with interest that is taken from its margin. A position that a fill counted against the scenario from its own price, beyond its side's prices, stays counted against those prices whatever counts it again: margin added, a part closed, interest, and a count that a fall of the pair's rate starts, which changes the rate a loss is counted at and not the stock's prices. The contract writes down how far beyond, in hundredths of a yen rounded up. A count that the stock's own price starts, when its side's own scenario prices change, starts from those prices again.

### A side that stands over its budget

A new count can find a side over a cap that it was inside of the day before, and so can a fall of the capital. No fill takes it further. What brings it back:

- **Margin, for a stock.** Margin added lowers a position's use one for one, and the position is counted at once.
- **The desk's own book first.** While the takeover book of that side holds anything, no client is reduced for the budget.
- **`reduceForBudget`.** When `recount` finds a side complete and over, it writes down the share by which it is over: 4.53% for a side that uses 62,844 of 60,000. The desk signer and the risk signer may then reduce each position of that side by that share of its size, rounded up to a whole unit, once in one count. The fill names its hedge close and carries no fee, margin is released in proportion as when a client reduces, and the price must be within a quarter of the daily limit of the price the risk signer last named. Once the side stands inside, nothing more is taken. Within one count the share only rises, so that nobody lowers it for the positions that are reduced last. For the index and the currency pair `recount` has nothing to count and only writes the share down. The desk locks each such reduction first, with `lockBudgetReduction`: see [what the desk may do without the client](#what-the-desk-may-do-without-the-client).

The risk kernel decides who is reduced and when: [RISK.md](RISK.md), section 8. It takes off what a position still owes after what its owner gave up by margin or by closing, the position that owes most first, and only for a count that was made from a close it named itself.

What the two keys can do with it that they could not before: cut a well-margined position on a side that a count they started finds over, by that side's share, at a price near the one the risk signer named, with no fee. What the risk signer alone can do: start counts, and so close sides to opening for the time each count takes, which it could do by pausing as well.

Capital is one figure in `DeskLimits`. A statement that reports a lower capital lowers it at once, by a step of 5% of the figure it finds at the most (`CAPITAL_STEP_BPS`): a statement is the attestor's word alone, and a lower capital puts sides over their budgets. The risk signer lowers it to any figure at once, and the risk kernel does so when its own figure for the capital is 2% under the chain's, so a real loss shrinks every budget the same day. While the chain's capital, or a symbol's share of it, is clearly under what its own sources give, the kernel reduces for the budget no further than its own figures ask, and alarms: [RISK.md](RISK.md), section 8. A statement that reports a higher capital brings the figure back up, and no further than two things the attestor's key does not write: the desk capital the vault itself holds, and the last figure the timelock set. Beyond that only the timelock raises it. A higher capital loosens every budget, and loosening is never one key's to do.

## What the desk may do without the client

Each of these needs the desk signer's and the risk signer's signatures over a fill that names the action, the account and the symbol. The fill must be inside the bands and in time, like any other.

**`forceReduce`** reduces a position that is under-margined: a stock position whose margin no longer covers the distance to the far end of today's band or of the band announced for tomorrow, or any position whose equity at the fill price is below maintenance: half the initial margin rate on what the position is worth at that price. For a long in the currency pair that is what the yen it owes are worth there. The fill must carry the reference of its hedge close. The margin stays with what is left of the position: only the loss and a fee of 0.5% of the reduced notional leave it. That is what brings the rest of the position back inside the rule. The fee goes to the insurance fund.

**`lockReduction`** comes before it. The desk closes its hedge before the fill of a reduction reaches the chain, and a client whose margin landed in between made that fill fail: the desk put its hedge back at its own cost, and the client could do it again. So the desk locks the reduction first. The lock is a fill that both keys sign, with no hedge: its size is the most the reduction may take, and its price and rate are those at which the position is under-margined. The contract checks the rule then and writes down the units and the lock's end. Until then `forceReduce` takes up to that many units whether or not the position is still under-margined: margin that is added after the lock stays on the position and does not stop the reduction. The time to add margin is before the lock. One fill ends the lock, and its time ends it otherwise: the deadline of the lock's fill, or half a minute after the block that made the lock, whichever is earlier. A fill's own dates do not bound a lock, because nothing keeps a fill from being dated ahead of the chain. It holds nothing of the client's and no room on a side. It holds what a fill at its price pays of the hour's ceiling on profit, as the lock of an order that reduces does, and gives back what the fill did not pay, so that another account's profit between the lock and the fill does not make the fill fail after its hedge. A fill passes under the lock only at the lock's price or worse for the client, and at its FX rate (the currency pair at its price): a fill at a better price would pay more than the lock holds, and is held to the rule without a lock. A lock on an order of the account's ends with it, as it would with the reduction itself. A reduction without a lock is still taken, for a position that is under-margined at the fill.

**`takeOver`** applies while a stock is frozen at a limit. A position on the losing side whose equity at the limit price is zero or less moves to the desk's takeover book, marked at the limit price. The client loses the margin and no more. What the margin does not cover at the limit price is bad debt at once.

**`settleTakeover`** closes part of a takeover book at a price inside the band, with the reference of its hedge close. A loss against the takeover mark is bad debt. A gain stays with the desk.

A forced action, the closing of a takeover book, a reduction for the budget and a close on request each name the hedge that closed them at a provider. The contract takes none without a reference. That the reference is a real execution, of that size and that side, is the risk kernel's check before it signs, against the provider's own record.

**`reduceForBudget`** reduces a position on a side that stands over its budget, by no more than that side's share. See [the loss budget](#a-side-that-stands-over-its-budget).

**`lockBudgetReduction`** comes before it, as `lockReduction` comes before a reduction by force, and for the same reason: the desk closes its hedge before the fill reaches the chain, the contract takes a reduction for the budget only while the side stands over, and margin that brought the side back inside in between made the fill fail. The lock is a fill that both keys sign, with no hedge, whose size is the most the reduction may take. The contract asks then all that `reduceForBudget` asks: the side was held against its caps in the count of the moment and stands over, the desk's own takeover book on it is empty, the position was not reduced in this count, the size is no more than its share, and the price is near the one the count was made from. Until the lock ends `reduceForBudget` takes up to that many units without asking again, but for the price, which is the price of the hedge. Margin that anybody on the side adds after the lock stays where it was put and does not stop the reduction. The lock ends as the other does: with one fill, with the deadline of its own fill, or half a minute after its block. It is a lock for the budget and for nothing else. A reduction by force, which takes a fee, does not pass under it, and a reduction for the budget does not pass under a lock that was made for the margin rule or for a request. It holds what its fill can pay of the hour's ceiling, and its fill is held to its price and rate, as under the lock by force.

The contract knows a side and its share. It does not know what one position's owner has given up already: that is the risk kernel's record, and the kernel signs a lock for what a position still owes. So a position whose owner cures it between the kernel's signature and the lock's block is reduced all the same. The time to cure is before the desk begins.

Bad debt is paid by the insurance fund first. The desk bears the rest. No other client pays, in any case.

Forced actions work in every symbol state, so the desk does not have to wait for anyone to lift a freeze before it reduces risk. A pause stops them.

## Withdrawals and the escape hatch

A withdrawal takes two steps: a request, signed by the client and submitted by anyone, and the payment after 60 s. The request reserves nothing. Fills of orders the client already signed still settle, and the withdrawal pays what is free when it runs. The delay is longer than an order's validity and the settle window together, so a withdrawal cannot overtake the fill of an order that was signed before it was asked for.

**An account's own money.** The vault counts for each account what it deposited and has not taken out again. A withdrawal pays that first, and nothing refuses it: no allowance, no pause, no hold. No fill and no signature of the desk writes that count: only tokens the vault received from the account raise it.

**Profit.** What a withdrawal pays beyond the account's own money is profit, and profit is bounded twice.

- _What desk capital may become clients' profit: 100,000 an hour._ The profit of every reduction and interest paid to a client count, gross: what other clients lose does not offset it. A fill, a forced action or the desk's answer to a request to close that would pass the ceiling reverts. A lock for an order that reduces counts the most its fill can pay, before the hedge, and gives back what was not paid. An interest payment that does not fit waits for a later batch. Only the timelock sets the ceiling. It bounds what the two keys that sign fills could credit to accounts of their own before a person pauses the desk.
- _What profit may leave the vault: 100,000 an hour._ A deposit gives nothing back to it, so taking profit out, putting it back and taking it out again counts once. The risk signer can lower the figure at once.

Both are counted in twelve slots of five minutes: no more than the figure passes in any 55 minutes. A count by the clock hour lets one allowance pass in the last second of an hour and another in the first second of the next.

**What a key can hold, and for how long.** A withdrawal pays what may be paid now. Profit is refused while the desk is paused and beyond what the hour's allowance has room for. What is refused stays requested, and is held from that moment. The amount held is profit that was free when it was refused, kept in up to four parts (`HOLD_PLACES`), each with the moment it was refused (`holdsOf`). A request that is executed again is refused as much or less, since what stays requested is what was refused: then every clock stays, and what was paid comes off the oldest part. More is refused only after a new request of the account's own, and what is more gets a part of its own, from that moment. So nothing refused leaves through the hatch before two simulated days after its own refusal, and what a part holds is payable two simulated days after the refusal it was made for. Where all four places are taken, the two oldest parts become one if both are due, which moves no clock that runs; if they are not, what is more waits, asked and not held, until a place is free, and is held from then on a clock of its own. Only the account's own requests bring it there, five requests for more within two simulated days, each refused: an execution by anybody else makes no part. A place is free at the soonest when the oldest parts fall due, so that fifth amount can leave nearly four simulated days after its own refusal: 3.81 in the independent review's measure, where the owner took each part out at the first moment it could and executed its request again. Cancelling the request and asking again at once puts everything refused on one new clock, payable two simulated days later: 2.03 after the fifth refusal in the same measure. Nothing refused later goes on an older clock. A request that stands from an account's first day starts no clock early: profit is held from the moment a withdrawal is refused it. Two simulated days after a part's refusal the account takes it out itself, through `escapeWithdraw`, pause or not, inside the allowance as the timelock set it, oldest first: a figure that one key lowered holds nothing beyond those two days. So neither the guardian's key nor the risk signer's holds an account's own money at all, or its profit for longer than two simulated days after its refusal, but for that fifth amount: nearly four simulated days, 3.81 as measured, and only where the account's own requests have taken every place.

The timelock can hold the payment of all profit for 24 hours, on the ordinary way and through the hatch. That is the time to act when keys are taken. A hold cannot be renewed: the next one cannot begin for seven days after the last has ended.

A deposit is refused while the desk is paused, so that nothing new comes to sit among what is held.

Unrealised profit cannot be withdrawn: it is not in any account until a position is reduced.

In this version nobody can withdraw desk capital or the insurance fund.

### A request to close

A client can ask the desk to close a position: `requestClose`, or a signed request that anyone submits. The desk answers with `closeOnRequest`, a fill that the desk signer and the risk signer both sign, with the reference of its hedge close, a price inside the band and no fee. It works in every state of the symbol but a pause, a freeze included, and it may close a part: that does not start the request's clock again. A request exists only for a position that exists, it can be taken back, and it ends with the position.

The desk closes its hedge for a request before its fill reaches the chain, and a request that was taken back in between made that fill fail. So the contract writes down when a request was taken back, and `closeOnRequest` still settles a fill that was issued no later than that second. The desk dates such a fill with its reading of the chain in which the request stood, before it closes its hedge. A fill settles half a minute after it was issued at most, so that is as long as a request that was taken back can still be answered.

**`lockCloseOnRequest`** comes before the hedge too, as the two locks of a reduction do. It is a fill that both keys sign with no hedge, while the request stands, and its size is the most the close may take. Under it `closeOnRequest` settles whether or not the request still stands. It holds what a fill at its price pays of the hour's ceiling on profit, so that another account's profit in between does not make the close fail after its hedge, and its fill is held to its price or worse for the client and to its rate. It ends as they do: with one fill, with the deadline of its own fill, or half a minute after its block.

Nothing is added to a position while its request stands: an opening fill and the lock of one are refused (`CloseRequestStands`). Two simulated days after the request the hatch is open for the position at the last mark, and a position grown behind the request would leave there, at a price the market may have left. Taken back, the request no longer stands.

If the position still stands two simulated days after the request, `escapeClose` opens for it with the next statement, whatever kept the desk from answering: a pause, a freeze by one key, a service or a provider that is away.

### The escape hatch

`escapeWithdraw` and `escapeClose` need nobody's signature, and a pause stops neither. They are open in two cases.

- **For everybody, while the attestor is silent.** If the attestor posts nothing for two simulated days, every client can leave. `escapeWithdraw` pays the account's own money at once, and profit inside the hourly allowance as the timelock set it. `escapeClose` closes a position and gives the margin back, less any loss at the mark of the last attestation. It shuts again with the next attestation.
- **For what was asked and not done, while statements keep coming.** Profit that a withdrawal was refused two simulated days ago, and a position whose owner asked the desk to close it two simulated days ago, from the first statement that is posted after those two days.

**The price of an exit.** A position leaves at the last attested mark. Two rules keep that mark from being an option for whoever chooses the moment.

- _Not an earlier mark._ A requested exit opens only when a statement has been posted after its two days were over, so it is priced at a mark that nobody knew when they ended. While statements keep coming that mark is a simulated day old at most. A pause changes nothing about the price: a key that pauses cannot keep statements from coming, and a client who did not cause the pause is not made to pay for it.
- _A stock that is frozen locked at a limit against the position, and that the attestor's last statement says closed locked there,_ has not traded at its mark. It leaves at the far end of the band the stock can have today: the limit that the exchange's table gives from the attestor's last mark, the close the statement reports locked (`limitFrom`), four times as wide where the attestor's statements of two days in a row reported that lock. The statement says it in a line of its own (`closedLocked`), which the attestor contract keeps with the mark and with how many days in a row it has said so. Neither the risk signer's roll nor today's band is asked: the risk signer may freeze a stock and roll its days, and a band rolled from a false close can end at the stock's true price. The key that pauses can also freeze a stock with a lock, at a limit or not, and without the statement's line the position leaves at the mark: no key that freezes sets a price. Without the line a position leaves at the last mark, and at its entry if there has never been a statement: the desk bears what lies beyond. No band or roll of the risk signer's goes into the far end either. Between the day's turn and the roll the contract works that end out itself, from the end of yesterday's band and the limit of the new day, four times as wide after two closes at the limit. So a short in a stock locked at the upper limit does not leave at yesterday's limit while the stock opens beyond it.

When statements stop, the hatch opens for everybody two simulated days after the last one, at the last mark, pause or not.

A mark is the attestor's word. The contract takes one only inside the band that stands onchain when the statement is posted, and the band is the risk signer's roll. Inside it a false mark can cost a client who leaves through the hatch up to one day's limit, and never more than the margin, and it can spare a losing position that much. The client sees the mark before leaving, and only the owner of a position sends it through the hatch.

**The hatch takes nothing from the desk.** Nothing ever leaves desk capital or the insurance fund at a price that the desk signer and the risk signer did not both sign, and a mark is the attestor's word alone. So:

- It pays no profit. A position that shows a profit at the last mark, or that has no mark, closes at its entry price.
- It books no bad debt. A loss stops at the margin, and the insurance fund is not charged.

A stale mark, or a mark set by the attestor's key alone, therefore cannot move anything out of desk capital or the insurance fund.

No signature of the desk goes with an exit through the hatch. `EscapeClosed` carries the size of the position that left, and that event is how the desk's own books learn of it.

**New positions stop long before the hatch opens.** The statement of a day can be posted only once that day is over, and a position can be opened on a day only if the day before has been attested. So, counted from the last statement:

| When                                                    | What happens                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Until the end of the day it was posted in               | Normal trading                                                                       |
| From the start of the next day, until a statement comes | Nothing can be opened or increased. Reductions, forced actions and withdrawals go on |
| Two simulated days after it was posted                  | The escape hatch opens                                                               |

At least one whole simulated day lies between the second line and the third. When a position is opened, the mark is never older than the last close.

**What is left.** A client who escapes avoids the loss since the last mark, and the desk bears it. A loss beyond the margin at that mark is the desk's as well. That is the price of a hatch that needs no operator. It is why the attestor must never fall silent while the engine runs.

## The day

The contract knows the simulated day from the time: day 0 starts at an epoch fixed at deployment, and each day takes 1,800 s.

- **`rollDay`** sets each symbol's band for a day from the previous close, less the exchange's adjustment on an ex-dividend day. The close must be inside the band it closed in. The base of an ex-dividend day is the exchange's: the close less the dividend, where the market opens. So a band moves by one limit a day, and by the dividend on an ex-dividend day, which the contract bounds at a tenth of the close, whoever holds the risk signer's key. Days that were missed are rolled one after another.
- **`announceNextBand`** stores tomorrow's band from a provisional close, before the close. On the eve of an ex-dividend day it carries the same amount as the roll will, and works the band out the same way: the margin rule tests a position against the announced band, so the band announced has to be the band the roll sets.
- **What positions are counted against.** For each stock the limits contract keeps the base that the budget's scenarios start from, the scenario prices from that base, the number of the count, and for each side the number of the count from which that side's positions have to be counted again. A new base comes with an announcement, with a roll to another base, with a reset by the timelock and with `markStep`. A base that has not changed starts nothing. For the index it keeps the price the notional is taken at, which by day only rises, and for the currency pair the rate at which a loss in yen is counted in dollars, which by day only falls. Every count takes its number from one clock for all symbols, so that a lower rate is one number that every stock is held against. See [the loss budget](#the-loss-budget).
- **The roll is held to the close that was counted.** An announcement made after a stock's close is the close itself. `rollDay` reverts if a stock's base is not the base of that announcement: a day that began from another base would begin on a scenario that nobody counted. Another base is the timelock's (`resetBand`).
- **`setExpandedLimit`** makes one side's limit four times as wide for today. The contract allows it only after two consecutive closes at that limit, which it counts itself.

## The daily statement

`attest(day, capital, perSymbol, reportHash)` posts, for each symbol, what stood when the day ended: the clients' net position, the desk's net position at its liquidity providers, the desk's own inventory, the budget usage of each side, the mark, and for a stock whether it closed locked at its upper or lower limit (`closedLocked`). Only a stock may have that line, and each statement writes it anew. The usage is the settlement contract's own count, read from the chain when the statement is built: it is the count of that moment, and not of the day's end.

The contract checks that:

- the client net equals its own count as it stood when that day ended. `DeskSettlement` keeps the clients' net of each symbol for each day on which it changed (`clientNetAtEndOf`), so a fill that settles while a statement is on its way cannot keep the statement out;
- hedge position minus client net position equals the desk's own position;
- each mark is inside the symbol's band;
- the day is over, and later than the last day that has a statement: a statement is posted for a finished day, once, and none for a day before one that has it. The contract does not ask that no day is left out: a day that was skipped has no statement, and the statement of a later day opens the day after it all the same.

It stores the marks for the escape hatch, reports the capital to `DeskLimits`, and counts as the heartbeat. The statement of one day is what lets positions be opened on the next: the attestor posts it when the day rolls.

## Tighten at once, loosen slowly

| Change                                                                                                                    | Who                              | When            |
| ------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | --------------- |
| Tighten a symbol's state, declare the limit it is locked at                                                               | Risk signer or guardian          | At once         |
| Lower capital, a cap, a share or a symbol's budget, the places on a side; raise the least margin                          | Risk signer                      | At once         |
| Name the price of the moment for a symbol's count (`markStep`)                                                            | Risk signer                      | At once         |
| Count positions of a side (`recount`)                                                                                     | Anyone                           | At once         |
| Lower the hourly allowance for profit that leaves                                                                         | Risk signer                      | At once         |
| Pause                                                                                                                     | Risk signer or guardian          | At once         |
| Bring capital back up after a fall, no further than the desk capital the vault holds and the last figure the timelock set | Attestor, with a daily statement | At once         |
| Reopen a symbol, raise any limit, unpause                                                                                 | Timelock                         | After the delay |
| Set the ceiling on what becomes profit in an hour, hold the payment of profit for 24 hours                                | Timelock                         | After the delay |
| Replace keys, list a symbol, change its parameters, reset a band, change the liquidation fee                              | Timelock                         | After the delay |

The stock market's day session reopens every simulated morning by the clock. That is the calendar, not a loosening: no key is involved.

## Starting values

These are set at deployment and can be changed as the table above says. They are values for the demo. A simulated day takes 30 minutes, so everything that is a delay or a timeout is short: the third column marks those.

| Value                                           | Setting                                        | Short because of the 30-minute day |
| ----------------------------------------------- | ---------------------------------------------- | ---------------------------------- |
| Capital                                         | 2,000,000                                      |                                    |
| Budget per symbol and side                      | 3% of capital                                  |                                    |
| Share of a budget one account may use           | 20%                                            |                                    |
| Faucet                                          | 5,000 per address, once                        |                                    |
| Withdrawal delay                                | 60 s                                           | Yes                                |
| Escape hatch opens after                        | 2 simulated days without a statement (3,600 s) | Yes                                |
| New positions stop after a missed statement     | At the next day's start                        | Yes: a day takes 30 minutes        |
| Settle window                                   | 30 s                                           |                                    |
| Order validity assumed by the delay check       | 7 s                                            |                                    |
| Timelock delay                                  | 120 s                                          | Yes                                |
| Open notional cap                               | 8,000,000                                      |                                    |
| Notional cap per second                         | 250,000                                        |                                    |
| Second cap of a stock's side, disaster scenario | 15% of capital                                 |                                    |
| Places on one side of a stock                   | 700                                            |                                    |
| Least margin a position carries                 | 1,000                                          |                                    |
| Cost of closing, a stock                        | 0.5% of the worth at the scenario price        |                                    |
| Cost of closing, index and currency pair        | 0.1% of the notional                           |                                    |
| Profit that may leave in an hour                | 100,000                                        |                                    |
| Desk capital that may become profit in an hour  | 100,000                                        |                                    |
| The timelock's hold on profit                   | 24 hours, none for 7 days after                |                                    |
| Liquidation fee                                 | 0.5% of the reduced notional                   |                                    |
| Maintenance margin, index and currency pair     | Half the initial margin                        |                                    |
| Interest bound per position and day             | 0.10% of notional                              | A simulated day                    |
| Ex-dividend adjustment                          | At most 10% of the close                       |                                    |
| Insurance fund at the start                     | 60,000                                         |                                    |
| Treasury reserve kept by the deployer           | 940,000                                        |                                    |

The liquidation fee is a starting value, not a production figure.

**Where the capital is.** In the demo the vault holds all 2,000,000 of desk capital. The insurance seed of 60,000 and the treasury reserve of 940,000 are on top of it, not part of it. The liquidity providers are simulated and hold nothing.

## What the contracts leave to the services

- **What adds up the symbols.** The contract enforces the budget per symbol and side, and holds each side of a stock to a second cap of half the disaster budget, so that any two sides together are inside it. It adds up no symbols. The count of the whole book against the disaster budget, and the same-direction budget, are the risk kernel's, which signs every fill.
- **Order validity.** The contract cannot see when an order was signed. The engine accepts no order that stays valid longer than a few seconds.
- **The pauses of the session calendar.** The contract enforces that stocks only open in the day session. The one-minute pause after the close and the short pause of the index and the currency pair are the engine's.
- **Size steps and board lots.**
- **Pending withdrawals.** A request reserves nothing onchain. If a client asks for a withdrawal and signs an order 58 s later, the withdrawal runs before the fill settles, and the fill fails after the desk has hedged. The engine and the risk kernel therefore count a pending withdrawal as collateral that is not there: what a client may trade on is free collateral less the pending request.
- **Gas for every key that sends.** The risk signer, the attestor, the guardian, the admin, the relayer and the deployer each hold test ETH. A guardian without gas cannot pause, and an attestor without gas opens the escape hatch. The services watch those balances and tell the operator while a key still holds three days of what it spends ([OPERATIONS.md](OPERATIONS.md)).
- **Staying alive.** A deployment that nobody rolls lets positions only shrink from the next day's start. One that nobody attests does the same, and opens the escape hatch two simulated days after the last statement. Both must be visible to the operator long before they happen.

## Not ready for production

- Unaudited.
- The risk signer and the desk signer together can move a client's position at any price inside the band, and can credit accounts of their own with desk capital by filling them at the two ends of a band. The ceiling on what becomes profit bounds that at 100,000 in any 55 minutes, and the same again each hour until a person pauses the desk: a pause stops every fill. Nothing takes a credit back.
- A forced reduction may take any size once a position is reducible, up to the whole position. Nothing in the contract limits it to what brings the position back inside the rule.
- A reduction that the two keys locked goes ahead for as long as the lock lasts, half a minute from its block at most, by up to the units they locked, though its owner has brought the margin back meanwhile. They can make a lock by force only for a position that is under-margined at a price inside the band, and one after another only while it stays so. They can make one for the budget only while the side stands over in a count that is complete, for no more than the position's share, and for a position that was not reduced in that count. A request to close that its owner took back can still be answered for half a minute, by a fill that is dated no later than the taking back or that passes under a lock made while the request stood. Both are there so that a client cannot undo what the desk has traded for, and both are bounded by that half minute.
- A fill of the desk's can still fail after its hedge is closed. A reduction or a close on request whose hedge got a better price for the client than its lock's is not under the lock: it is refused if it is no longer due without one, or if the hour's ceiling has no room for what it pays beyond what the lock held. A reduction for the budget is refused when the price has moved more than a quarter of the limit from the count's close since the lock, or when a new count has begun. None of these is a client's to bring about at will, and each costs the desk one round trip at a provider.
- A client who leaves through the escape hatch at the last attested mark avoids the loss since that mark, and any loss beyond the margin. The desk bears both. That is so when the attestor is silent, and for a position whose owner asked the desk to close it and was not answered for two simulated days, in a pause too. A stock that is frozen locked at a limit against the position, and that the attestor's last statement says closed locked there, is the exception: it leaves at the far end of the band the stock can have today.
- A pause holds a position for two simulated days and the statement after them. Its owner asks the desk to close, which the desk does not answer in a pause, and then leaves through the hatch at that statement's mark.
- An honest client's profit can wait: up to an hour when the ceiling or the allowance is full, two simulated days behind one key, and nearly four, 3.81 as measured, for an amount refused once the account's own requests had taken every place, a day behind the timelock.
- The attestor is trusted for the hedge figures. The contract can check them against each other and against the chain's client positions, not against a liquidity provider.
- A profit is paid from desk capital, then from the insurance fund. If both were empty, a winning position could not be closed until they are funded.
- Corporate actions other than the ex-dividend adjustment are not handled.
- Desk capital and the insurance fund cannot be withdrawn.
- The hour's allowance for profit goes to whoever asks first. An account with much profit can take all of it, hour after hour, and others' profit then waits for the two simulated days of the hatch, which counts against the same allowance.
- `depositWithPermit` goes ahead when the allowance is already there, so that a permit someone else submitted first does not block it. Anyone can therefore move tokens that an owner has approved to the vault into that owner's own vault account.

## On Base Sepolia

The current deployment is the second, of 27 November 2026. Its addresses are in [`contracts/deployments/84532.json`](../contracts/deployments/84532.json), with the commit they were built from and the sources: one value for every file under `contracts/src` at that commit, which `node scripts/contract-sources.mjs` works out from the files alone. A test holds the repository against it, so that `contracts/src` changes with a new deployment or not at all. Every contract's source is verified on the explorer. `pnpm deploy:sepolia` deploys and `pnpm verify:sepolia` verifies, which is the one command that is given the explorer key. `pnpm smoke:sepolia` has two labelled bot accounts take the faucet, deposit with a permit and settle four small fills through the relayer, without the engine: it is for a deployment that no services serve, because an engine that finds positions it did not make opens nothing. On a desk the walk-through makes the first fills, as `docs/OPERATIONS.md` lists for the evening of a deployment. The bots are team accounts, and no public statistic counts what they do.

The first deployment, of 15 November 2026, was for review, and no desk serves it. Its record named no sources. The current one was built from the contracts this document describes.

**Several blocks in one second.** The chain produced blocks 58,968,896 and 58,968,899 with the same timestamp, 1794715648. A fill settled in each:

| Transaction                                                                                                               | Block      | Timestamp  | Notional of the fill | Per-second counter after it |
| ------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------- | -------------------- | --------------------------- |
| [`0xf79dc59a…b8e022`](https://sepolia.basescan.org/tx/0xf79dc59a912a95425288db798d9b4bd17d5841bd8e221a5f2a9868eeb3b8e022) | 58,968,896 | 1794715648 | 813.873412           | 813.873412                  |
| [`0xacd44607…b4406d`](https://sepolia.basescan.org/tx/0xacd4460715b56a7f2cd7615edecc6f7850dcb6af3092b21caa942b3f9fb4406d) | 58,968,899 | 1794715648 | 1,000.000000         | 1,813.873412                |
| [`0xa7e88092…36f410`](https://sepolia.basescan.org/tx/0xa7e8809241ed5030ac20d728c4b55af0fd1d052f7dc14ae863ae2fe59a36f410) | 58,968,903 | 1794715649 | 406.936706           | 406.936706                  |

The counter carried over from one block to the next inside the second and started again in the next second. A cap per block would have let five times as much through.

## Tests

`pnpm test` runs them. `pnpm contracts:coverage` measures coverage and fails below a floor.

- Unit tests for every contract, with the checks of `settle` tested one by one and in order.
- Vector tests: `LimitTable` and `DeskMath` against the files `packages/params` generates.
- Fuzz tests of the guarantee itself: any stock position the contract accepts at full leverage, closed at any price inside the band and any FX rate inside the FX band, loses no more than its margin and books no bad debt.
- The limit-lock sequence over three days, with the numbers, once for a short sold at the base and once for one sold at the lower limit: in both the bad debt is no more than the budget the position counted.
- The escape hatch: it pays no profit at a stale mark, it books no bad debt, the attestor's key alone cannot make the desk pay, and new positions stop a whole day before it opens.
- Invariant tests: a handler plays clients, the desk, the risk kernel, the attestor and an attacker in random order. After every call: the vault holds exactly the sum of its accounts; each client's locked collateral is the margin of that client's positions; client net, budget usage and open notional are the sums over positions and takeover books; no side is over budget; no fill settled outside a band or without all three signatures; nothing grew in a symbol that was close-only, frozen, stale, out of session or paused; every position met the margin rule right after the fill that opened or increased it; no client lost more than posted margin; the escape hatch took nothing from desk capital or the insurance fund.
- The lock: a fill under it leaves what a fill in one step leaves; nothing the client does after the lock reaches the fill (a retired session key, free collateral moved away, a smart account that stops answering, the order sent again); a lock is used once and does not give the order back; forced actions end it and the hatch waits for it. The invariant tests lock, fill and release in random order with everything else, and hold that a fill inside a standing lock, in time, inside the bands and without a pause always settles.
- What the desk does without an order: a reduction by force and a reduction for the budget under their locks, with margin that lands between the lock and the fill and makes the same fill fail without the lock; what each lock asks, its size, its time and its end half a minute after its block; that a lock is for the reduction it was made for; and a request to close with a fill dated before, in and after the second in which it was taken back.
- The deployment script and the first-run script, run against the test chain.
