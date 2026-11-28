// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice What a client signs. Prices are JPY x 1e4. Sizes are whole units of the instrument.
struct Order {
    address trader;
    uint256 symbolId;
    bool isBuy;
    /// The most the order may fill, over one or more fills.
    uint256 size;
    /// The worst price the client accepts: the highest for a buy, the lowest for a sell.
    uint256 worstPrice;
    /// Margin the client posts on what this order opens, in basis points of its notional.
    uint256 marginBps;
    /// If set, the order may only reduce a position.
    bool reduceOnly;
    /// A fill must be issued at or before this time.
    uint256 expiry;
    /// Makes two otherwise equal orders different.
    uint256 nonce;
    /// Tags the front end that sent the order.
    bytes32 originId;
}

/// @notice What the desk and the risk kernel both sign: one execution of an order.
struct Fill {
    /// EIP-712 hash of the client's order, or of the forced instruction this fill carries out.
    bytes32 orderHash;
    uint256 price;
    uint256 size;
    /// USD/JPY x 1e4. It converts JPY notional and JPY profit and loss into collateral.
    uint256 fxRate;
    /// 1 internal offset, 2 firm quote, 3 inventory buffer, 4 hedge-first. 0 where nothing was executed.
    uint8 path;
    /// Hash of the hedge execution record.
    bytes32 hedgeRef;
    uint256 issuedAt;
    /// The fill settles at or before this time.
    uint256 deadline;
}

/// @notice A client's permission for a session key to sign orders.
/// What the desk signer and the risk signer sign before the desk hedges an order: the part of the order
/// that is locked, and the fills that may follow under the lock.
struct OrderLock {
    bytes32 orderHash;
    // The most that may fill under the lock. The order is spent by this much, whether a fill follows or not.
    uint256 size;
    // The best price for the client that a fill may have. With the order's worst price it bounds the fill.
    uint256 price;
    // The rate a fill converts at. For the currency pair it is the lock's price: its fill converts at its
    // own price, whatever that is inside the range.
    uint256 fxRate;
    uint256 issuedAt;
    // A fill under the lock settles until this time. After it anyone may release the lock.
    uint256 deadline;
}

struct Session {
    address trader;
    address key;
    uint256 validUntil;
    /// The most notional one order may carry, in collateral units.
    uint256 maxNotionalPerOrder;
}

/// @notice A client's word that a session key is retired. The wallet or the key itself may sign it.
struct SessionRevoke {
    address trader;
    address key;
}

/// @notice A client's request to move free collateral into the margin of a position.
struct MarginAdd {
    address trader;
    uint256 symbolId;
    uint256 amount;
    uint256 nonce;
    uint256 deadline;
}

/// @notice A client's request to withdraw free collateral.
/// A client's request that the desk close a position, or the taking back of such a request. Signed by the
/// wallet or a session key. Anyone may submit it.
struct CloseRequest {
    address trader;
    uint256 symbolId;
    // False takes a request back.
    bool close;
    uint256 nonce;
    uint256 deadline;
}

struct Withdraw {
    address trader;
    uint256 amount;
    uint256 nonce;
    uint256 deadline;
}

/// @notice How a symbol's band and margin are derived.
enum Kind {
    // Not listed.
    None,
    // A stock: the band comes from the exchange's daily price limit, opening is for the day session only,
    // and margin must keep the bankruptcy price outside the band.
    Stock,
    // The index and the currency pair: the band is a percentage around the base.
    Percent
}

/// @notice What clients may do in a symbol. Each state is tighter than the one before.
enum State {
    Open,
    CloseOnly,
    Frozen
}

/// @notice The limit a frozen stock is locked at, if it is.
enum Lock {
    None,
    Up,
    Down
}

/// @notice Everything the settlement contract needs to know to judge one fill in one symbol.
/// @dev Read from the limits contract in one call. Prices are JPY x 1e4, amounts are collateral.
struct Terms {
    // The two keys that must both sign a fill.
    address deskSigner;
    address riskSigner;
    bool paused;
    // The simulated day, and whether the stock market's day session is on.
    uint256 today;
    bool daySession;
    Kind kind;
    State state;
    Lock lock;
    // Whether the symbol is the currency pair itself. Its price is the FX rate.
    bool isCurrencyPair;
    // The symbol's band and the day it was set for.
    uint256 bandDay;
    uint256 low;
    uint256 high;
    // The band announced for the next day. Zero if none.
    uint256 nextLow;
    uint256 nextHigh;
    uint256 imBps;
    uint256 mmBps;
    // What budget usage is measured against. A stock: the scenario prices of the day, below and above the
    // base. The index and the currency pair: the scenario move in basis points.
    uint256 scenarioLow;
    uint256 scenarioHigh;
    uint256 scenarioBps;
    // The symbol's loss budget per side, and the most of it one account may use.
    uint256 budget;
    uint256 accountBudget;
    // The band of the currency pair, which bounds every fill's FX rate.
    uint256 fxDay;
    uint256 fxLow;
    uint256 fxHigh;
    // The lowest FX rate of today's band, or of tomorrow's if that was announced and is lower.
    uint256 fxFloor;
    uint256 globalNotionalCap;
    uint256 perSecondNotionalCap;
    uint256 liquidationFeeBps;
    uint256 maxInterestBps;
    // The least margin a position carries after a client's fill, and the most positions on one side of a
    // stock.
    uint256 minMargin;
    uint256 sidePositions;
    // What the positions are counted against for the budget. A stock: the scenario that starts from
    // `countBase`, with the numbers of the count and of the count from which each side carries new
    // figures. The index: the price its notional is taken at. `countClose` is the price the risk signer
    // last named for the symbol: a reduction for the budget trades near it.
    uint256 countBase;
    uint256 countClose;
    uint256 countNumber;
    uint256 sinceLong;
    uint256 sinceShort;
    // A stock: the count from which each side's own scenario prices are what they are. A count that a fall
    // of the pair's rate starts leaves them, and a position counted beyond them keeps how far it was.
    uint256 ownSinceLong;
    uint256 ownSinceShort;
    uint256 countLow;
    uint256 countHigh;
    // The prices of the disaster scenario, and the second cap of each side of a stock against it.
    uint256 disasterLow;
    uint256 disasterHigh;
    uint256 secondBudget;
    // The allowance for the cost of closing at a scenario price, in basis points of the notional there.
    uint256 closingBps;
    // The rate a loss in yen is counted at.
    uint256 fxCount;
    // A quarter of a stock's daily limit, or of one side of the band of the index or the currency pair. A
    // stock: how much worse than the count's own prices the scenario from a fill's price may be before the
    // side has to be counted again. Every symbol: how far from `countClose` a reduction for the budget
    // may trade.
    uint256 quarterLimit;
    // Whether the upper, or the lower, limit of a stock is four times as wide today.
    bool wideUp;
    bool wideDown;
}
