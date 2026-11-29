import { BPS } from './units.ts'

/** The shares of desk capital that one symbol (`a`) and a disaster or same-direction move (`b`) may cost. */
export interface RiskTier {
  readonly singleSymbolShareBps: bigint
  readonly disasterShareBps: bigint
}

export const RISK_TIERS = {
  conservative: { singleSymbolShareBps: 300n, disasterShareBps: 3_000n },
  base: { singleSymbolShareBps: 500n, disasterShareBps: 5_000n },
  aggressive: { singleSymbolShareBps: 800n, disasterShareBps: 6_000n },
} as const satisfies Record<string, RiskTier>

export type RiskTierId = keyof typeof RISK_TIERS

/** Decided values. */
export const RISK = {
  /** Desk capital `K` in the demo, in USD. A simulation parameter, not a statement about real funds. */
  capitalUsd: 2_000_000n,
  /** The tier in use. The other tiers exist for configuration only. */
  tier: 'conservative' satisfies RiskTierId as RiskTierId,
  /** JPY per USD used to turn a cap into board lots in the test vectors. */
  jpyPerUsdForCaps: 160n,
  /** Board lot of every stock, in shares. */
  boardLotShares: 100n,
  /** Stress level 2 starts when a price has used this share of the day's limit. */
  stressLevel2Bps: 8_000n,
  /** Stock inventory cap per symbol: this many shares or this much yen, whichever is smaller. */
  stockInventoryCapShares: 100n,
  stockInventoryCapJpy: 1_000_000n,
  /** One liquidity provider may use at most this share of its margin account. */
  lpMaxMarginUseBps: 6_000n,
  /**
   * One liquidity provider may carry at most this share of the hedges of an asset class: of
   * its gross open hedge notional. A provider at the share takes no hedge that adds to what
   * it holds.
   */
  lpMaxShareOfHedgesBps: 5_000n,
  /**
   * Commission per side at the simulated stock LP that fills at the exchange book. The floor under a
   * stock's spread must exceed it, or a fill at the floor would cost the desk money.
   */
  stockLpCommissionBps: 3n,
} as const

/** The two loss budgets, in USD: `K x a` per symbol and side, and `K x b` for disaster and same-direction moves. */
export function budgetsUsd(
  capitalUsd: bigint = RISK.capitalUsd,
  tier: RiskTierId = RISK.tier,
): { singleSymbolUsd: bigint; disasterUsd: bigint } {
  const shares = RISK_TIERS[tier]
  return {
    singleSymbolUsd: (capitalUsd * shares.singleSymbolShareBps) / BPS,
    disasterUsd: (capitalUsd * shares.disasterShareBps) / BPS,
  }
}

/** Starting values, to be back-tested later. They stay configurable. */
export const STARTING_VALUES = {
  japan225: { marginBps: 1_200n, scenarioGapBps: 1_600n, bandBps: 1_600n },
  usdJpy: { marginBps: 400n, scenarioGapBps: 800n, bandBps: 800n },
  /**
   * How long an order stays valid from the moment it is signed: a client's software sets the expiry
   * this far ahead. The contracts and the engine accept a little more, for clocks that differ.
   *
   * It is the time the desk has for the whole order. An order that is hedged first is locked
   * onchain before its hedge, which takes a block, and an order may be filled in pieces that
   * reach the chain a block apart: a piece from the desk's own book, a hedged piece, an odd lot.
   */
  orderValidityMs: 4_000,
  /**
   * The sizes the desk shows a two-way quote for, smallest first, in units of the symbol. A
   * client may ask for any other size as well.
   */
  quoteSizes: {
    fx: [1_000n, 10_000n, 100_000n],
    index: [1n, 10n, 100n],
    stock: [100n, 500n, 2_000n],
  },
  /** How long a signed quote stands: as long as an order stays valid. */
  quoteLifeMs: 2_000,
  /** On alert, at stress level 1 or more, a quote stands half as long. */
  alertQuoteLifeMs: 1_000,
  /** And only this many of the sizes are quoted, the smallest ones: nothing larger is shown a price. */
  alertQuoteSizes: 2,
  /** The fixed delay before a fill on the two instant paths. */
  instantPathDelayMs: 50,
  /** Stock inventory: hedge one lot when it reaches this many shares. */
  stockHedgeTriggerShares: 50n,
  /** The longest a pending stock hedge may wait. */
  stockHedgeLongestWaitMs: 30_000,
  /** Unhedged inventory cap for the index and the currency pair, in USD. */
  indexFxUnhedgedCapUsd: 100_000n,
  /** When hedge slippage on the instant paths passes this share of the day's spread income, every order goes hedge-first. */
  dailySlippageBudgetBps: 2_000n,
  /** Apply the next-day margin check early once a stock has used this share of the day's limit. */
  earlyNextDayCheckBps: 7_000n,
  /**
   * A margin top-up that a client is offered covers what the position lacks, and this share of
   * the position at the limit on top: room for tomorrow's band to be announced once more.
   */
  topUpCushionBps: 200n,
  /** And it is a whole number of these, in collateral. */
  topUpStepUsd: 10n,
  /** One account may use at most this share of a symbol's budget. */
  perClientBudgetShareBps: 2_000n,
  /**
   * An order that is hedged first is locked onchain before the hedge. A lock that ends without a
   * fill because the market left the order's worst price is a reason in the order itself: after
   * this many in a simulated day the account opens nothing more that day. Reducing is not affected.
   */
  lockMissesADay: 3,
  /**
   * The most a transaction of the desk's offers for a unit of gas, in wei: a tenth of a gwei for an
   * ordinary one, and a gwei for one that cuts risk or keeps the day (a tightening, a forced action,
   * a takeover, the day's roll, an announcement). The tip is inside it. It bounds what a sending key
   * can spend, whatever the last block tipped, and a base fee above it stops the key from sending:
   * the desk fails closed sooner than it pays any price.
   */
  feeCapWei: { ordinary: 100_000_000n, urgent: 1_000_000_000n },
  /**
   * What the whole desk may ask its node, as so many requests a minute. A request to a node costs
   * money, and anybody can have the desk send some: with an order that its trader signed, a deposit,
   * a look at an address the desk has not read. Sixty a minute is 86,400 a day and 2.7 million in a
   * month of 31 days, which a node's plan of three million requests a month carries.
   */
  nodeRequestsAMinute: 60,
  /**
   * The minutes over which that is held: with sixty a minute and ten minutes, 600 requests in any ten
   * minutes. A day costs the same as if each minute were held by itself, and a busy minute may use what
   * the quiet ones before it left: an order that is filled is a dozen requests or more, and the desk's
   * own reading of a day's events can be ninety at once on a plan that serves 100 blocks of logs a request.
   */
  nodeRequestsOverMinutes: 10,
  /**
   * The share of that at which the operator is told, and from which the desk takes from visitors only
   * what reduces a position or protects one, and what gets a client out. What cuts risk and what keeps
   * the day is not held back.
   */
  nodeRequestsAlarmBps: 8_000n,
  /**
   * The part of it kept for what gets a client out: a request to close, the taking back of one, a
   * withdrawal and its payment, of an account that has deposited. What only reduces or protects a
   * position stops below it, as what opens stops at the alarm level. So with the budget full, a client
   * with a deposit is still taken a request to close and a withdrawal, in turns across accounts.
   */
  nodeRequestsExitsBps: 750n,
  /**
   * In the part kept for getting out, one account and one network address are served once in this many
   * milliseconds: whoever else asks meanwhile goes first.
   */
  exitTurnMs: 60_000,
  /**
   * What gets a client out that one account may have taken in the minutes the node's budget is held
   * over: requests to close and withdrawals. Its own allowance, apart from the account's share, so that
   * a client who has used its share still gets out.
   */
  exitsAnAccount: 10,
  /**
   * What gets a client out that may be sent from one network address in those minutes: requests to
   * close, withdrawals and the payments of withdrawals, whatever accounts they name. More accounts
   * behind one address have no more of it than one account has, and fewer than its own allowance: a
   * client who asks for a withdrawal every third minute and then to close has four in ten minutes.
   */
  exitsAnAddress: 4,
  /**
   * What gets anybody out from a network address that is turned away, in those minutes: one request to close,
   * withdrawal or payment, whatever accounts it names. Fresh accounts behind it have no more of it than one.
   */
  exitsAnAddressTurnedAway: 1,
  /**
   * An account has one request to close in this time for a position it opened within it, and the next such request
   * waits. Each answer is a hedge and a fill of the desk's: an account that opens one size step and asks the desk to
   * close it, again and again, would have its quarter for the purchases and as much again for the answers.
   */
  askToCloseAfterOpeningMs: 600_000,
  /**
   * The share of the node budget that the desk's answers to requests to close have of their own, wherever a request
   * came from: through the open API, or to the settlement contract with the client's own gas, which no turn-away
   * reaches. In any ten minutes the risk kernel begins as many answers as this share has room for, at
   * `closeAnswerRequests` each, while that answers every request in time: about a third of the budget, ten answers, as
   * many as a quarter held at the fifteen requests an answer that a local chain had counted. How young a request is
   * takes nothing off it.
   */
  closeAnswersShareBps: 3_400,
  /**
   * The most of the node budget that the answers to requests to close take in any ten minutes, where the requests that
   * stand need more than their share to be answered in time: four fifths, reckoned at `closeAnswerRequests` an answer.
   * The desk's own work beside them, as the budget counts it, is what the node of the plan is asked: the events and the
   * background reads go to the public endpoint and are counted apart.
   */
  closeAnswersMostShareBps: 8_000,
  /**
   * How soon the risk kernel answers a request to close, as a share of the two simulated days after which the contract
   * lets its owner close without the desk at the last statement's mark: within 85% of them, so that no request waits for
   * the hatch because other accounts asked before it. Where the requests standing need more answers in ten minutes for
   * that than the answers' share has room for, the kernel begins as many as they need, up to the most share.
   */
  closeAnsweredWithinBps: 8_500,
  /**
   * What one answer to a request to close asks the node, reckoned: a lock, a hedge closed and a fill, and the reads of
   * the positions of the requests that stand. On a local chain with a block a second that was ten to fifteen. On Base
   * Sepolia, with five blocks a second and a receipt asked for at each, a hedge-first fill of a labelled bot asked 17 to
   * 21 on 28 November 2026, the desk's own work of those seconds among them: twenty.
   */
  closeAnswerRequests: 20,
  /**
   * The most positions that stand at the desk at once, one for each account and symbol, the desk's own labelled bots'
   * among them: as many as the risk kernel can answer requests to close for before any of them can open the hatch,
   * with ten minutes to spare. At four fifths of the node budget, reckoned at `closeAnswerRequests` an answer, the
   * kernel begins 24 answers in any ten minutes; the two simulated days after which a request opens the hatch, an
   * hour at the default day of 30 minutes, hold 144 of them, and one window less is 120. A request to close needs a
   * position, and only a fill that the kernel signed opens one, so this bounds every request that can stand, sent
   * through the desk or to the settlement contract, however the accounts share them. While they stand, an order
   * that would open a position in a symbol where its account holds none is refused; one that adds to, reduces or
   * closes a position is not.
   */
  positionsAtOnce: 120,
  /**
   * The most of those positions that one account holds at once, on the chain, on their way and reserved, the
   * desk's own labelled bots' as anybody's: four symbols. A position in a fifth waits until one of the four has closed;
   * adding to, reducing and closing one does not. With `positionsOfAnAddress` this sets what it takes to fill the 120:
   * thirty accounts, from ten network addresses at the least, each position with the least margin of 1,000, 120,000
   * of the test collateral, 24 of the faucet's grants, which one network address has one of in an hour. Ten accounts
   * of twelve symbols each filled it before (the review's eleventh pass).
   */
  positionsOfAnAccount: 4,
  /**
   * The most of those positions that the orders of one network address have opened and that stand at once, whatever
   * accounts they are of, an IPv6 /64 counted as one address: twelve. Only the open API knows where an order came
   * from: one that the desk sends itself counts against no address.
   */
  positionsOfAnAddress: 12,
  /**
   * The margin top-ups that the desk relays for one account in those minutes. Past them the account
   * sends a top-up to the settlement contract itself, with gas of its own.
   */
  marginTopUpsAnAccount: 10,
  /** The least margin top-up the desk relays, in whole units of the test collateral. */
  leastMarginTopUpUsd: 1n,
  /**
   * The least withdrawal the desk relays, in whole units of the test collateral, unless it is of the
   * account's whole free balance.
   */
  leastWithdrawalUsd: 1n,
  /**
   * What an address that is turned away may still have the desk ask in those minutes, for what only
   * reduces or protects a position of an account that is not itself turned away: a client behind
   * such an address still gets out by order. What gets a client out is taken as from anybody.
   */
  nodeRequestsTurnedAwayCallerBps: 1_000n,
  /**
   * The share of it that one trader's address may have the desk ask in those minutes, for its orders.
   * The desk's own labelled bots have no share.
   */
  nodeRequestsShareBps: 2_500n,
  /**
   * And the share of the address a caller calls from, for everything that comes from it. It is the
   * larger one: several people can stand behind one such address.
   */
  nodeRequestsCallerShareBps: 5_000n,
  /**
   * The share that all work of addresses that have never deposited has together, whoever asks and
   * from however many network addresses: the faucet, a first deposit, a look at a new account, the
   * orders of an account that holds nothing. The rest of the budget is kept for the desk's own
   * requests and for accounts that have deposited, so that no number of strangers can bring the
   * desk to the point where it stops opening.
   */
  nodeRequestsStrangersBps: 3_000n,
  /**
   * An address whose orders or requests were refused this many times within a minute is turned away
   * for a while, with nothing asked of the chain for it.
   */
  refusalsAMinute: 5,
  /** For how long it is turned away, in milliseconds. */
  refusalCooldownMs: 60_000,
  /**
   * The orders that only reduce one account may have taken in the minutes the node's budget is held
   * over. They are held by the account's share as any order is, and stop at the part of the budget
   * kept for getting out; a turn-away of the account stops them. They pass the minute after five
   * refusals, and an address that is turned away, for an account that is not. The desk's own
   * reductions are not orders, and nothing here holds them back.
   */
  reduceOnlyOrdersAnAccount: 20,
  /**
   * The desk turns an address away for an hour by itself when, in the minutes over which its node's
   * budget is held, the desk worked at least this many of the address's orders, filled none of them,
   * and refused at least `autoTurnAwayRefusedBps` of them for a reason of their own: the reasons that
   * turn an address away for a minute, but for a budget without room, which is the desk's state and
   * not the visitor's doing. Four times the refusals that turn an address away for a minute:
   * somebody who tries a few times is not caught.
   */
  autoTurnAwayOrders: 20,
  /** The share of those orders, in basis points, that must have been refused for a reason of their own. */
  autoTurnAwayRefusedBps: 8_000n,
  /** For how long the desk turns such an address away, in milliseconds. */
  autoTurnAwayMs: 3_600_000,
  /**
   * A side of a stock holds a fixed number of positions. The operator is told when a side holds
   * this share of them: past the last place nothing new opens on it.
   */
  sidePlacesAlarmBps: 8_000n,
  /**
   * What desk capital may become clients' profit in an hour has a ceiling onchain. The operator is
   * told when an hour has paid this share of it: the desk signer's and the risk signer's keys
   * together can pay profit to accounts of their own, and the ceiling is what bounds that.
   */
  creditAlarmBps: 5_000n,
  /**
   * What one provider may hold of an asset class's hedges whatever its share, in USD. A class that holds
   * little cannot be split by a share of its own size: any leg in an empty class is all of it. It is what a
   * provider could hold where the share's limit began before it held in a class of any size (half of
   * 200,000), and the same as the cap on what the desk holds unhedged of the index or the currency pair: a
   * provider that fails while a class is young leaves the desk no more than it already carries on its own
   * book. With the cap on one second, the largest hedge needs three providers at the most.
   */
  lpShareFloorUsd: 100_000n,
  /**
   * And only in an asset class that this many providers can hedge. The currency pair and the
   * index have twelve. Stocks have two, of different kinds, so for stocks the limit is not
   * in force: the hard limits there are the margin a provider lets the desk use and the
   * stock it has to lend.
   */
  lpShareMinProviders: 3,
  /**
   * What closing a position costs beyond its scenario price, in basis points of its notional
   * there: the spread, the ticks and the commission of buying or selling back in a market that
   * has just reopened. The risk kernel adds it to every scenario loss it counts. A stock's is
   * the rate of the fee on a forced reduction.
   */
  closingAllowanceBps: { stock: 50n, index: 10n, fx: 10n },
  /** Overnight interest, in basis points per year. */
  overnight: {
    /** The yen benchmark rate of the simulation. */
    benchmarkBps: 75n,
    /** What the desk adds for a long and takes off for a short. It exceeds what a provider charges the desk. */
    markupBps: 150n,
  },
} as const

/** Values of the public demo. */
export const DEMO = {
  /** The faucet gives this much of the test collateral to an address, once. */
  faucetUsdPerAddress: 5_000n,
  /**
   * The operator is told when one source has taken the faucet's grant for more addresses than this
   * in a day. A grant is five positions at most, and a side of a stock holds 700: whoever would
   * fill one needs 140 grants.
   */
  faucetAddressesOfOneSourceADay: 50,
  /**
   * The most grants the faucet gives in any hour, to everybody together. The faucet pays an address
   * once and an address costs nothing to make, so a limit for each caller holds back one caller only.
   * The desk's own labelled bots are not counted.
   */
  faucetGrantsAnHour: 30,
  /**
   * The most of those grants in any hour that the requests of one network address may have, so that
   * a few addresses cannot empty the hour for everybody: it takes thirty to do that. Ten took it at
   * three each.
   */
  faucetGrantsOfOneSourceAnHour: 1,
  /**
   * The most session keys the desk registers in any hour for the requests of one network address. It
   * registers one only for a wallet that has had the faucet's grant or holds a deposit: a key costs the
   * relayer a transaction, and a wallet costs nothing to make.
   */
  sessionKeysOfOneSourceAnHour: 3,
  /**
   * The stock that the calendar's limit lock is played in: Kioxia Holdings. Only the desk's own
   * labelled bots open positions in it.
   *
   * A lock is two days at a limit and a gap beyond it. Whoever holds the same size long and short
   * in a stock that locks is paid the whole move by the desk on one side and loses no more than
   * a margin on the other, and needs to know nothing of when a lock comes: it is enough to hold
   * both sides of every stock. The budget bounds what one lock costs, and nothing bounded how
   * often the desk played one. So the desk plays it where no visitor holds a position. In the
   * other nine stocks no drill moves a price.
   */
  drillStockId: 12,
  /** Short because a simulated day takes 30 minutes. It must stay longer than an order and its settlement. */
  withdrawDelaySeconds: 60,
  /**
   * With no attestation for this long, clients may leave through the escape hatch. Two simulated days
   * are one hour of real time.
   */
  heartbeatTimeoutSimDays: 2,
  /**
   * A chart's candles end this long before the time of the request. The simulator's price is the market itself, and
   * the desk's price follows it by the time its feed and its providers' answers take: a chart that showed the market
   * first would show a move before the desk can quote it.
   */
  candlesBehindMs: 1_000,
} as const
