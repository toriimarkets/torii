# Risk rules and numbers

> Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives or money are involved. Not an offer of any financial product or service.

This document describes the rules that `packages/params`, the contracts and the risk kernel implement today, with the numbers they produce. It grows with the build: the drills add their section when they exist. [CONTRACTS.md](CONTRACTS.md) says how the contracts enforce these rules.

Every number here comes out of the code. `pnpm --filter @desk/params run report` prints the tables of sections 8 and 9. The figures of section 15 are what the scenario tests measure on a local chain.

## 1. The four guarantees

- **G1. One limit day costs a stock position no more than its margin.** A stock position is opened only with margin that reaches the far end of the day's band, and the desk reduces whatever no longer reaches the band it is about to meet, before the close and at night, so the gap into the next day is covered with it. The rule is checked when a fill opens a position and kept by reductions after that: between a new band and the reduction that follows it a position can be short of the band, and a stock that is locked cannot be reduced at all, which is what G2 is for. The index and the currency pair have no exchange limit behind them and are held by a maintenance level instead.
- **G2. Single-symbol budget.** From a day on which the side opened inside its budget: if one stock locks at its limit with no trades for two consecutive days and then moves another 1.5 normal limits on day 3 before it can be closed, the loss on that stock is at most the single-symbol budget. The contracts hold each side of each symbol to that budget at every fill that opens or adds, counted against the scenario from a base that follows the market. A side that the market or a fall of the capital leaves over its budget opens nothing, and the desk reduces it. Where that reduction could not be made before the stock locked, the side goes into the lock over its budget: nobody can be reduced in a lock, the desk's own book neither. What the lock then costs beyond the budget is bad debt like the rest, paid by the insurance fund first and by desk capital after it, and the Risk page shows the side as over for as long as it is.
- **G3. Disaster budget.** From a day on which each side opened inside its caps: if the two worst stocks both run the full four-times expanded limit on day 3, the total loss is at most the disaster budget. The contracts hold each side of a stock to a second cap, half the disaster budget, counted against that scenario at every fill that opens or adds: any two sides together are inside the whole. The risk kernel counts the whole book against the same budget as well, by its own figures at the mark of the moment, before it signs a fill that opens. The third budget, for every symbol going the same way at once, is the kernel's alone: no contract adds up the symbols. A side that could not be reduced before a lock goes into it over its cap, as in G2.
- **G4. Fail closed.** If a component fails, the system tightens by itself to close-only or frozen. Automation only tightens, with two exceptions: a symbol that the risk kernel holds closed for a difference in the records opens again when the records agree, and the capital behind the budgets, once it was lowered, comes back up with a later daily statement, as far as the vault holds desk capital and never above the figure the timelock last set. Every other loosening needs a person and the timelock's delay.

The system cannot promise zero loss in every case. A lock of several days cannot be removed by technology. It is capped by a budget set in advance.

## 2. Units and rounding

- A price is an integer in JPY x 1e4. A ratio is in basis points. No price, margin or limit is computed in floating point.
- Every rounding overstates risk. Margin and scenario moves round up. Caps and lot counts round down.
- A fraction that must stay exact, such as a cap, is kept as a pair of integers until the last step.

## 3. The daily price limit

The Tokyo Stock Exchange limits how far a stock may move in one day. The limit is an amount in yen that depends on the base price, which is usually the previous close. On an ex-dividend day the exchange lowers the base by the expected dividend, so a band is always computed from the exchange's base price, never from the last close.

| Base price (yen)     | Limit (yen) | Base price (yen)         | Limit (yen) | Base price (yen)           | Limit (yen) |
| -------------------- | ----------- | ------------------------ | ----------- | -------------------------- | ----------- |
| under 100            | 30          | 7,000 to under 10,000    | 1,500       | 700,000 to under 1 million | 150,000     |
| 100 to under 200     | 50          | 10,000 to under 15,000   | 3,000       | 1 to under 1.5 million     | 300,000     |
| 200 to under 500     | 80          | 15,000 to under 20,000   | 4,000       | 1.5 to under 2 million     | 400,000     |
| 500 to under 700     | 100         | 20,000 to under 30,000   | 5,000       | 2 to under 3 million       | 500,000     |
| 700 to under 1,000   | 150         | 30,000 to under 50,000   | 7,000       | 3 to under 5 million       | 700,000     |
| 1,000 to under 1,500 | 300         | 50,000 to under 70,000   | 10,000      | 5 to under 7 million       | 1 million   |
| 1,500 to under 2,000 | 400         | 70,000 to under 100,000  | 15,000      | 7 to under 10 million      | 1.5 million |
| 2,000 to under 3,000 | 500         | 100,000 to under 150,000 | 30,000      | 10 to under 15 million     | 3 million   |
| 3,000 to under 5,000 | 700         | 150,000 to under 200,000 | 40,000      | 15 to under 20 million     | 4 million   |
| 5,000 to under 7,000 | 1,000       | 200,000 to under 300,000 | 50,000      | 20 to under 30 million     | 5 million   |
|                      |             | 300,000 to under 500,000 | 70,000      | 30 to under 50 million     | 7 million   |
|                      |             | 500,000 to under 700,000 | 100,000     | 50 million or more         | 10 million  |

This is the exchange's whole table, in TypeScript and onchain, and both tick tables are whole as well. Only a base under 1 yen is rejected. The table once stopped at 150,000 yen here. A scenario needs the limits two rows above its base, so a stock whose close reached 100,000 yen could not have been rolled into the next day, and the roll of every other symbol in the same transaction would have failed with it. The highest base in the demo is 9,091 yen, and a limit lock upward leaves its stock three and a half limits higher.

In the last row the limit no longer grows with the price. From a little above 50 million yen a stock's scenario is the same distance up and down, and the long side, which is charged the upward move, is then no longer covered at the FX floor (section 8). No listed stock is within a factor of five thousand of such a price.

## 4. Tick sizes

A stock trades only at prices on a grid. The exchange has two grids: a narrower one for the constituents of its large-cap index (TOPIX 500) and a standard one for other issues. The ten stocks of the demo use the narrow one.

| Price (yen)   | Narrow tick | Price (yen)   | Standard tick |
| ------------- | ----------- | ------------- | ------------- |
| up to 1,000   | 0.1         | up to 3,000   | 1             |
| up to 3,000   | 0.5         | up to 5,000   | 5             |
| up to 10,000  | 1           | up to 30,000  | 10            |
| up to 30,000  | 5           | up to 50,000  | 50            |
| up to 100,000 | 10          | up to 300,000 | 100           |
| up to 300,000 | 50          |               |               |

Unlike a row of the limit table, a row here includes its upper bound: a price of exactly 3,000 yen still has the tick of the row "up to 3,000".

From 1 March 2027 the exchange assigns ticks by a stock's liquidity instead of index membership, with revised tables. The tables in `packages/params` carry the date they were read and the date they stop applying.

## 5. The band

The band of a stock for one day runs from its lower limit price to its upper limit price.

- **The upper limit price is base plus limit, rounded up to the next tick.** It does not round toward the base. Published limit prices show this. Two notices of expanded limits give 7,490 for a base of 4,685 plus 2,800, and 6,580 for a base of 3,775 plus 2,800, both where the tick is 10 yen.
- **The lower limit price is base minus limit.** With the tables above it always lands on the grid when the base is on the grid; a test checks every such base. If it ever did not, it would round down, away from the base.
- **No limit price is below 1 yen.**

Rounding away from the base makes the band at least as wide as the exchange's. That is the safe direction for margin, because a position must stay solvent across the whole band.

One band function in `packages/params` serves the simulator, the risk kernel and the tests. `LimitTable.sol` computes the same band onchain, and both are tested against one file of 522 cases.

The index and the currency pair have no exchange limit. Their band is a percentage around the base: 16% for Japan 225 and 8% for USD/JPY. Both are starting values.

## 6. When the exchange expands a limit

On the third business day, the exchange expands a limit to four times its normal size, on one side only, if for two consecutive business days the stock met either of two conditions:

1. it sat at the limit with zero volume and no allocation at the close; or
2. volume was zero until the afternoon close, a trade happened at the limit only in the closing auction, and orders remained at the limit.

The two conditions count together: one day of each also expands the limit. The expanded limit stays in force until the stock trades at a price other than the limit. The normal limit returns on the following business day.

`packages/params` models this as a small state machine. The limit-lock drill of v0.1.0 uses condition 1. Condition 2 comes into play together with pro-rata allocation at the limit, which is a later item.

## 7. The margin rule

On every fill that opens or increases a position:

```
required margin = max( notional x imBps ,  size x distance from entry to the far end of the band )
long:   bankruptcy price = entry - margin / size   must be at or below the band's low end
short:  bankruptcy price = entry + margin / size   must be at or above the band's high end
```

`imBps` for a stock is the daily limit over the base price in basis points, rounded up. For Japan 225 it is 1,200 and for USD/JPY 400. A client may post more margin than required. That lowers the leverage and, for a stock, the budget the position uses.

This rule is G1 in code. A position that satisfies it cannot run out of margin at any price the stock can trade at that day.

The second term applies to stocks. The index and the currency pair have no exchange limit to stand behind; they carry their margin rate and are reduced when equity falls below maintenance, which is half the initial margin: 600 basis points for Japan 225 and 200 for USD/JPY.

### The least margin a position carries

In every symbol a position carries at least 1,000 of margin, whatever its size. A side of a stock holds 700 positions at most, so that one count of it fits one transaction ([CONTRACTS.md](CONTRACTS.md)). A place on a side must therefore cost something, or one grant of the faucet fills a side with positions of a few dollars. With the least margin a grant of 5,000 opens five positions at most, and filling a side takes 140 grants. The desk's status says when one source has had the faucet pay more than 50 addresses in a day, and when a side holds four fifths of its places.

An order names its margin as a rate. A fill that opens a position, or adds to one that carries less, posts its share by that rate and what the position then still lacks of the 1,000, out of the account's free collateral. An order that reduces a position leaves 1,000 on it, or closes it.

The margin rule is not changed by this: a position carries the larger of the two. Most of the scenario tests of section 15 run on a desk without the least margin, with positions of one board lot at full leverage, so that the margin rule and the budgets are what bind in them. The least margin has a scenario test of its own, and the demo, the drills and the test of the five processes run on the deployment's figure.

### In collateral: the FX floor

A stock's loss is in yen. The margin is in dollars. The same yen loss costs more dollars when the yen is stronger, and the yen tends to strengthen on the days Japanese stocks fall. So the contracts convert the distance to the far end of the band at the lowest USD/JPY rate of the day's FX band, which is 8% under the day's base:

```
required margin in collateral = max( notional x imBps ,  size x distance x 1e6 / lowest FX rate of the day )
```

With that, the margin covers the loss at any price inside the price band and at any FX rate inside the FX band. Without it, a limit-down day on which the yen also gained a few percent would leave a full-leverage long short of margin by that many percent of its loss.

What it costs, for 100 shares at the seed price of 3,418 yen and USD/JPY at 159.73:

| Margin                                              | Collateral | Share of notional | Leverage |
| --------------------------------------------------- | ---------- | ----------------- | -------- |
| The daily limit at the day's FX rate, `imBps` alone | 438.24     | 20.48%            | 4.9      |
| The daily limit at the FX floor, as required        | 476.35     | 22.26%            | 4.5      |

When USD/JPY trades at the low end of its band the two are the same. At the high end the difference is 17%.

## 8. Scenarios, budget and caps

### The three scenarios

For a stock with base `p`, limit function `L` and the limit prices of a two-day lock `up1`, `up2`, `dn1`, `dn2`:

| Scenario       | What happens                                                   | Price on day 3, up | Price on day 3, down |
| -------------- | -------------------------------------------------------------- | ------------------ | -------------------- |
| Single symbol  | Two locked days with no trades, then another 1.5 normal limits | `up2 + 1.5 L(up2)` | `dn2 - 1.5 L(dn2)`   |
| Disaster       | Two locked days, then the full four-times limit                | `up2 + 4 L(up2)`   | `dn2 - 4 L(dn2)`     |
| Same direction | Two locked days and nothing more, for every symbol at once     | `up2`              | `dn2`                |

On the live path every one of these prices is on the tick grid and at least 1 yen. The index and the currency pair take a one-shot gap instead: 16% for Japan 225 and 8% for USD/JPY.

### What a position uses

**A stock** uses what its scenario would cost beyond its margin: the loss from where it was opened to the scenario price, and the cost of closing it there.

```
usage = max( 0, loss from the entry price to the scenario price on the losing side + cost of closing - margin )
```

The scenario prices are `base + D` and `base - D`. `D` is the larger of the two single-symbol moves in yen, which is the upward one for every price on both tick grids. The lower price is floored at zero. One move for both sides keeps the two caps close.

For the seed of 3,418 yen at USD/JPY 159.73, `D` is 2,450 yen and the scenario prices are 968 and 5,868:

| 100 shares at full leverage | Entry (yen) | To the scenario price (yen) | Scenario loss | Cost of closing | Margin | Usage    |
| --------------------------- | ----------- | --------------------------- | ------------- | --------------- | ------ | -------- |
| Long at the base            | 3,418       | 2,450                       | 1,533.84      | 3.03            | 476.55 | 1,060.32 |
| Short at the base           | 3,418       | 2,450                       | 1,533.84      | 18.37           | 476.55 | 1,075.66 |
| Short at the lower limit    | 2,718       | 3,150                       | 1,972.08      | 18.37           | 952.74 | 1,037.71 |
| Long at the upper limit     | 4,118       | 3,150                       | 1,972.08      | 3.03            | 952.87 | 1,022.24 |

A position opened at the far limit has a whole limit further to go. Its margin is about twice as large, because it must reach the other end of the band, and that is taken off. Counting a share of the notional would miss the longer way: such a position has the smallest notional and the longest way.

**Japan 225 and USD/JPY** have no exchange limit behind them. A position may lose down to its maintenance margin before the desk may reduce it, so only the maintenance margin can be counted on when the gap comes:

```
usage = notional x ( scenario move + cost of closing - maintenance rate )
```

whatever margin is posted. Adding margin frees no budget.

| Symbol         | Scenario move | Cost of closing | Initial margin | Maintenance | Usage                                  | Cap per side |
| -------------- | ------------- | --------------- | -------------- | ----------- | -------------------------------------- | ------------ |
| Japan 225      | 16%           | 0.1%            | 12%            | 6%          | 10.1% of the notional                  | 594,000      |
| USD/JPY, short | 8%            | 0.1%            | 4%             | 2%          | 6.1% of its dollars                    | 983,600      |
| USD/JPY, long  | 8.7%          | 0.1%            | 4%             | 2%          | 6.8% of what the yen it owes are worth | 882,300      |

A long in USD/JPY holds dollars and owes yen. Its loss is paid in dollars at the rate after the fall, so a fall of 8% costs 8.7% of what its yen were worth before it. And what they are worth grows as the rate falls: a long that has lost for some days owes yen that are worth more dollars than it was opened for, and the next fall is paid on that. So a long is counted on what the yen it owes are worth at the rate of the count, and its maintenance is measured on the same worth: it may be reduced when its equity is below 2% of what its yen are worth at the price. With both rules the count is exact. A long that may not be reduced costs no more than its count when the rate falls by 8%, whatever margin it carries and however far the rate has fallen already. A test holds that for margins from 4% to 60% and rates down to a third below the entry.

Positions with no margin behind them, such as the desk's own inventory and its takeover books, count in full.

### The cost of closing

A scenario price says where a position ends up. It does not say what closing it there costs. A market that reopens after two locked days is wide, and the desk buys or sells back a spread, some ticks and a commission beyond the scenario price.

So every scenario loss carries an allowance, in the contracts' count and in the risk kernel's:

| Symbol                | Allowance for the cost of closing                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| A stock               | 0.50% of what the shares are worth at the scenario price. This is the rate of the fee on a forced reduction |
| Japan 225 and USD/JPY | 0.10% of the notional                                                                                       |

The allowance is in all three budgets, for client positions and for what the desk holds itself, and in the leverage the kernel offers when a budget is nearly full.

**Over lunch and at night only the synthetic provider quotes a stock, and wider.** Its three levels lie one, one and a half and two and a half times its half spread beyond the price, and its half spread is 12 basis points in the sessions, 25 over lunch and 40 at night. So its whole depth costs 25.6 basis points beyond the price in the sessions, 51.25 over lunch and 80 at night, and up to a tick more at each level, which is put on the tick away from the price: about three basis points where the stocks start, and five for a level just above 1,000 or 10,000 yen. Over lunch and at night that is more than the allowance. No budget is passed by it. The allowance is for closing at a scenario price, and a stock gets there only through limit days that lock it. What the desk takes over at a locked limit it buys back once the stock trades again, and where the stock is still locked when a session ends, in the next session, a kernel that runs on and one that starts again alike: as G2 does, inside the allowance (section 15). Whatever the desk closes over lunch or at night it closes inside the day's band, like every forced close, and the margin rule holds every stock position's margin to the far end of that band (sections 7 and 12). What the desk took over at a limit it buys back inside the band of the day that follows, at the most one limit beyond the price it took over at, where the single-symbol scenario counts one and a half limits and the allowance.

The two counts differ in one place. In the single-symbol scenario the kernel takes a stock's allowance at the upper scenario price for long and short alike, which gives both sides one cap. The contracts take it where the position is closed: at the lower price for a long. Then a side's count depends on that side's own prices and on nothing else, and that is what lets a side keep its figures while only the other side's prices have become worse. For a long the kernel's figure is the larger by about 1.4%, so on the long side of a stock the kernel refuses first. On the short side the two agree. Both rates are starting values.

### Counted against the scenario it will meet

A position is opened on one day and meets the scenario of another. So the contracts do not keep the figure of the day of entry. Each side of a symbol is counted against the scenario from a base that the limits contract keeps, and that base follows the market: the day's roll sets it, each announcement of tomorrow's band moves it to tomorrow's base, and by day the kernel names the price of the moment when the price has moved an eighth of the daily limit, or past a step of the exchange's limit table.

- **A stock's side is counted again when its own scenario prices have become worse.** Until every position of the side carries the new count, the contracts take no fill that opens or increases a position on that side. The kernel sends the count right behind whatever started it, and before it starts one it promises nothing new in the stock, so that no fill it has signed arrives in the middle.
- **A fill is counted against the worse of two:** the prices its side was last counted against, and the scenario from the fill's own price. Where the second is worse by more than a quarter of the daily limit, the contracts refuse the fill until the side is counted from the price of the moment. So a side that fills late in a day that has moved cannot take the room its older positions will need.
- **And it stays counted so until its side is counted anew.** Margin added, a part closed or interest charged count a position again, and within the same count they count it against the worse of its side's prices and the prices it was last counted against. Otherwise one unit of margin would take the fill's own scenario out of the count, and free the room the rule had kept for the side's older positions for the next newcomer.
- **One account's share is held against the worst scenario of the day's band.** A stock position that opens or grows may use no more than one account's share, a fifth of the budget, at its side's prices and at the worst scenario that a base inside the day's band gives on its losing side. A position with margin to the scenario price uses nothing of the budget today. Without this it could be taken on a full side in any size its collateral carries, use more than one account's share after steps of the price, and have the rule for a side over its budget take that from every position on the side. Within a day the base steps inside the band. For a short the scenario from the band's upper end is the worst any count of that day can meet, a step of the exchange's limits included. For a long the lower end is not: the move both sides share steps up where the limits step, so from just above a step inside the band a long's scenario price is lower, 700 from 3,600 against 968 from the lower end of a band of 3,418 to 4,818. The contract holds a long against the band's lower end, and the kernel against the lowest scenario price that any base inside the band gives, one between two prices of the grid included, where its mark can lie: 698.0002 in that band. What a position uses on a later day is the rule for a side over its budget.
- **The index and the currency pair need no count.** Their use is a straight line in the size of the side, at the price the limits contract keeps, so it is worked out whenever it is asked for.
- **On a four-times day** nothing opens on the side that loses where the limit is four times as wide.

[CONTRACTS.md](CONTRACTS.md) has each rule as the contracts apply it.

**A side that stands over.** A count against a worse scenario can find a side over a budget that it was inside of the day before. So can a fall of the capital. No fill takes it further. The contracts then let each position of that side come down by the share by which the side is over, and no further: by margin added, which lowers a stock position's use one for one, or by a reduction that both keys sign, with a real hedge close and no fee, near the price the side was counted from. The desk closes its own takeover book before any client is reduced.

**Who is reduced, and when.** The risk kernel decides it. When it finds a side over, it has the contract write down the share and writes down itself what each position was counted for at that moment. What a position's owner gives up without the desk, by margin or by closing units, is taken off what the position owes, and the desk reduces for the rest: the position that owes most first, one after another, until the side is inside. A reduction is a whole number of the smallest lot that can be hedged at that moment and never more than the contract's share, so a position that owes less than a lot is left as it is. The engine has each reduction locked onchain before it closes its hedge for it, as it does a reduction by force. From the lock on the reduction goes ahead as it was locked: margin that lands after it, on the position or anywhere on its side, stays where it was put and does not stop it. The clients' time is before the desk begins.

A side that the first announcement before the close leaves over is given 75 seconds first. The open API tells each account what the desk will take and from when, and the margin that keeps a stock position whole, and the web app shows it on the position with the seconds that are left. At every other time the reductions follow at once: a count by day comes from a price that is moving against the side, and a fall of the capital has happened already. What a count after the close finds over is taken off at night.

Three things stop the kernel. In a stock that is locked nothing can be hedged and nobody is reduced. The kernel reduces only for a count that was made from a close it named itself: whoever held the risk signer's key could name a false close, have a side counted over, and have its clients reduced for that. Where the close onchain is another, the kernel reduces nobody, says so in the desk's status, and goes on when it has named a close again with its next announcement. And it reduces no further than a budget it stands behind asks. A statement is the attestor's word alone and lowers the capital behind every budget at once, by a step of 5% of the figure it finds at the most, and the risk signer's key alone lowers the capital, or one symbol's share of it, to any figure. So while the capital onchain is clearly under what an honest statement would bring it to by the kernel's own sources, its own figure of the capital and no more than the desk capital the vault holds or the timelock's figure, or a symbol's share is under its parameter, the kernel holds each side to the budgets of its own figures, that capital and the symbol's share by the deployment or the timelock, and the operator is told. It reduces each position of a side that stands over those by the share by which the side does, never by more than the contract's share, and stops once the side is inside them: so nobody is reduced for a lower figure alone, and after a loss that is real the desk reduces as far as that loss asks, whoever named a lower figure besides. That share is the most the side was found over by in its count, so a reduction does not lower it for the positions that are reduced last. Clearly is the 2% at which the kernel lowers the capital itself after a loss. The kernel's figure is worked out anew each time a reduction is weighed, and no figure onchain is its own for good: one that it lowered the capital to itself stands only as any other does, while the kernel's figure of that moment is not clearly above it. So after a loss that is made good, the same figure named again by a key reduces nobody. And where the kernel's own figure rises past the one it lowered the capital to, as when the insurance fund pays its part of the loss after the kernel lowered the capital, it reduces as far as its own figure asks until a statement brings the capital up: section 15 shows it in the same-direction scenario.

Within one count a position is reduced once. A side that is still over when every position has given its share, because the capital fell a second time, stays over until it is counted anew, and the status says so.

**What this leaves.** In a lock nobody can be reduced, the desk's own book neither. G2 is therefore a statement about a day that began inside its budget: from such a day the lock scenario costs no more than was counted on it. After a locked day the count is against a scenario that starts a limit further on, and a side that was full shows as over.

### In collateral

Budgets and usage are in collateral. A stock's scenario loss is in yen, and so is the worth of the index. Both are counted in dollars at one rate that the limits contract keeps: the currency pair's base of the day, or tomorrow's once that is announced and lower, or a lower rate that the kernel has named by day, which it does when the pair has fallen 1%.

A lower rate makes every loss in yen more dollars, for every stock position on both sides at once. So when that rate falls, every stock is counted again, and until a stock's sides are counted nothing opens in it. Between two counts the rate can have fallen by up to 1% without one.

The stock scenarios themselves hold the currency pair still. For a long there is room in the count all the same: a long is charged the up move `D` in place of its own smaller down move, and for every listed stock

```
down move / (1 - FX band) <= up move
```

so the loss of a long opened at the base stays inside its count in the down scenario, even if USD/JPY then falls by the whole FX band of 8% before anything is counted again. For the ten seeds the left side is at most 86.6% of the right. For every base on both tick grids it is at most 98.2%, so a day roll cannot break the line.

A long opened above the base has further to fall than the line assumes, from its entry and not from the base. Counting that, the ten seeds stay at 91.5% or less wherever in the band the long is opened. Of all bases on the grids, only those from 360 to under 420 yen pass 100%, by 0.4% at most.

Tests hold both lines for every listed stock. Listing a stock that breaks either, or widening the FX band, needs a decision.

The short side has no such room. A short loses when the stock rises, and within one scenario its count is at the rate of the count alone: section 15 says what a yen that is stronger by the whole FX band would do to G2.

### The budget

Demo capital `K` is 2,000,000 in test collateral. This is a parameter of the simulation, not a statement about real funds. The conservative tier is in use.

| Tier         | Single-symbol share `a` | Disaster and same-direction share `b` | Single-symbol budget | Disaster budget |
| ------------ | ----------------------- | ------------------------------------- | -------------------- | --------------- |
| Conservative | 3%                      | 30%                                   | 60,000               | 600,000         |
| Base         | 5%                      | 50%                                   | 100,000              | 1,000,000       |
| Aggressive   | 8%                      | 60%                                   | 160,000              | 1,200,000       |

**The second cap of a stock's side.** The disaster scenario takes the two worst stocks, so the contracts hold each side of a stock to half the disaster budget against it: 15% of capital on the conservative tier, 300,000 in the demo. A position uses of it what the disaster scenario would cost beyond its margin, from where it was opened and with the cost of closing there, and a fill that would take its side past the cap is refused. Any two sides together are then inside the disaster budget by the contracts' own count, which is counted again with the side, like the budget. The index and the currency pair have no second cap. Most sides meet their budget long before it. The cap binds where large positions carry the margin for the whole single-symbol scenario: they use nothing of the budget, and the disaster scenario goes further than their margin. The risk kernel's count of the whole book against the disaster budget stands beside it, and a fill must fit both. The same-direction budget is the kernel's alone.

### The insurance fund

Bad debt is paid by the insurance fund first and by desk capital after that, never by another client. In v0.1.0 the fund is its seed, one single-symbol budget of 60,000, and the fees on forced reductions. A rule that would also pay 10% of each day's net spread income into it, until it holds two single-symbol budgets, is deferred: it needs a function in the vault that moves desk capital, and this version adds no such function.

### Caps at full leverage

The cap per side of a stock is the single-symbol budget divided by the larger of its two single-symbol gaps, where a gap is the scenario move minus the margin of a full-leverage position opened at the base. Long and short get the same cap: the smaller of the two, which is the short side. The caps of Japan 225 and USD/JPY are in the table above.

Reference values, fixed before the implementation and reproduced by it exactly. Limit prices are not rounded to the tick here. Gaps are losses beyond full-leverage margin. Lots are board lots of 100 shares at 160 JPY per USD.

| Code | Seed (yen) | Limit (yen) | imBps | Gap up (bps) | Gap down (bps) | Cap (USD) | Lots |
| ---- | ---------- | ----------- | ----- | ------------ | -------------- | --------- | ---- |
| 7203 | 3,418      | 700         | 2,048 | 5,120        | 3,657          | 117,189   | 54   |
| 6758 | 4,353      | 700         | 1,609 | 5,743        | 3,331          | 104,472   | 38   |
| 8306 | 3,475      | 700         | 2,015 | 5,036        | 3,597          | 119,143   | 54   |
| 8316 | 3,275      | 700         | 2,138 | 5,344        | 3,817          | 112,286   | 54   |
| 8411 | 8,020      | 1,500       | 1,871 | 7,481        | 3,117          | 80,200    | 16   |
| 9984 | 3,547      | 700         | 1,974 | 4,934        | 3,524          | 121,611   | 54   |
| 6501 | 4,962      | 700         | 1,411 | 5,038        | 3,527          | 119,088   | 38   |
| 7011 | 2,920.5    | 500         | 1,713 | 5,992        | 3,766          | 100,131   | 54   |
| 7974 | 8,773      | 1,500       | 1,710 | 8,549        | 3,420          | 70,184    | 12   |
| 285A | 9,091      | 1,500       | 1,650 | 8,250        | 3,300          | 72,728    | 12   |

With every cap full:

| Check                                      | USD       | Budget  |
| ------------------------------------------ | --------- | ------- |
| Sum of the ten caps                        | 1,017,032 |         |
| One symbol, single-symbol scenario         | 60,000    | 60,000  |
| All ten lock up for two days               | 231,000   | 600,000 |
| All ten lock down for two days             | 153,314   | 600,000 |
| The worst two symbols in the disaster case | 255,000   | 600,000 |

### Caps on the live path

What fits one side of a symbol today, if every position is opened at the base price with the least margin the margin rule allows. The prices are the seeds, with USD/JPY at 159.73. A stock is counted in board lots of 100 shares, Japan 225 in units, USD/JPY in steps of 100 dollars, on the short side. The first figure of each pair stops at the scenario price. The second has the cost of closing in it, as the contracts and the risk kernel count it, and gives the cap a client meets.

| Symbol    | One lot at the scenario price | One lot with closing | Cap without the cost of closing | Cap             | Notional of that cap (USD) |
| --------- | ----------------------------- | -------------------- | ------------------------------- | --------------- | -------------------------- |
| USD/JPY   | 6.00                          | 6.10                 | 1,000,000 dollars               | 983,600 dollars | 983,600                    |
| Japan 225 | 40.69                         | 41.10                | 1,474 units                     | 1,459 units     | 593,721                    |
| 7203      | 1,057.49                      | 1,075.85             | 56 lots                         | 55 lots         | 117,692                    |
| 6758      | 1,527.03                      | 1,550.67             | 39 lots                         | 38 lots         | 103,559                    |
| 8306      | 1,057.49                      | 1,076.03             | 56 lots                         | 55 lots         | 119,655                    |
| 8316      | 1,057.49                      | 1,075.41             | 56 lots                         | 55 lots         | 112,768                    |
| 8411      | 3,674.67                      | 3,723.26             | 16 lots                         | 16 lots         | 80,336                     |
| 9984      | 1,057.49                      | 1,076.26             | 56 lots                         | 55 lots         | 122,134                    |
| 6501      | 1,527.03                      | 1,552.58             | 39 lots                         | 38 lots         | 118,047                    |
| 7011      | 1,068.69                      | 1,084.87             | 56 lots                         | 55 lots         | 100,562                    |
| 7974      | 4,613.65                      | 4,669.29             | 13 lots                         | 12 lots         | 65,909                     |
| 285A      | 4,616.26                      | 4,672.91             | 12 lots                         | 12 lots         | 68,298                     |

The allowance raises what a lot counts by between 1.0% and 1.7%. In board lots that is one lot less for most stocks, the same number for 8411 and 285A, where sixteen and twelve lots still fit, and twelve in place of thirteen for 7974. A long in USD/JPY counts 6.80 a step at the rate of its entry, and 882,300 dollars fit. `pnpm --filter @desk/params run report` prints this table, and a test pins it.

The caps are higher than the reference values above because a full-leverage position posts the margin of section 7, at the FX floor, which is more than the limit alone.

## 9. What tick rounding changes

The live path rounds limit prices to the tick. For the ten seed prices that changes little:

| Code | Day-1 upper limit, unrounded | Rounded | Day-2 upper limit, unrounded | Rounded | Cap and lots |
| ---- | ---------------------------- | ------- | ---------------------------- | ------- | ------------ |
| 7011 | 3,420.5                      | 3,421   | 4,120.5                      | 4,121   | Unchanged    |
| 7974 | 10,273                       | 10,275  | 13,273                       | 13,275  | Unchanged    |
| 285A | 10,591                       | 10,595  | 13,591                       | 13,595  | Unchanged    |

The other seven seeds have the same limit prices either way. No cap and no lot count changes for any of the ten. The cap stays the same because a short's margin grows by exactly as much as the scenario moves: both follow the upper limit.

One total changes. In the disaster case, the four-times limit price of two symbols lands between two 5 yen ticks above 10,000 yen and rounds up. The worst two symbols then cost 255,072 instead of 255,000.

Over every base on the narrow grid for which the scenarios are defined (31,390 bases), rounding lowers the cap for 8,600 of them, by at most 0.123%, and never raises it.

## 10. Regression shapes

Eight price shapes taken from historical two-day limit locks of large-cap stocks. They are shapes for simulated symbols, not statements about any company. Each row is a stock that locked for two days and opened on day 3. The loss is what a full-leverage position, closed at that open, loses beyond its margin.

| Shape | Side | Base (yen) | Day-1 limit | Day-2 limit | Day-3 open | Loss beyond margin | Share of the single-symbol scenario |
| ----- | ---- | ---------- | ----------- | ----------- | ---------- | ------------------ | ----------------------------------- |
| A     | Up   | 7,751      | 9,251       | 10,755      | 10,845     | 20.57%             | 26.57%                              |
| B     | Up   | 5,784      | 6,784       | 7,704       | 8,002      | 21.06%             | 37.48%                              |
| C     | Up   | 508        | 608         | 708         | 693        | 16.73%             | 26.15%                              |
| D     | Up   | 3,623      | 4,323       | 5,023       | 6,160      | 50.70%             | 83.50%                              |
| E     | Up   | 2,648.5    | 3,149       | 3,849       | 4,100      | 35.91%             | 54.34%                              |
| F     | Up   | 4,461      | 5,161       | 6,161       | 7,023      | 41.74%             | 74.48%                              |
| G     | Down | 7,147      | 5,647       | 4,647       | 4,927      | 10.07%             | 35.12%                              |
| H     | Down | 7,769      | 6,269       | 5,269       | 5,269      | 12.87%             | 40.00%                              |

All eight stay inside the single-symbol scenario. The band function reproduces every limit price in the table, including the two that sit between ticks (10,755 in A and 3,149 in E). In shape B the day-2 base is 6,704, not 6,784: the second day was an ex-dividend day and the exchange lowered the base by 80.

A scenario test plays each shape on a simulated stock that starts at the shape's base price, with a position at full leverage on the losing side. Section 15 has what it measures.

## 11. The simulated day

One simulated Tokyo trading day takes 1,800 seconds of real time by default. Every simulated day is a trading day.

| Phase                  | Simulated time (JST) | Real time | Stocks                           | Japan 225 and USD/JPY      |
| ---------------------- | -------------------- | --------- | -------------------------------- | -------------------------- |
| Morning session        | 09:00 to 11:30       | 8 min     | Open                             | Open                       |
| Lunch break            | 11:30 to 12:30       | 2 min     | Open, smaller size, wider spread | Open                       |
| Afternoon session      | 12:30 to 15:30       | 8 min     | Open                             | Open                       |
| After close            | 15:30 to 17:00       | 1 min     | Paused                           | Open                       |
| Night                  | 17:00 to 23:59       | 8 min     | Close-only                       | Open                       |
| Late night to pre-open | 23:59 to 09:00       | 3 min     | Close-only                       | Open, with a pause of 30 s |

The last five minutes of the afternoon session are the pre-close window. It opens with the first announcement of tomorrow's band. From then on every position is checked against that band, and every side is counted against tomorrow's scenario. With another day length, every phase and both timed events scale in proportion.

The clock is a pure function of the current time, so every service, the web app and the tests agree on the phase, and a restart changes nothing. Random numbers in the simulator are addressed by seed, stream, day and index, so a restart in the middle of a day replays the same market.

## 12. Through the day: how the margin rule is kept

The contracts check the margin rule when a fill opens or increases a position. After that a band can move away from a position: when the day rolls, and when tomorrow's band is announced. Then the risk kernel has the position reduced. A reduction needs the kernel's signature and the desk's, and it must carry its hedge close: the contract takes none without the reference of one, and that the reference names a real close of that size is the kernel's check before it signs. The contract allows it only for a stock position whose margin no longer reaches the far end of today's band or of the band announced for tomorrow, and for a position in the index or the currency pair whose equity is below maintenance. The engine has the reduction locked onchain while that is so, closes its hedge, and settles under the lock. The lock holds what its fill can pay of the hour's ceiling on profit, so that another account's profit in between does not make the fill fail after its hedge, and the fill is held to the lock's price or worse for the client and to its rate. It locks none whose hedge the providers could not take at that moment, and a lock that still stands serves again, unless the market has moved past its price in the client's favour. A lock rests on no trade, so the kernel signs one only at a price that is its own mark, for a size that its own rule calls for, and not at all while it has no mark. The contract ends a lock half a minute after the block that made it, at the latest.

| When, in a day of 1,800 seconds | What the risk kernel does                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| All day                         | Reduces a stock position whose margin does not reach the far end of today's band. Reduces a position in the index or the currency pair below maintenance.    |
| A stock at 70% of its limit     | Announces tomorrow's band for that stock from its price now, and reduces the losing side against it at once.                                                 |
| Past 70%                        | Announces again each time the price has gone another 5% of the limit, and when it reaches the limit. The band for tomorrow follows the price.                |
| A stock at 80% of its limit     | Signs no fill that opens a position in it.                                                                                                                   |
| 300 seconds before the close    | Announces tomorrow's band for every symbol from a provisional close: the mark of that moment. Every announcement carries what goes ex-dividend the next day. |
| From that announcement          | Counts every side against tomorrow's scenario. The clients of a side that then stands over its budget have 75 seconds, and then the desk reduces it.         |
| 90 seconds before the close     | Announces again, from the price of that moment, so that a client sees in time what the margin will lack.                                                     |
| 15 seconds before the close     | Announces again, and reduces what would not reach tomorrow's band.                                                                                           |
| After the close                 | Announces once more, from the exchange's official close.                                                                                                     |
| At night                        | Reduces what the official close left short, with the provider that quotes at night.                                                                          |
| When the next day starts        | Sets every band: a stock's from the official close, the others from the mark. Reduces what still does not reach.                                             |

The announcement after the close is there because the last seconds of a session can move a price. A provisional close taken 15 seconds early would leave a position at full leverage short of the next band by that move.

An announcement is made once a block has taken it for every symbol, and the kernel writes it down as made only then. One that the node failed, or that reverted, or that a symbol without a price was left out of, is made again: by the kernel that starts again if the failure ended its process, and otherwise half a minute later, for the symbols it has not gone out for. A kernel that was away for one announcement makes the latest whose time has come, and that one stands for those before it. The freeze of a stock that is locked at its limit and the wider limit of an expansion day are written down the same way, after the block.

**A reduction is the fewest shares that bring the rest back inside the rule.** The margin stays with what is left of the position: only the loss on the shares sold and the fee leave it. So each share taken off lowers what the rest needs by more than it costs. A reduction is sized in the smallest lot that can be hedged at that moment: single shares while the synthetic provider quotes, board lots when the exchange's book is all there is. The fee is 0.5% of the reduced notional and goes to the insurance fund. It is a starting value.

What this costs a client: a position at full leverage shrinks on a day that closes against it. A client who adds margin before the close keeps the position whole.

**The top-up.** Once tomorrow's band is announced, the open API says of each stock position what its margin lacks to reach that band, and what to add: what is lacking, and 2% of the position at the limit on top, in whole tens of collateral. The 2% is room for the announcement that follows: the band is announced again 15 seconds before the close, from the price then. The web app shows this where the position is shown and adds the margin with one click, signed by the session key, from the account's free collateral. Between the announcement 90 seconds before the close and the reduction 15 seconds before it, a client has 75 seconds. Those are the time to add margin. The desk locks a reduction onchain before it closes its hedge for it, and from the lock on the reduction goes ahead as it was locked: margin that lands after it stays on the position and does not stop it. Without that a client's margin, landing between the desk's hedge and its fill, made the fill fail, and the desk put its hedge back at its own cost. The band is announced once more after the close, from the official close, and what that leaves short is taken off at night: the offer stands for the minute in between as well. A stock that reaches 70% of its limit is different: there the reduction follows the announcement at once, and a client who wants the position whole has to have added margin before. Both numbers are starting values.

In the scenario test of this, two longs of 100 shares at full leverage stand in a stock that falls 4% through the day. One client adds what the API says, the other does nothing: at the close the desk takes nothing off the first and part of the second. In the scenario test of a day that trades down to the limit, a long of 300 shares bought at the base with the least margin holds 96 shares when the stock reaches its limit. A long with twice the margin is not touched.

**A stock locked at its limit.** A stock that sits at its limit price with nobody on the other side, in two looks five seconds apart, is frozen onchain with the side it is locked on. Nothing trades in a frozen stock. A position on the losing side that has nothing left at the limit price is taken over: the client loses the margin and no more, and what the margin does not cover at the limit price is bad debt at once. The kernel takes a position over only while it sees the lock itself. A stock stays frozen until a person reopens it, long after it has left its limit, and a position must not be closed at a limit price the market has left. So once two looks of the session find a stock that is frozen with a lock trading away from that lock's limit, the status and the alert say that its lock has ended and the freeze still stands, and the operator lifts it that day: while it stands, a statement that says the stock closed locked there sends a position's exit through the escape hatch to the far end of the band, and that is the attestor's word alone.

Once the stock trades again the desk closes what it took over, at a real price, and an under-margined position is reduced, frozen onchain or not. After two days that ended at the same limit with no trade away from it, the kernel sets the four-times limit of section 6 for the third.

## 13. Stress levels and the spread

The risk kernel keeps a stress level for every symbol, from its own view of the market.

| Level | What it is | When                                                                                                                                             | What follows                                                                             |
| ----- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| 0     | As usual   |                                                                                                                                                  |                                                                                          |
| 1     | Alert      | The price has moved twice as much as usual over the last minute, or it has rested for three seconds on one kind of source where two are expected | The engine widens its spreads and fills nothing without a hedge. Nothing changes onchain |
| 2     | Stressed   | A stock has used 80% of its daily limit                                                                                                          | The kernel signs no fill that opens a position in it, long or short. Closing stays open  |
| 3     | Locked     | A stock sits at its limit with nobody on the other side                                                                                          | Frozen onchain. Positions with nothing left at the limit are taken over                  |

An alert lasts at least a minute after its cause was last seen, and ends by itself. A kernel that has just started again holds every symbol on alert for a minute: it has not seen how the market moved while nobody watched. Level 2 is one rule for both sides of a stock: an order that would open a position is refused with `NEAR_LIMIT`. It ends by itself when the price is back inside 80% of the limit. It is a rule of the kernel and changes nothing onchain. Level 3 is the lock of section 12. "Usual" is what the simulated market moves in quiet times: a stock 1.7% in a session, the index 1.2% and the currency pair 0.6% in a day.

A client's price starts from what the hedge costs, never from a quote the desk cannot trade on:

```
half spread = max( floor, hedge cost + target profit ) x volatility x session x event + inventory skew
```

The half spread is measured from the reference price. The hedge cost is how far the hedgeable price is from it, commission included, and the target profit is the desk's markup. Each factor is at least one, so a price is never better than the hedge cost plus the markup. With every factor at one it is exactly that.

| Factor             | What moves it                                                                                              | Bound                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Volatility         | How much the price has moved over the last minute, beyond one and a half times the usual                   | At most 3                                                                      |
| Session            | A stock over lunch: 1.25. A stock at night: 1.5. The index and the currency pair late at night: 1.25       | Fixed in config                                                                |
| Event              | Stress level 1 or more: 1.5                                                                                | Fixed in config                                                                |
| All three together |                                                                                                            | At most 4                                                                      |
| Inventory skew     | A fill on the desk's own book that adds to what the desk holds, by the share of its cap it would then hold | At most 5 basis points for a stock, 1 for the index, 0.3 for the currency pair |

Whatever the factors say, a price is never further from the hedge cost than 60 basis points for a stock, 20 for the index and 10 for the currency pair. The risk kernel has its own, wider bound and signs nothing beyond it. Automation moves a spread inside these bounds and nowhere else, and the engine logs each change of a factor by a quarter or more.

In the fast-market drill every price moves four times as much as usual for two minutes. After a minute the symbols are on alert, spreads are between two and four times as wide, and a small order that the desk's own book took before now takes a provider on the way. Two minutes after the market has calmed down, all of it is back.

**Liquidity providers.** A hedge needs a provider, and the desk does not lean on one more than it has decided to:

- A provider lets the desk use so much margin. The desk allows itself 60% of that. A provider at that share takes no hedge that adds to its margin: the hedge goes to another provider, or the order is refused because the desk could not cover it. A hedge that takes margin off it still goes there, and so does a forced reduction.
- A short needs somebody who lends the stock. The provider that fills at the exchange opens no short once a stock is down 10% from its base price, until the next day's close. The synthetic provider still does, while it has stock to lend. When neither does, a short is refused unless it only takes off what the desk itself is short.
- No provider is given a hedge that would leave it with more than half of the hedges of an asset class. The measure is its part of the gross open hedge notional of the currency pair, of the index, or of all stocks together, in collateral at the mark. A long hedge and a short hedge do not cancel: each is exposure to the provider that holds it. For the currency pair and for the index the limit is in force in a class of any size. A provider takes of a hedge only what leaves it, once its own leg is done, with no more than 50% of the class with that leg in it, or than 100,000 if that is more. Its leg is judged as if it were the only one that lands, because the legs of one hedge at several providers land or fail each by itself: judged with the whole hedge in the class, a provider just under half could be given half of a large hedge and hold nearly all of the class if the other legs failed. A leg counts against its provider's room from when it is sent until the books have it, as if it lands and the other providers' legs do not, however long that takes: the engine's journal says which legs are on their way, sent and not answered, or executed and in no posting yet, the fill's or the error book's when the fill does not settle. So a leg whose fill is held up on its way to the chain stays at its provider all the while, and an engine that starts again finds it in its journal. And each leg is held to the room once more as it is sent, cut to what fits: a hedge is planned before its order is locked, and another hedge may have gone to the same provider meanwhile. So two hedges at once in one class, the one retry after a refusal, or a hedge while an earlier fill is held up do not each take the same room, which left a provider with two thirds of a class by the arithmetic, in an empty class with 200,000 of 240,000, and with the same 200,000 for a few seconds when a fill was held up for longer than the minute that an executed leg counted at the most. The 100,000 is a floor because a class that holds little cannot be split by a share of its own size, and an empty one not at all: it is half of the 200,000 from which the limit was in force before, and as much as the desk carries of the index or the currency pair on its own book with no provider behind it. A provider with no room takes no hedge that adds to what it holds; the rest goes to another provider, or the order is refused because the desk could not cover it. A firm quote is for a whole size, so a provider that may take only a part of a hedge takes none of it at a firm quote, and an order is done at a firm quote only where one fits whole in its provider's room: otherwise it is hedged first, each provider taking what it has room for. A hedge that takes exposure off the provider still goes there, and so does a forced reduction. Nothing is moved between providers to bring a share down, so a share can stand above half: after a forced action, or when the hedges at other providers are closed.
- For stocks that limit is not enforced. Two providers hedge stocks, and they are of different kinds: one fills board lots at the exchange's book, the other makes its own, wider price, in three levels that widen as the index's and the currency pair's do. So over lunch and at night, when the exchange is closed, a larger order hedges deeper, and its price is wider. Sending half of the hedges to the second would give clients worse prices and move exposure to the weaker of the two. What binds for stocks is the 60% of a margin account and the stock a provider has to lend. The limit applies to any asset class that three providers or more can hedge, so a third stock provider brings it into force. The desk's status shows each provider's share of each class next to this note.

The floor of 100,000 and the three providers are starting values.

## 14. Fail closed

The risk kernel listens for what it depends on. What it then does comes in three steps, and the first does not wait.

| What is gone                                    | Nothing new is opened                                              | The status and the alert say so | The kernel closes onchain                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| A price for a symbol, in the kernel's own view  | At once: the kernel signs nothing that opens in it                 | After 10 s                      | After 60 s: that symbol is close-only                                                                                       |
| Every liquidity provider that could hedge it    | At once: without a hedge there is no price to fill at              | After 10 s                      | After 60 s: that symbol is close-only                                                                                       |
| The rate of the currency pair                   | At once, in every symbol: everything converts at that rate         | After 10 s                      | After 60 s: every symbol is close-only                                                                                      |
| The engine, which says it is there every second | At once: nothing is filled without it                              | After 15 s                      | After 120 s: every symbol is close-only                                                                                     |
| The risk kernel                                 | At once: no fill settles, the contract asks for its signature      | At once                         |                                                                                                                             |
| The relayer                                     | At once: the engine refuses every order, nothing reaches the chain | At once                         |                                                                                                                             |
| The daily statement of the book                 | From the next simulated day: the contract and the kernel refuse    | When that day begins            | Two simulated days after the last statement, which is one day after the first that is missed, clients can exit by the hatch |
| A difference found by reconciliation            | At once in that symbol: the kernel signs nothing that opens in it  | When it is found twice          | Not onchain: section 17                                                                                                     |
| The chain's events, at the kernel's node        | After three looks that read none, 100 s: the kernel opens nothing  | With the third look             | Not onchain: it opens again with the first look that reads them                                                             |
| The chain's events, answered without them       | From the look that finds a change of a position that none told of  | With that look                  | Not onchain: it opens again ten minutes after the last such change                                                          |

**Why the chain is told later.** What the kernel closes onchain stays closed until a person reopens it, with the admin key and the timelock's delay. A service that starts again is back within seconds. So the kernel waits a minute for a price or a provider, and two minutes for the engine, before it makes the closing one that only a person can undo. The operator hears of it after ten or fifteen seconds, in the status and by the alert, with the time that is left.

**The wait opens nothing.** What is refused is refused from the first moment:

- Without a price for a symbol, or without the rate of the currency pair, the kernel signs no fill that opens a position. That is the kernel's own check, made on every fill, and it does not look at the clock.
- Without a liquidity provider nothing is filled in the symbol at all, to open or to close. Every price the desk gives is the price of a hedge it can do, plus its markup. That holds for the desk's own book too. In calm times it takes an order under one board lot of a stock, or a small one in the index or the currency pair, up to its cap. But it fills at the hedgeable price after a short delay, and without a provider there is no such price. So an order that the desk's own book would take is refused like every other, and the cap of that book is not something the wait puts at risk.
- Without the engine nothing is filled.

What the wait does leave: for up to one minute, or two, the contracts would still accept a fill in a symbol that the services no longer fill. A fill needs the desk signer's and the risk signer's signatures. So this matters only if both were taken over, and then the band, the margin rule and the budgets bound it, as they do at any other time.

The scenario tests of section 15 hold each of these: what is said after ten and fifteen seconds, when the chain is told, and that in between an order to open, an order under a board lot and an order to close are all refused.

Silence that the session calls for is not a failure: stocks show nothing in the minute after the close, and the index and the currency pair pause once a night.

The kernel never opens anything again. Reopening takes a person, the admin key and the timelock's delay. While the cause lasts, a symbol that a person reopens is closed again.

**An order that is hedged first is locked first.** Where the desk trades for an order before it fills it, a fill that fails leaves a hedge that the desk closes at its own cost. A client could bring that about at will, round after round: by moving the free collateral into another position after the hedge, or by retiring the key that signed the order. So such an order is locked onchain before its hedge. The lock takes the most margin a fill of the order can need out of the client's free collateral, holds the room on the side and spends its size of the order. The fill that follows carries no signature of the client's and takes its margin from the lock. If the lock is refused, nothing was hedged. If the hedge does not trade, the desk gives the lock back at once, with its signature, and the margin is free again a block later. A lock's time is over after twenty seconds, and anyone can release it then; the contract does not end it by itself. So the engine keeps a lock among those it has not ended until the chain shows it gone: one whose release did not go through, because the relayer did not answer or gas cost more than the desk pays, it releases with `releaseLock` once the twenty seconds are over, and tries again every ten seconds until the chain has ended it. An engine that starts again does the same with every lock it finds not ended.

A lock costs the desk a transaction whether a fill follows or not, and holds room on a side while it stands. An account whose locked orders that open could not be filled inside their own worst price three times in a day opens nothing more that day: the kernel says so before a lock is made for a fourth. A provider that did not fill is not held against the account, and an order that reduces is never refused for the three. A locked order that only reduces and that its own worst price left unfilled is counted too, in a count of its own that closes nothing to opening: its position takes no new lock for ten seconds after it, so that such locks cannot follow each other block after block at the desk's cost. And an order whose last second has begun is not locked at all: the chain takes an order until the end of its last second, and a lock sent in that second can reach a block of the next one, where it is refused for its time after the desk has paid for it. The engine refuses such an order with `ORDER_USED` before anything is asked of the kernel or the chain, and the kernel signs no lock of an order that runs out in the second in which it is signed. So an order has between one and two seconds left when a piece of it is locked. The counts and the pauses are the kernel's, and it writes them down.

The engine fails closed too. A hedge whose fill does not settle, for whatever reason, goes to the error book and is closed at once. If a settlement reverts after the client was told of the fill, the client's side is taken out of the books and the hedge is closed. A client who leaves through the escape hatch closes a position without the engine: the engine books the exit from the chain's event, the clients' book goes down, and the hedge that covered the position goes to the error book and is closed like any other. The kernel's watch sees such an exit within half a minute and has the engine read the chain. An engine that starts reads the chain for exits before it holds its books against it, and looks every ten minutes by itself, so a kernel that is away does not leave a hedge standing that covers nobody.

**A position that an order cannot close.** In a frozen symbol nothing trades, to close either, and a symbol stays frozen until a person reopens it. The owner of a position there asks the desk to close it, with a signed request that the relayer sends. The kernel finds the request at its next look at the chain's events, half a minute at most, and has the engine close the position: the hedge first, at a real price, the client at that price, without the fee of a forced reduction. A request costs its client gas of its own and nothing that the desk counts, so the kernel answers two at a time, begins four in any minute at the most, and in any ten minutes as many as a quarter of the node budget has room for, or as many as the requests that stand need for each to be begun within 85% of the two simulated days after which its owner leaves without the desk, up to four fifths of it, however young the requests are. The turns are one line across the accounts, each standing in it by its oldest request and again from when a close of its own was begun, kept while a request of its stands, and one it tried a moment ago behind those it has not: a request waits for at most one close of each account that stood in the line before it, however many requests that account holds, and a burst of requests does not take the relayer's line, in which the answers wait behind the fills of locked orders, nor what the desk may ask its node. The kernel signs such a close for a position whose owner asked, as the chain says when it signs, and for no more than the position. A request can be taken back, and the desk closes its hedge before its fill reaches the chain. So the engine locks the close onchain first, while the request stands, as it locks a reduction: under the lock the fill settles whether or not the request still stands, and the lock holds what the fill can pay of the hour's ceiling on profit. It dates the fill with its reading of the chain in which the request stood as well, and the contract and the kernel both take a fill that is dated no later than the second in which the request was taken back: what the desk has traded for is not undone. Nothing is added to a position while its request stands: the kernel signs no opening for it, and the contract refuses one. A position grown behind a request would leave through the hatch at a mark the market may have left. A reading from a node that is behind would show a request that was taken back seconds ago, and the desk would close the position after the owner took the request back. So before it closes its hedge for a request the engine reads the chain's events up to now, and it closes nothing on a reading of a block before the newest event of the position that it has heard, nor on one before the newest block an engine before it had heard. Without the events it closes nothing for a request: the kernel orders it again at its next look. Where nobody takes the other side, as in a stock locked against the position, nothing can be closed, and the request stands. Two simulated days after it the owner leaves without the desk, at the mark of the next daily statement, and in a stock frozen locked against the position that the attestor's last statement says closed locked at that limit, at the far end of the band the stock can have that day, which the exchange's table gives from the attestor's mark. One key's freeze sets no price. A pause stops the desk's answer and does not stop the two days.

**As many positions as the desk can close in time.** The desk holds at most 120 positions at once, one for each account and symbol, its own labelled bots' among them (`STARTING_VALUES.positionsAtOnce`). The number comes from the pace: at four fifths of the node budget, reckoned at twenty requests an answer, the risk kernel begins 24 answers to requests to close in any ten minutes; the two simulated days after which a request opens the hatch, an hour at the default day of 30 minutes, hold 144 of them, and one window less is 120. With the host's figures the pace and the 120 hold as they were: an answer is reckoned at twenty requests there, and the shares hold the same ten and twenty-four answers. A request to close needs a position, and only a fill that the kernel signs opens one, so no more than 120 requests can stand, sent through the desk or to the settlement contract, however the accounts share them, and each is begun before its hatch can open: behind 119 others, the last was answered 51 minutes after it was asked, nine before the earliest hatch, and the same where sixty accounts held two positions each and asked to close the small one first. The kernel counts the positions the chain holds or may, and every opening that is reserved, being signed, locked, or signed and not on the chain yet. While 120 stand, an order that would open a position in a symbol where its account holds none is refused, `POSITIONS_FULL`, at no cost through the open API, and by the kernel whatever sent it; one that adds to, reduces or closes a position is not. The operator is told from 96, and a drill that opens positions does not start without room for them: none is kept for the bots. Before, more than about 165 accounts that each stood one request ahead of a target pushed it past its hatch, and a long and a short held in two accounts took 1,909 from the desk on a pair of 100,000 (the review's tenth pass). The 120 have shares: one account holds four at once (`STARTING_VALUES.positionsOfAnAccount`), and the orders of one network address, an IPv6 /64 counted as one, open twelve that stand at once, whatever accounts they are of (`positionsOfAnAddress`), counted as the 120 are, on the chain, on their way and reserved. A position in a fifth symbol of an account, or a thirteenth of an address, is refused at no cost, `POSITIONS_FULL` with words that name the share; adding to, reducing and closing a position are not. The desk's own labelled bots are held to the 120 and to no share. Filling the 120 then takes thirty accounts, from ten network addresses at the least, each position with the least margin of 1,000: 120,000 of the test collateral, 24 of the faucet's grants, of which one network address has one an hour. Ten accounts of twelve symbols each filled it before, and kept every newcomer from opening (the review's eleventh pass).

**An engine that answers and does not act.** The kernel decides which positions the desk must reduce or take over, and the engine carries that out. An engine that has stopped is in the table above. One that still answers but leaves a decision undone is found by the decision itself: the kernel reads the whole book every five seconds and finds the same action due again. An action that has been due at every look for a minute is in the desk's status as an alarm, and the operator is alerted. This closes nothing by itself. A reduction that cannot be done because no provider shows a price is the second line of the table.

## 15. The guarantees as tests

The scenario tests run every service against the simulator and a local chain, in simulated time. Each plays a market and reads what the contracts did. The amounts are in test collateral.

| Guarantee      | What is played                                                                                                               | What the contracts did                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| G1             | A stock falls to its lower limit through the morning and stays there                                                         | No bad debt, nobody taken over                                                            |
| G1             | A stock slides 3% into the close and 4% more in its last ten seconds, then opens one full limit lower. Another mirrors it up | No bad debt, nobody taken over                                                            |
| G1             | The exchange halts a stock, and it resumes 85% of the way to its lower limit                                                 | No bad debt, nobody taken over                                                            |
| G2             | The short side of one cap is full. Two locked days, then one and a half limits                                               | Bad debt 58,270 against a budget of 60,000                                                |
| G2             | Each of the eight shapes of section 10, on a simulated stock                                                                 | The loss of each matches the table to 0.1 percentage point and is inside what was counted |
| G3             | The short sides of the two worst caps are full. Two locked days, then the four-times limit                                   | Bad debt 252,799 against a budget of 600,000                                              |
| Same direction | Every cap is full on the short side. Ten stocks lock for two days, the index gaps 15%, the currency pair 7.5%                | Bad debt 244,857 against a budget of 600,000                                              |
| G4             | Each of the parts in section 14 is taken away in turn                                                                        | The state of section 14 is reached, and no fill that adds risk settles                    |

In the three scenarios of G1 the insurance fund only takes in the fees of the forced reductions. Without the announcement after the close, the second one ends with four bad debts.

Before each budget scenario the kernel is asked what the scenario would cost. Its answer has two parts: the loss at the scenario prices, and the allowance for the cost of closing of section 8. Their sum is what the kernel holds against the budget, and it is that sum which fills a cap, by the contracts' count as by the kernel's: in G2 the two agree to a dollar.

| Scenario       | Counted at the scenario prices | Allowance for closing | Held against the budget | Budget  | Bad debt |
| -------------- | ------------------------------ | --------------------- | ----------------------- | ------- | -------- |
| G2             | 58,186                         | 1,029                 | 59,215                  | 60,000  | 58,270   |
| G3             | 252,799                        | 2,488                 | 255,287                 | 600,000 | 252,799  |
| Same direction | 325,061                        | 8,799                 | 333,860                 | 600,000 | 244,857  |

G2 asserts two things. At the scenario price the bad debt is what was counted, to a dollar. And what buying back cost beyond that price is inside the allowance: the desk bought 5,600 shares back for 84 more, which is three basis points of commission and a tick or two of spread, against an allowance of 1,029. So the whole bad debt is inside what the kernel held, and that was inside the budget. It does not rest on room that a board lot happened to leave.

G3 came out as counted, to a dollar: at a four-times limit the desk buys at the limit price or a tick under it. The same-direction scenario came out lower than counted, because when everything rises the yen falls with it, and the losses of the index and the currency pair are in yen. The stocks lock a day before the other two gap, and what their takeovers cost lowers the capital that morning: the kernel lowers it from its count of the moment the stocks open at their limits, in which the whole loss is the desk's. Once the takeovers are booked the insurance fund has paid its part, and the kernel's own figure is 3% above the one onchain. It stands behind no figure for good, its own among them (section 8), so the full short sides of the index and the currency pair, which stand over what is left onchain by a tenth, are reduced before the gap as far as the kernel's own figure asks and no further: by about 7%, the share by which they stand over the budgets of that figure. The kernel says so in the status. Not reduced at all before the gap, as when the kernel reduced nobody while the figure onchain was under its own, they cost 2,967 more: 247,824.

In G3 the insurance fund paid its 60,000 and desk capital the rest. Capital onchain was lowered the same day, and with it every budget.

What these tests hold still, and what the budgets do not count:

- **The FX rate on the short side.** Section 8 says that a short's usage is counted at the rate of its fill. In G2 and G3 the currency pair stands still. What that leaves out, in G2: the loss is in yen and the margins are in dollars, so had USD/JPY fallen by 8%, the width of its daily band, between the fills and the third day, the same scenario would have cost 65,670 at the scenario price. That is 5,670 more than the budget, and the budget does not count it.
- **How often a stock locks.** The single-symbol budget bounds what one lock costs, and says nothing of how many come. The simulated market locks no stock by itself: none in 900 stock days, which a test holds. The calendar of drills plays one every real day. A lock pays whoever holds both sides of the stock: the short is taken over and loses its margin and no more, the long gains the whole move, and no knowledge of the day is needed for that. So the calendar's lock is played in one stock, which is set aside for it, and the kernel signs no opening there but those of the desk's own labelled bots. What a lock then costs the desk is what its own bots lose.
- **A market wider than the allowance.** The allowance for closing is half a per cent of what a stock is worth at the scenario price. The simulator's market reopens three basis points and a few ticks wide. A real one after two locked days can be wider than half a per cent, and what it costs beyond that is not counted.
- **The last step to a limit.** A stock that trades down to its limit is last checked against a band from a price up to 5% of the limit away. The band from the limit itself is announced when nobody can trade any more. If the stock then opens a further limit away, that is a second limit day, and what it costs beyond the margins is what the budgets are for.

## 16. Overnight interest

A position that is carried through a night pays or receives interest once, in collateral, on its notional at the mark. There is no overnight risk fee.

```
long:   pays      notional x ( benchmark + markup ) / 365
short:  receives  notional x ( benchmark - markup - borrow fee ) / 365,  and pays if that is negative
```

A simulated day counts as one day of a year of 365. What a client pays rounds up, and what a client receives rounds down.

| Rate                                           | A year                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------- |
| Benchmark: the yen rate of the simulation      | 0.75%                                                                   |
| The desk's markup                              | 1.50%                                                                   |
| What a simulated provider adds or takes off    | 0.50%                                                                   |
| What a simulated provider charges for a borrow | 0.40% at the one that fills at the exchange, 1.50% at the synthetic one |

The first two are starting values. On its own hedge the desk pays a provider the benchmark plus 0.50% for a long, and receives the benchmark less 0.50% and the borrow fee for a short. So on a position that a client carries and the desk has hedged, the desk keeps 1.00% a year, long or short. One line keeps that from turning into a loss, and a test holds it: the desk's markup is above what any provider adds.

**The borrow fee is passed on at cost.** A short client pays what the desk's providers charge it for the stock it has borrowed, spread over the shares that clients are short. A client's short that another client's long covers has no borrowed stock behind it, and it brings the fee of the others down. The desk can have borrowed more shares than its clients are short, for a takeover book or a short of its own: those are the desk's to pay for. The cost is then spread over the shares that were borrowed, so a client never pays more than borrowing a share costs, which is at most the dearest provider's fee and the most the risk kernel signs.

**How it is charged.** After the day has turned, the engine works out the amount for every position that was carried, and signs the list with the desk's key. The risk kernel works each amount out again from its own prices and signs the list too. The contract takes an amount from the client's free collateral, and from the position's margin where that does not reach. It bounds one charge at 0.10% of the notional.

**A simplification.** The currency pair is charged like a stock: one benchmark on the notional, plus or minus the markup. Real FX financing follows the difference between the interest rates of the two currencies, so a long and a short in a currency pair do not sit around one rate. The simulation has one rate.

## 17. Reconciliation

Three records exist of everything the desk does: the chain's, the desk's own books, and the liquidity providers'. Reconciliation holds them against each other in three layers.

| Layer | What is held against what                                                                                                                                                 | When                                                        | By whom        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------- |
| 1     | Each hedge execution a fill names, against the provider's own record of it                                                                                                | Before the fill is signed                                   | Risk kernel    |
| 2     | Each provider's statement of a day, line by line, against the desk's records of that day                                                                                  | When the day is over, before the day's statement goes out   | Reconciliation |
| 3     | The clients' positions onchain, the desk's books and the providers' accounts, symbol by symbol and provider by provider. And the tokens in the vault against its accounts | With the day's statement, and every ten minutes between two | Reconciliation |

A difference is a break. There are six kinds.

| Break              | What differs                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `provider only`    | A provider's statement shows an execution that the desk does not have.                                                       |
| `desk only`        | The desk has an execution that the statement does not show.                                                                  |
| `size or price`    | Both have it, and the symbol, the side, the size or the money differs.                                                       |
| `fees or interest` | The commission of an execution differs, or a day's interest is not what the agreed rates give for the statement's positions. |
| `position`         | Two counts of a position differ: the chain's and the books', or the books' and a provider's.                                 |
| `vault`            | The vault holds fewer tokens than its accounts add up to.                                                                    |

The counts never agree at one instant while orders are worked. A fill is in the desk's books when it is sent and on the chain a block later. A forced action is the other way round. A hedge is at its provider before the books hold it. So the engine names, with its books, the fills that are signed and that the chain has not answered, each by its digest and by the transaction the relayer sent it in, the executions that no posting accounts for yet, and the hedge orders without an answer. Reconciliation does not take that at the engine's word. It reads the books first and the chain after them, and in the request of the chain's own counts it asks whether the chain has taken each named fill. A named fill counts only as the node shows the relayer's transaction that carries it: from the relayer's address, to the settlement contract, with the fill's digest in its call, and by what that call moves the clients' net position, not by what the engine says: the digest binds the size, a client's settlement says its side, and a forced action takes a position toward nothing from the side reconciliation read it on. A fill that the chain has taken and the books do not hold yet then puts the chain ahead by it, and one that the books hold and the chain has not taken puts the books ahead by it. A transaction is asked for only in a symbol whose counts differ, one request each, and a look holds at most 16 named fills against the chain. A fill explains a difference in its own symbol or nowhere, so where the engine names more, a first read of the chain's counts, one request, finds the symbols whose counts differ, and only the fills named there are held: more than 16 there is itself a difference in each of those symbols, and none of them is read or asked for. In a symbol whose counts agree nothing named is needed, and nothing stands, however many: seventeen fills on their way, as a desk whose relayer is slow may have, closed their symbol at the first look before. What is left is the bound itself: more than 16 fills on their way where the counts differ, at two looks five seconds apart, as a chain that stalls with that many in flight would leave, close those symbols until a look finds the records in agreement. It cannot go further. A fill that the chain has not taken is borne out only by the relayer's transaction as the node shows it, one request each, and the engine names what it likes, so the requests of a look are bounded, and with them what it can bear out. Against those the books must agree with the chain to the unit, and the chain's two counts, which are read a moment apart, differ only by fills the chain has taken. What only the engine can name, an execution or an order at a provider that the books do not hold yet, may explain a difference at the provider: each has arrived or it has not, and of an order without an answer any part may have executed. With more than sixteen of them a look tries no choice of them, and explains no more than all of them together. Every piece explains a difference for 30 seconds after reconciliation first saw it named, as long as a fill may take to settle, however often the engine names it, and a difference that pieces explained at every look for three minutes stands all the same. While one is explained the counts are looked at every minute. The counts are also read a moment apart, so a difference counts once it is found a second time, five seconds after the first. The second look alone was not enough: with a fill on its way at every moment, two different fills were one difference found twice, and a symbol with steady fills closed itself.

**What a break does.** It is written into the day's statement, whose hash goes onchain, and the risk kernel is told. The kernel signs nothing that opens in that symbol and answers `CLOSE_ONLY`: positions in it can still be reduced. A break in the vault closes every symbol this way. A break in a day's interest is in no symbol and closes none: it is shown and logged. While a break stands, reconciliation looks again every minute, and when the records agree the break is cleared and the symbol opens. This is a rule of the kernel, like the stress levels, and not a state onchain: it comes and goes with its cause.

A break is cleared by a look that finds its own records in agreement, and by nothing else. A break in a provider's statement of a day carries that day, and a later day's statement, which says nothing of it, leaves it standing. A reconciliation that stopped between sending a statement and hearing of its block finds the statement onchain when it starts again, by its hash, and stands what it says. If several statements of one day were written down, the one whose hash the chain holds is the day's. The desk keeps its records of the last four simulated days: a break of an older day stands as it was found, and a person decides what becomes of it.

The statement of the day goes out whether or not a break was found, because the contracts wait for it. If the desk's records cannot be read at all, it goes out marked as unchecked. Such a day is not forgotten: the operator is told, and reconciliation holds its providers' statements against the desk's records every minute until it can. Only once the desk no longer keeps that day's records is the day let go, and its statement stays marked as unchecked.

## 18. A restart loses nothing

A hosted desk restarts: on every deployment, and whenever its host has a fault. Each service keeps its working state in memory, and what it knows comes from three places. What is on the chain it reads again. What is in the market it sees again. Everything else it writes to its own disk before it acts on it.

| Service        | What it writes down                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | What it does when it starts again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engine         | Every entry of the books before it is made, every lock before it is sent and when the chain shows it gone, every hedge order before it is sent and the answer to it, every fill before it leaves for the chain and what became of it, and each account's score                                                                                                                                                                                                                                                                                        | Asks the providers what became of orders that got no answer, and the chain whether it took the locks and the fills that were on their way. A lock without a fill is released, at once or once its time is over, a hedge without a fill is closed. Then it holds its books against the chain and the providers.                                                                                                                                                                                                                                                                                      |
| Risk kernel    | Each lock and each fill before its signature is given out, with the hedge executions a fill rests on. How each stock's day went, how it stood against its limit at its last look, written again when a session ends, and its count for the rule of the two limit days. How often an account's locked orders missed today, those that open and those that only reduce apart, and until when a position takes no new lock. When it began the answers to requests to close of the last minute. Alerts. Why it closed a symbol. The symbols with a break. | Counts what an earlier kernel signed as on its way until the chain has it or its time is up, and signs the fill under a lock that an earlier kernel signed. Holds every symbol at stress level 1 for a minute. In a session, signs nothing that opens until it has looked at every stock against its limit itself. Outside one, holds how each stock stood at the last look of the session that ended, as written down when it ended: a stock of which it holds no look from the end of that session takes nothing that opens, and nothing taken over in it is closed, until a look of the session. |
| Simulator      | Each event when it is added, and each answer of a provider before it is booked. The providers' accounts whole, once a simulated day is over                                                                                                                                                                                                                                                                                                                                                                                                           | Reads the events in order, the accounts as they were last written down, and the answers since: the same market at every instant, the same accounts, the same statements. What a provider made of an order it keeps for eight parts of its journal, a simulated day each or less, and says so when it is asked for older.                                                                                                                                                                                                                                                                            |
| Reconciliation | Each statement before it is sent, and a mark once the chain has it. The breaks that stand, when it first saw each piece the engine names as on its way, and since when what is on its way has explained each difference                                                                                                                                                                                                                                                                                                                               | Asks the chain for the hash it holds of a statement that was sent and never marked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Relayer        | Each transaction with its number, before it hands it to the node, until a block has it                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Hands in again, at once, what it wrote down and no block took, for more where the network asks more, and numbers its own after those. Otherwise the chain gives the number of its next transaction. On the host it has no volume: a restart or a deployment of its machine wipes what it wrote down, and the chain gives the number.                                                                                                                                                                                                                                                                |

Each service that reads the chain's events also writes down how far it has read and which positions it knows of, so that it reads the events since it stopped and not since the deployment. Each service that sends, the risk kernel and reconciliation as well as the relayer, writes down every transaction it sends before the node has it, as the relayer does: one that starts again does not take the number of a transaction the one before it left waiting, which may be a fill whose hedge is done. Nor does one that runs beside another of its key, each with a record of its own: a transaction that the node refuses because another holds its number is numbered after it and handed in again.

The engine does not read everything it ever wrote. Once a simulated day it writes down whole where its books, its lots, its figures and its scores stand, with everything that was begun and not ended, and begins a new part of its journal. An engine that starts reads that and the part since. So a start takes as long as a day's orders, and not as long as the desk has run. The simulator does the same with the desk's accounts at its providers: it writes them down whole once a simulated day is over, and one that starts reads them and the providers' answers since. [OPERATIONS.md](OPERATIONS.md) says what is kept for how long.

**While a service is starting, the desk is close-only.** The engine answers `CLOSE_ONLY` to anything that opens until its books balance: for an instant if nothing was under way, and for up to half a minute if a lock or a fill was signed and the engine cannot know whether it was sent, because the chain can only be taken to have refused one once its time is up. In a session the kernel answers `CLOSE_ONLY` until its first look at the limits, and outside one for a stock of which it holds no look from the end of the last session, until a look of the session. Orders that reduce are taken throughout.

**A restart never reopens what automation closed.** A state onchain stays as it is: only a person reopens a symbol, as section 14 says. The kernel's own rules are recomputed or kept: a stock near its limit is near its limit again, from what was written down of the session's last look and at the next look, an alert lasts as long as it was written down to last, and a symbol with a break stays closed until reconciliation clears it.

**What a restart can still cost.** A service that is away for longer than the graces of section 14 has the kernel close symbols onchain, and those stay closed until a person reopens them. An order that was being worked on when a service went is refused, its lock, if it had one, is released, and its hedge, if it had one, is closed at the price of that moment. The kernel widens no limit on a guess: if it went without a look at the stocks for more than 150 seconds of a session, that day counts as one on which every stock traded away from its limit. And it sets no band on a guess: a band is rolled into the day from the exchange's official close of the day before, or for the index and the currency pair from the price of that moment. A kernel that starts across a day's turn before its copy of the market has heard anything rolls nothing until it has. A symbol that shows no close keeps yesterday's band, in which nothing opens, and its roll is tried again twice a minute. Only a day that is already over, of which the kernel saw no close because it was away for longer than the market remembers, is rolled from where its band was: nothing was opened or held against that band, and the roll into the present day follows it at once.

**A service that has lost its disk.** The engine holds its books against the chain and the providers at every start, the first one too. An engine without its record finds positions that its books do not know, opens nothing, and says so until a person has dealt with it. A kernel, a simulator or a reconciliation without their records start as new ones do: the kernel and reconciliation read the chain's events from the deployment on, and the simulated providers hold nothing, which the engine and reconciliation then find.

`services/stack/test/restart.test.ts` kills each service in the middle of a simulated day, the way a crash does: in the middle of whatever it was doing, with nothing coming back to it and nothing more written down. Positions are open, and a hedge or a fill is on its way. It then starts the service with nothing in memory. Every case ends on the next simulated day with the same three checks: the books balance symbol by symbol, every line of the providers' statements agrees with the desk's records, and the chain's count, the books and the providers' accounts agree.
