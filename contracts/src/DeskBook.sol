// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {DeskMath} from "./DeskMath.sol";
import {Fill, Kind, Terms} from "./DeskTypes.sol";
import {IDeskLimits} from "./interfaces/IDeskLimits.sol";
import {IMarginVault} from "./interfaces/IMarginVault.sol";
import {IReconAttestor} from "./interfaces/IReconAttestor.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @notice The types, the events and the errors of the settlement contract.
/// @dev The settlement contract's code is in three parts: the contract itself, which checks who signed
/// and holds the state, and two libraries that it is linked with, `DeskFills` and `DeskForced`, which
/// change the state. One contract alone would be larger than a contract may be. All three share what is
/// declared here, and every event comes from the settlement contract's address.
interface IDeskBook {
    /// @notice One net position per account and symbol, with its own margin.
    /// @dev Three words of storage. The second holds everything a count of a stock's side reads and writes
    /// of a position, so that counting one position again costs two words read and one written.
    struct Position {
        // Units. Positive is long.
        int128 size;
        uint64 entryPrice;
        // The last day interest was charged for.
        uint32 interestDay;
        // When the owner asked the desk to close the position. Zero: no request stands. Two simulated days
        // after it the escape hatch is open for the position.
        uint32 closeRequestedAt;
        uint80 margin;
        // A stock: what the position uses of its side's budget and of its side's second cap, as of the count
        // whose number follows. The index and the currency pair: nothing, their use is a line in the size,
        // and the number is that of the count in which the position was last reduced for the budget.
        uint64 usage;
        uint64 secondUsage;
        uint32 countNumber;
        // Whether the position was reduced for the budget in the count it carries.
        bool budgetReduced;
        // Whether it was counted beyond its side's prices in the count it carries: then the two distances in
        // the third word say how far. A count that keeps to the side's prices writes only this word.
        bool countedBeyond;
        // Notional at entry, in collateral.
        uint64 notional;
        // A stock counted beyond its side's prices in the count it carries: how far beyond, toward its loss,
        // in hundredths of a yen, rounded up. A fill is counted against the scenario from its own price where
        // that is worse than its side's, and whatever counts the position again in the same count holds it to
        // that still.
        uint32 singleBeyond;
        uint32 disasterBeyond;
        // When the owner took a request to close back. A fill that the desk issued for the request no
        // later than that still settles: the desk had closed its hedge for it.
        uint32 closeTakenBackAt;
        // A reduction that the desk has locked: the most units it takes, until when, and which of the three
        // it is: by force for the margin rule, for the budget, or on the owner's request. While the lock
        // stands that reduction goes ahead, whatever margin is added or taken back meanwhile.
        uint56 reduceUnits;
        uint32 reduceUntil;
        uint8 lockedFor;
    }

    /// @notice What a reduction that the desk has locked holds until its fill: the most profit the fill can
    /// pay, counted against the hour's ceiling on what desk capital may become clients', the entry of that
    /// count, and the lock's price and FX rate. A fill under the lock is at that price or worse for the
    /// client and at that rate, so it pays no more than was held.
    struct ReductionHold {
        uint96 credit;
        uint32 creditSlot;
        uint64 price;
        uint64 fxRate;
    }

    /// @notice Positions the desk took over from clients whose margin was used up, per symbol and side.
    /// @dev A position of the desk's own: nothing stands behind it, so it is counted in full.
    struct TakeoverBook {
        uint128 size;
        // The limit prices they were taken over at, averaged.
        uint64 mark;
        uint32 countNumber;
        uint64 usage;
        uint64 secondUsage;
        uint128 notional;
    }

    /// @notice One side of a symbol: for a stock its positions and their count.
    /// @dev A stock side's use of its budget is the sum over its positions, and each position's figure
    /// depends on its own entry price and margin. So a side is counted position by position, and it is
    /// complete when `counted` equals `positions` and its takeover book carries the count. Until then
    /// nothing opens on it. The index and the currency pair keep only `since` and `giveUpBps` here.
    struct Side {
        // The positions on the side, and how many of them carry the side's count.
        uint32 positions;
        uint32 counted;
        // A stock: the number of the count from which the side's positions have to carry new figures, as
        // the settlement contract last took it from the limits contract. The index and the currency pair:
        // the count in which the side was last held against its budget.
        uint32 since;
        // If the side stood over a cap when it was held against its caps: what each position may be reduced
        // by, in basis points of its size. Within one count it only rises.
        uint32 giveUpBps;
        // Positions that locks are about to open: each holds a place.
        uint32 lockedSlots;
        // What the locks that stand hold of the second cap, and of the budget.
        uint96 lockedSecond;
        uint128 lockedFirst;
        // The side's use of its second cap, against the disaster scenario.
        uint128 secondTotal;
    }

    struct SessionInfo {
        uint64 validUntil;
        uint192 maxNotionalPerOrder;
    }

    struct InterestItem {
        address account;
        uint256 symbolId;
        // Positive: the client pays. Negative: the client receives.
        int256 amount;
    }

    /// @notice What stands between a lock and its fill, for one account in one symbol.
    struct StandingLock {
        // The hash of the lock as the desk signer and the risk signer signed it. A release names it.
        bytes32 lockHash;
        // What was moved out of the account's free collateral for the fill. Nothing for a lock that reduces.
        uint96 margin;
        // What it holds of its side's budget, and for the index and the currency pair the weight it holds on
        // its side.
        uint96 usage;
        uint64 units;
        // The notional it counts as open, and what it holds of a stock's second cap.
        uint96 notional;
        uint64 secondUsage;
        // A fill settles until this time. After it anyone may release the lock.
        uint40 deadline;
        // Whether the order opens or adds to a position, and on which side.
        bool opens;
        bool isLong;
        // For an order that reduces: the most profit its fill can pay, counted against the hour's ceiling
        // on what desk capital may become clients', and the entry of that count.
        uint128 credit;
        uint64 creditSlot;
    }

    /// @dev The clients' net position in a symbol after its last change on a day.
    struct NetAt {
        uint32 day;
        int224 net;
    }

    /// @dev Who reduces a position: the client with an order, the desk by force, or the client through the
    /// escape hatch.
    enum Reduction {
        Client,
        Forced,
        Escape
    }

    /// @dev The two prices a stock position is counted against: where its side loses in the single-symbol
    /// scenario, and where it loses in the disaster scenario.
    struct Against {
        uint256 single;
        uint256 disaster;
    }

    /// @dev What is counted of a stock position, kept in memory to spare the stack.
    struct Counted {
        bool isLong;
        uint256 size;
        uint256 entry;
        uint256 margin;
    }

    /// @dev Working values of an opening fill, kept in memory to spare the stack.
    struct Opening {
        uint256 held;
        uint256 notional;
        uint256 margin;
        uint256 size;
        uint256 entry;
        uint256 totalMargin;
        uint256 totalNotional;
        uint256 required;
    }

    /// @dev Working values of a reducing fill.
    struct Closing {
        uint256 held;
        uint256 margin;
        uint256 notional;
        int256 pnl;
        uint256 fee;
        uint256 badDebt;
        uint256 fromInsurance;
    }

    // ------------------------------------------------------------------ events

    event Filled(
        bytes32 indexed orderHash,
        address indexed trader,
        uint256 indexed symbolId,
        bool isBuy,
        uint256 size,
        uint256 price,
        uint256 fxRate,
        uint8 path,
        bytes32 hedgeRef,
        bytes32 originId,
        int256 realizedPnl
    );
    event ForceReduced(
        address indexed account,
        uint256 indexed symbolId,
        uint256 size,
        uint256 price,
        uint256 fxRate,
        bytes32 hedgeRef,
        int256 realizedPnl,
        uint256 fee
    );
    event TakenOver(
        address indexed account,
        uint256 indexed symbolId,
        int256 size,
        uint256 limitPrice,
        uint256 marginLost,
        uint256 badDebt
    );
    event TakeoverSettled(
        uint256 indexed symbolId, bool isLong, uint256 size, uint256 price, uint256 fxRate, bytes32 hedgeRef, int256 pnl
    );
    event BadDebt(
        uint256 indexed symbolId, address indexed account, uint256 amount, uint256 paidByInsurance, uint256 paidByDesk
    );
    /// @notice A side was held against its caps: what it uses of its budget, and what each of its positions
    /// may be reduced by if it stands over a cap, in basis points of its size. For a stock this is the end
    /// of the side's count.
    event SideCounted(uint256 indexed symbolId, bool isLong, uint256 number, uint256 used, uint256 giveUpBps);
    event CloseRequested(address indexed account, uint256 indexed symbolId);
    event CloseRequestTakenBack(address indexed account, uint256 indexed symbolId);
    /// @dev `size` is the position that left, in units, positive for a long. No signature of the desk goes
    /// with an exit through the hatch, so this event is how the desk's own books learn of it.
    event EscapeClosed(
        address indexed account, uint256 indexed symbolId, int256 size, uint256 mark, uint256 fxMark, int256 pnl
    );
    event MarginAdded(address indexed account, uint256 indexed symbolId, uint256 amount);
    event InterestCharged(
        uint256 indexed day, address indexed account, uint256 indexed symbolId, int256 amount, uint256 fromMargin
    );
    event SessionRegistered(
        address indexed trader, address indexed key, uint256 validUntil, uint256 maxNotionalPerOrder
    );
    event SessionRevoked(address indexed trader, address indexed key);
    event OrderLocked(
        bytes32 indexed orderHash,
        address indexed trader,
        uint256 indexed symbolId,
        bytes32 lockHash,
        uint256 size,
        uint256 margin,
        uint256 deadline
    );
    /// @dev A lock ended without a fill. A lock that a fill ends shows as `Filled`, with the order's hash.
    event LockReleased(address indexed trader, uint256 indexed symbolId, bytes32 lockHash, uint256 margin);
    /// @notice The desk locked a reduction: up to `size` units, at `price` or worse for the client, until
    /// `deadline`. That is the deadline of the lock's fill, or the block's time and the longest a fill may
    /// take to settle, whichever is earlier. `kind` is 0 for a reduction by force, 1 for one for the budget
    /// and 2 for a close on the owner's request.
    event ReductionLocked(
        address indexed account, uint256 indexed symbolId, uint256 size, uint256 price, uint256 deadline, uint8 kind
    );

    // ------------------------------------------------------------------ errors

    error IsPaused();
    error BadWiring();
    error WithdrawDelayTooShort();

    error BadClientSignature();
    error BadDeskSignature();
    error BadRiskSignature();
    error FillOfAnotherOrder();
    error AlreadyUsed();
    error FillExceedsOrder();
    error WorseThanWorstPrice();
    error PriceOutsideBand();
    error FxOutsideBand();
    error FxRateIsNotThePrice();
    error OrderExpired();
    error FillExpired();
    error SettleWindowTooLong();
    error SessionCapExceeded();
    error MarginInsufficient(uint256 required, uint256 posted);

    error ReduceOnly();
    error ExceedsPosition();
    error NoPosition();
    error SymbolNotOpen();
    error SymbolFrozen();
    error OutsideDaySession();
    error BandNotCurrent();
    error AttestationLate();
    error HatchShut();
    error NoCloseRequest();
    error CloseRequestStands();
    error BudgetFull(uint256 budget, uint256 wouldUse);
    error AccountShareExceeded(uint256 allowed, uint256 wouldUse);
    error GlobalCapExceeded();
    error PerSecondCapExceeded();

    error NoHedge();
    error NotReducible();
    error NotLocked();
    error WrongSide();
    error NotAtLimitPrice();
    error NotWholePosition();
    error EquityLeft();

    error DayNotStarted();
    error RequestExpired();
    error SessionKeyUsed();
    error SessionExpired();
    error InterestTooLarge();
    error OrderValidTooLong();
    error LockStands();
    error NoLock();
    error LockExpired();
    error LockNotExpired();
    error OutsideLock();
    error CountNotComplete();
    error CountBehindThePrice();
    error WideSideOfAFourTimesDay();
    error SideFull();
    error SecondCapFull(uint256 cap, uint256 wouldUse);
    error BelowLeastMargin();
    error NotOverBudget();
    error TakeoverBookFirst();
    error AlreadyReducedInThisCount();
    error MoreThanItsShare();
    error NotNearTheCountedClose();
}

/// @notice Everything the settlement contract keeps.
/// @dev One struct, so that the libraries the contract is linked with can be handed all of it.
struct Book {
    mapping(address account => mapping(uint256 symbolId => IDeskBook.Position)) positions;
    mapping(uint256 symbolId => IDeskBook.TakeoverBook[2]) takeovers;
    // The sum of all client positions in a symbol, in units. Positive is net long.
    mapping(uint256 symbolId => int256) clientNet;
    // The clients' net of each symbol, one entry for each day on which it changed, in order.
    mapping(uint256 symbolId => IDeskBook.NetAt[]) netHistory;
    // Budget in use per symbol and side: index 0 is long, 1 is short. Takeover books count.
    // A guard at entry: each part of a position adds what it would cost when it is opened, and that
    // figure is not marked again when the day rolls. The risk kernel keeps the exact figure.
    mapping(uint256 symbolId => uint256[2]) budgetUsed;
    // Notional open over all symbols, at entry prices. Takeover books count.
    uint256 openNotional;
    // The second `secondNotional` belongs to, and the notional of client fills in that second.
    uint256 secondStamp;
    uint256 secondNotional;
    // How much of each order has been filled.
    mapping(bytes32 orderHash => uint256) orderFilled;
    // Signed fills and signed client requests that were already used.
    mapping(bytes32 digest => bool) used;
    mapping(address trader => mapping(address key => IDeskBook.SessionInfo)) sessions;
    // Session keys that were registered once. A key cannot be registered twice.
    mapping(address trader => mapping(address key => bool)) sessionKeyUsed;
    // The lock that stands on an account in a symbol: one at a time.
    mapping(address account => mapping(uint256 symbolId => IDeskBook.StandingLock)) locks;
    // The two sides of each stock: index 0 is long, 1 is short.
    mapping(uint256 symbolId => IDeskBook.Side[2]) sides;
    // The weight of each side of the index and the currency pair, with what locks hold: its units, and for
    // the long side of the pair its yen.
    mapping(uint256 symbolId => uint256[2]) sideSize;
    // What a reduction that the desk has locked on an account in a symbol holds until its fill.
    mapping(address account => mapping(uint256 symbolId => IDeskBook.ReductionHold)) reductionHolds;
}

/// @notice What a library needs of the settlement contract's own constants: the contracts it was deployed
/// with, and how the limits contract counts time.
struct Wiring {
    IMarginVault vault;
    IReconAttestor recon;
    IDeskLimits limits;
    uint256 maxSettleDelay;
    uint256 orderValidity;
    uint256 epoch;
    uint256 daySeconds;
}

/// @notice What both of the settlement contract's libraries do to its state.
/// @dev Internal functions: each library that uses one carries its own copy.
library BookOps {
    using SafeCast for uint256;
    using SafeCast for int256;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant LONG = 0;
    uint256 internal constant SHORT = 1;
    /// @dev The unit in which a position keeps how far beyond its side's prices it was counted: a hundredth
    /// of a yen, as prices are in ten-thousandths of one.
    uint256 internal constant BEYOND_UNIT = 100;

    // ------------------------------------------------------------------ the count of a stock's sides

    /// @dev Takes up from the limits contract which sides of a stock have to be counted again. A side whose
    /// count starts anew has its totals set to nothing, and its positions are added again one by one, by
    /// `recount` and by everything that touches a position. Until all are, nothing opens on the side.
    function sync(Book storage book, Terms memory t, uint256 symbolId) internal {
        if (t.kind != Kind.Stock) return;
        _sync(book, symbolId, LONG, t.sinceLong);
        _sync(book, symbolId, SHORT, t.sinceShort);
    }

    function _sync(Book storage book, uint256 symbolId, uint256 which, uint256 since) private {
        IDeskBook.Side storage side = book.sides[symbolId][which];
        if (side.since == since) return;
        side.since = since.toUint32();
        side.counted = 0;
        side.giveUpBps = 0;
        side.secondTotal = 0;
        book.budgetUsed[symbolId][which] = 0;
    }

    /// @dev Whether figures of count `number` are in the totals of a side that counts from `since`.
    function _carried(uint256 number, uint256 since) private pure returns (bool) {
        return number != 0 && number >= since;
    }

    /// @dev What a stock position uses of its side's budget and of its side's second cap: its loss from the
    /// entry price to the scenario price where it loses, with the cost of closing there, beyond its margin.
    /// Once against the single-symbol scenario and once against the disaster scenario.
    ///
    /// Each side is held against its own two prices and against nothing else, so that a side whose prices
    /// have not become worse keeps figures that are at least what a new count would give it.
    function figures(
        Terms memory t,
        bool isLong,
        uint256 size,
        uint256 entry,
        uint256 margin,
        IDeskBook.Against memory a
    ) internal pure returns (uint256 first, uint256 second) {
        IDeskBook.Counted memory q = IDeskBook.Counted(isLong, size, entry, margin);
        first = _lossAt(t, q, a.single);
        second = _lossAt(t, q, a.disaster);
    }

    function _lossAt(Terms memory t, IDeskBook.Counted memory q, uint256 price) private pure returns (uint256) {
        return DeskMath.stockCount(q.isLong, q.size, q.entry, q.margin, price, price, t.fxCount, t.closingBps);
    }

    /// @dev The prices that the count of the moment holds a side of a stock against.
    function against(Terms memory t, bool isLong) internal pure returns (IDeskBook.Against memory a) {
        (a.single, a.disaster) = isLong ? (t.countLow, t.disasterLow) : (t.countHigh, t.disasterHigh);
    }

    /// @dev The prices that a stock position on a side is counted against in the count of the moment: its
    /// side's, or the worse ones that it was counted against already. A fill counted against the scenario
    /// from its own price stays counted so until its side's own scenario prices change, whatever else counts
    /// it again: margin added, a part closed, interest, or a count that a fall of the pair's rate starts.
    function againstOf(Terms memory t, IDeskBook.Position storage position, bool isLong)
        internal
        view
        returns (IDeskBook.Against memory a)
    {
        a = against(t, isLong);
        if (!position.countedBeyond) return a;
        if (!_carried(position.countNumber, isLong ? t.ownSinceLong : t.ownSinceShort)) return a;
        return
            beyond(
                a, isLong, uint256(position.singleBeyond) * BEYOND_UNIT, uint256(position.disasterBeyond) * BEYOND_UNIT
            );
    }

    /// @dev `a`, moved toward a loss of the side by the two amounts: down for a long, up for a short.
    function beyond(IDeskBook.Against memory a, bool isLong, uint256 single, uint256 disaster)
        internal
        pure
        returns (IDeskBook.Against memory moved)
    {
        if (isLong) {
            moved.single = Math.saturatingSub(a.single, single);
            moved.disaster = Math.saturatingSub(a.disaster, disaster);
        } else {
            moved.single = a.single + single;
            moved.disaster = a.disaster + disaster;
        }
    }

    /// @dev For each of the two prices, the one of `a` and `b` where a position of the side loses more.
    function worse(IDeskBook.Against memory a, IDeskBook.Against memory b, bool isLong)
        internal
        pure
        returns (IDeskBook.Against memory w)
    {
        (w.single, w.disaster) = isLong
            ? (Math.min(a.single, b.single), Math.min(a.disaster, b.disaster))
            : (Math.max(a.single, b.single), Math.max(a.disaster, b.disaster));
    }

    /// @dev Counts a stock position against `a`, and carries the difference into its side's totals. A
    /// position that the side's count had not reached yet is one more that is counted. How far `a` lies
    /// beyond its side's prices is written down with the figures, for whatever counts it again in this count.
    function count(
        Book storage book,
        Terms memory t,
        uint256 symbolId,
        IDeskBook.Position storage position,
        IDeskBook.Against memory a
    ) internal {
        _count(book, t, symbolId, position, a, against(t, position.size > 0), position.countedBeyond);
    }

    /// @param own The side's own prices, which `a` is at or beyond.
    /// @param wasBeyond Whether the position was counted beyond them before, as it says now.
    function _count(
        Book storage book,
        Terms memory t,
        uint256 symbolId,
        IDeskBook.Position storage position,
        IDeskBook.Against memory a,
        IDeskBook.Against memory own,
        bool wasBeyond
    ) private {
        bool isLong = position.size > 0;
        uint256 which = isLong ? LONG : SHORT;
        IDeskBook.Side storage side = book.sides[symbolId][which];
        (uint256 first, uint256 second) =
            figures(t, isLong, abs(position.size), position.entryPrice, position.margin, a);
        uint256 total = book.budgetUsed[symbolId][which];
        uint256 secondTotal = side.secondTotal;
        if (_carried(position.countNumber, side.since)) {
            total -= position.usage;
            secondTotal -= position.secondUsage;
        } else {
            side.counted += 1;
            position.budgetReduced = false;
        }
        book.budgetUsed[symbolId][which] = total + first;
        side.secondTotal = (secondTotal + second).toUint128();
        position.usage = first.toUint64();
        position.secondUsage = second.toUint64();
        position.countNumber = t.countNumber.toUint32();
        bool past = a.single != own.single || a.disaster != own.disaster;
        if (past) {
            position.singleBeyond = _distance(own.single, a.single);
            position.disasterBeyond = _distance(own.disaster, a.disaster);
        }
        if (past != wasBeyond) position.countedBeyond = past;
    }

    /// @dev How far apart two prices lie, in the unit the position's word keeps it in, rounded up: counted
    /// again, the position is counted for that much and never for less.
    function _distance(uint256 a, uint256 b) private pure returns (uint32) {
        uint256 d = a > b ? a - b : b - a;
        return ((d + BEYOND_UNIT - 1) / BEYOND_UNIT).toUint32();
    }

    /// @dev Counts a stock position against the prices of the count of the moment, held to the worse prices
    /// it was counted against already while its side's own scenario prices are the same.
    function recount(Book storage book, Terms memory t, uint256 symbolId, IDeskBook.Position storage position)
        internal
    {
        bool isLong = position.size > 0;
        IDeskBook.Against memory own = against(t, isLong);
        IDeskBook.Against memory a = own;
        bool wasBeyond = position.countedBeyond;
        if (wasBeyond && _carried(position.countNumber, isLong ? t.ownSinceLong : t.ownSinceShort)) {
            a = beyond(
                own,
                isLong,
                uint256(position.singleBeyond) * BEYOND_UNIT,
                uint256(position.disasterBeyond) * BEYOND_UNIT
            );
        }
        _count(book, t, symbolId, position, a, own, wasBeyond);
    }

    /// @dev Takes a stock position that is about to go out of its side: its figures, if the totals carry
    /// them, and its place.
    function uncount(Book storage book, uint256 symbolId, IDeskBook.Position storage position) internal {
        uint256 which = position.size > 0 ? LONG : SHORT;
        IDeskBook.Side storage side = book.sides[symbolId][which];
        if (_carried(position.countNumber, side.since)) {
            book.budgetUsed[symbolId][which] -= position.usage;
            side.secondTotal -= position.secondUsage;
            side.counted -= 1;
        }
        side.positions -= 1;
    }

    /// @dev Counts a side's takeover book: a position of the desk's own, with nothing behind it, at the
    /// price it was taken over at.
    function countBook(Book storage book, Terms memory t, uint256 symbolId, bool isLong) internal {
        uint256 which = isLong ? LONG : SHORT;
        IDeskBook.TakeoverBook storage taken = book.takeovers[symbolId][which];
        IDeskBook.Side storage side = book.sides[symbolId][which];
        (uint256 first, uint256 second) = _ofTheBook(t, isLong, taken);
        uint256 total = book.budgetUsed[symbolId][which] + first;
        uint256 secondTotal = side.secondTotal + second;
        if (_carried(taken.countNumber, side.since)) {
            total -= taken.usage;
            secondTotal -= taken.secondUsage;
        }
        book.budgetUsed[symbolId][which] = total;
        side.secondTotal = secondTotal.toUint128();
        taken.usage = first.toUint64();
        taken.secondUsage = second.toUint64();
        taken.countNumber = t.countNumber.toUint32();
    }

    function _ofTheBook(Terms memory t, bool isLong, IDeskBook.TakeoverBook storage taken)
        private
        view
        returns (uint256 first, uint256 second)
    {
        if (taken.size == 0) return (0, 0);
        return figures(t, isLong, taken.size, taken.mark, 0, against(t, isLong));
    }

    /// @dev Whether every position of a side, and its takeover book, carries the side's count.
    function complete(Book storage book, uint256 symbolId, uint256 which) internal view returns (bool) {
        IDeskBook.Side storage side = book.sides[symbolId][which];
        if (side.counted != side.positions) return false;
        IDeskBook.TakeoverBook storage taken = book.takeovers[symbolId][which];
        return taken.size == 0 || _carried(taken.countNumber, side.since);
    }

    /// @dev A stock side's use of its budget and of its second cap, with what the locks that stand hold.
    function used(Book storage book, uint256 symbolId, uint256 which)
        internal
        view
        returns (uint256 first, uint256 second)
    {
        IDeskBook.Side storage side = book.sides[symbolId][which];
        first = book.budgetUsed[symbolId][which] + side.lockedFirst;
        second = uint256(side.secondTotal) + side.lockedSecond;
    }

    /// @dev A side's use of its budget and of its second cap, for every kind of symbol. The index and the
    /// currency pair have no second cap.
    function usedOf(Book storage book, Terms memory t, uint256 symbolId, uint256 which)
        internal
        view
        returns (uint256 first, uint256 second)
    {
        if (t.kind == Kind.Stock) return used(book, symbolId, which);
        first = rateUsage(t, which == LONG, book.sideSize[symbolId][which]);
    }

    /// @dev By how much a side stands over its budget or its second cap, whichever is more, in basis points
    /// of what it uses, rounded up. Nothing if it stands inside both.
    function overBps(Book storage book, Terms memory t, uint256 symbolId, uint256 which)
        internal
        view
        returns (uint256 over)
    {
        (uint256 first, uint256 second) = usedOf(book, t, symbolId, which);
        if (first > t.budget) over = ((first - t.budget) * BPS + first - 1) / first;
        if (t.kind == Kind.Stock && second > t.secondBudget) {
            uint256 ofTheSecond = ((second - t.secondBudget) * BPS + second - 1) / second;
            if (ofTheSecond > over) over = ofTheSecond;
        }
    }

    /// @dev What a position of the index or the currency pair adds to its side: its units. For a long in the
    /// currency pair: its yen, the units times the entry price.
    ///
    /// A long in the pair holds dollars and owes yen, and the yen it owes do not change with the rate. What
    /// they are worth in dollars does: after a fall it is more than the dollars the position was opened
    /// for, and that, not the dollars, is what a further fall is paid on.
    function weight(Terms memory t, bool isLong, uint256 size, uint256 entry) internal pure returns (uint256) {
        return t.isCurrencyPair && isLong ? size * entry : size;
    }

    /// @dev What a side of the index or the currency pair uses of its budget: its notional times the
    /// scenario move and the allowance for closing, less the maintenance rate, whatever margin is posted. A
    /// position may lose down to maintenance before the desk may reduce it, so only the maintenance margin
    /// can be counted on when the scenario comes. It is a straight line in the side's weight, so nothing is
    /// counted position by position.
    ///
    /// The index: the notional of its units at the price the limits contract keeps for it.
    ///
    /// A short in the currency pair: its dollars, at every price.
    ///
    /// A long in the currency pair: what its yen are worth at the rate the limits contract keeps. Its loss
    /// is paid in dollars at the rate after the fall, so the scenario rate is `s / (1 - s)`. Maintenance
    /// is measured on the same notional (`isReducible`), and with that this count is exact: a long that
    /// may not be reduced costs no more than this when the rate falls by the scenario move.
    function rateUsage(Terms memory t, bool isLong, uint256 weight_) internal pure returns (uint256) {
        if (weight_ == 0) return 0;
        uint256 scenarioBps = t.scenarioBps;
        uint256 notional_;
        if (!t.isCurrencyPair) {
            notional_ = DeskMath.notional(weight_, t.countBase, t.fxCount);
        } else if (isLong) {
            notional_ = DeskMath.toUsdUp(weight_, t.fxCount);
            scenarioBps = DeskMath.pairLongScenarioBps(scenarioBps);
        } else {
            notional_ = weight_ * DeskMath.USD;
        }
        return DeskMath.usageByRate(notional_, scenarioBps + t.closingBps, t.mmBps);
    }

    // ------------------------------------------------------------------ reducing a position

    /// @dev Reduces a position by `size` units at `price`. The notional is released in proportion, and the
    /// position's use of its side's budget is counted anew for what is left.
    ///
    /// When the client reduces, margin is released in proportion too, and the loss of the closed part is
    /// paid from the margin of the closed part, and no more.
    ///
    /// When the desk reduces by force, the margin stays with what is left of the position: only the loss
    /// and the fee leave it. That is what brings an under-margined position back inside the rule.
    ///
    /// In the escape hatch a loss stops at the margin. What lies beyond it is the desk's and is not booked
    /// as bad debt, so the insurance fund pays nothing at a price that only the attestor gave.
    function reduce(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        Fill memory fill,
        uint256 feeBps,
        IDeskBook.Reduction how
    ) internal returns (IDeskBook.Closing memory c) {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        c.held = abs(position.size);
        // A fill never takes a position through zero. A flip is two fills: a close and an open.
        if (fill.size == 0 || fill.size > c.held) revert IDeskBook.ExceedsPosition();
        bool isLong = position.size > 0;
        c.pnl = DeskMath.pnl(isLong, fill.size, position.entryPrice, fill.price, fill.fxRate);
        // Rounded up, like everything a position owes.
        if (feeBps != 0) c.fee = DeskMath.share(DeskMath.notional(fill.size, fill.price, fill.fxRate), feeBps);
        _take(book, w, t, account, symbolId, fill.size, how, c);

        (c.badDebt, c.fromInsurance, c.fee) = w.vault.release(account, c.margin, c.pnl, c.fee);
        if (c.badDebt != 0) {
            emit IDeskBook.BadDebt(symbolId, account, c.badDebt, c.fromInsurance, c.badDebt - c.fromInsurance);
        }
    }

    /// @dev Takes `size` units out of a position and out of the books: the notional, the margin that goes
    /// with them, the clients' net, and the position's place in its side's count.
    function _take(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        uint256 size,
        IDeskBook.Reduction how,
        IDeskBook.Closing memory c
    ) private {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        bool isLong = position.size > 0;
        bool whole = size == c.held;
        c.notional = whole ? position.notional : (uint256(position.notional) * size) / c.held;
        if (whole) c.margin = position.margin;
        else if (how == IDeskBook.Reduction.Forced) c.margin = lossAndFee(position.margin, c.pnl, c.fee);
        else c.margin = (uint256(position.margin) * size) / c.held;
        if (how == IDeskBook.Reduction.Escape && c.pnl < -c.margin.toInt256()) c.pnl = -c.margin.toInt256();

        book.openNotional -= c.notional;
        moveNet(book, w, symbolId, isLong ? -size.toInt256() : size.toInt256());
        sync(book, t, symbolId);
        if (t.kind != Kind.Stock) {
            book.sideSize[symbolId][isLong ? LONG : SHORT] -= weight(t, isLong, size, position.entryPrice);
        }
        if (whole) {
            if (t.kind == Kind.Stock) uncount(book, symbolId, position);
            delete book.positions[account][symbolId];
            endHold(book, w, account, symbolId);
            return;
        }
        position.size = (isLong ? (c.held - size).toInt256() : -(c.held - size).toInt256()).toInt128();
        position.margin -= c.margin.toUint80();
        position.notional -= c.notional.toUint64();
        if (t.kind == Kind.Stock) recount(book, t, symbolId, position);
    }

    /// @dev What a loss and a fee take out of a position's margin: both, as far as the margin reaches.
    function lossAndFee(uint256 margin, int256 pnl, uint256 fee) internal pure returns (uint256 taken) {
        taken = fee + (pnl < 0 ? (-pnl).toUint256() : 0);
        if (taken > margin) taken = margin;
    }

    // ------------------------------------------------------------------ locks

    /// @dev Ends the lock that stands on an account in a symbol, if one does, without a fill. The margin goes
    /// back to the account's free collateral, and the room, the place and the notional the lock held are
    /// given back. The order stays spent by the lock's size: a lock is not made again without a new order.
    function endLock(Book storage book, Wiring memory w, address account, uint256 symbolId) internal {
        IDeskBook.StandingLock memory standing = book.locks[account][symbolId];
        if (standing.lockHash == bytes32(0)) return;
        delete book.locks[account][symbolId];
        if (standing.opens) {
            uint256 which = standing.isLong ? LONG : SHORT;
            if (standing.units != 0) {
                book.sideSize[symbolId][which] -= standing.units;
            } else {
                IDeskBook.Side storage side = book.sides[symbolId][which];
                side.lockedFirst -= standing.usage;
                side.lockedSecond -= standing.secondUsage;
                // A lock that was to open a position held a place for it.
                if (book.positions[account][symbolId].size == 0) side.lockedSlots -= 1;
            }
            book.openNotional -= standing.notional;
            w.vault.unlock(account, standing.margin);
        }
        if (standing.credit != 0) w.vault.giveBackCredit(standing.creditSlot, standing.credit);
        emit IDeskBook.LockReleased(account, symbolId, standing.lockHash, standing.margin);
    }

    /// @dev Ends what a locked reduction holds, if anything stands: its fill came, the desk locked a
    /// reduction again, or the position is gone. What it held of the hour's ceiling is given back. A lock
    /// whose time ran out and that nothing touched keeps its share of the ceiling until it leaves the hour.
    function endHold(Book storage book, Wiring memory w, address account, uint256 symbolId) internal {
        IDeskBook.ReductionHold memory hold = book.reductionHolds[account][symbolId];
        if (hold.price == 0) return;
        delete book.reductionHolds[account][symbolId];
        if (hold.credit != 0) w.vault.giveBackCredit(hold.creditSlot, hold.credit);
    }

    /// @dev Makes way for what changes a position by the client's own doing: a fill in one step, a new
    /// lock, the escape hatch. While a lock stands, the position changes through that lock only, so that
    /// nothing reaches the fill the desk has hedged. A lock whose time is over is ended here.
    function clearLock(Book storage book, Wiring memory w, address account, uint256 symbolId) internal {
        IDeskBook.StandingLock storage standing = book.locks[account][symbolId];
        if (standing.lockHash == bytes32(0)) return;
        if (block.timestamp <= standing.deadline) revert IDeskBook.LockStands();
        endLock(book, w, account, symbolId);
    }

    // ------------------------------------------------------------------ shared rules

    /// @dev Changes the clients' net of a symbol, and writes down what it is on this day. The statement of
    /// a day is held against the net as it stood when that day ended, so that no fill of a later day can
    /// keep a statement out.
    function moveNet(Book storage book, Wiring memory w, uint256 symbolId, int256 change) internal {
        int256 net = book.clientNet[symbolId] + change;
        book.clientNet[symbolId] = net;
        IDeskBook.NetAt[] storage history = book.netHistory[symbolId];
        uint256 today = (block.timestamp - w.epoch) / w.daySeconds;
        uint256 length = history.length;
        if (length != 0 && history[length - 1].day == today) history[length - 1].net = net.toInt224();
        else history.push(IDeskBook.NetAt(today.toUint32(), net.toInt224()));
    }

    /// @dev The margin rule. For every symbol: the initial margin rate on the notional, and no less than
    /// the least margin a position carries. For a stock also: enough to keep the bankruptcy price outside
    /// the band.
    function requiredMargin(Terms memory t, bool isLong, uint256 size, uint256 entry, uint256 notional)
        internal
        pure
        returns (uint256 required)
    {
        required = DeskMath.share(notional, t.imBps);
        if (t.kind == Kind.Stock) {
            uint256 byBand = bandMargin(t, isLong, size, entry);
            if (byBand > required) required = byBand;
        }
        if (required < t.minMargin) required = t.minMargin;
    }

    /// @dev The margin with which a stock position cannot go bankrupt inside today's band, nor inside
    /// tomorrow's if that was announced: the loss from its entry to the far end of the band, converted at the
    /// lowest FX rate the FX band allows.
    function bandMargin(Terms memory t, bool isLong, uint256 size, uint256 entry)
        internal
        pure
        returns (uint256 margin)
    {
        margin = DeskMath.adverseLoss(isLong, size, entry, t.low, t.high, t.fxFloor);
        if (t.nextHigh != 0) {
            uint256 next = DeskMath.adverseLoss(isLong, size, entry, t.nextLow, t.nextHigh, t.fxFloor);
            if (next > margin) margin = next;
        }
    }

    /// @dev Whether a position may be force-reduced at this price and FX rate.
    function isReducible(Terms memory t, IDeskBook.Position storage position, uint256 price, uint256 fxRate)
        internal
        view
        returns (bool)
    {
        uint256 size = abs(position.size);
        if (size == 0) return false;
        bool isLong = position.size > 0;
        if (t.kind == Kind.Stock && position.margin < bandMargin(t, isLong, size, position.entryPrice)) return true;
        if (t.mmBps == 0) return false;
        int256 equity =
            uint256(position.margin).toInt256() + DeskMath.pnl(isLong, size, position.entryPrice, price, fxRate);
        // Maintenance is measured on what the position is worth at this price. For a long in the currency
        // pair that is what the yen it owes are worth: its units at its entry price, at this rate.
        uint256 worth = t.isCurrencyPair && isLong
            ? DeskMath.notional(size, position.entryPrice, price)
            : DeskMath.notional(size, price, fxRate);
        return equity < ((worth * t.mmBps) / BPS).toInt256();
    }

    function requireInTime(Wiring memory w, Fill calldata fill) internal view {
        if (block.timestamp > fill.deadline) revert IDeskBook.FillExpired();
        if (fill.deadline < fill.issuedAt || fill.deadline - fill.issuedAt > w.maxSettleDelay) {
            revert IDeskBook.SettleWindowTooLong();
        }
    }

    function requireInBands(Terms memory t, uint256 price, uint256 fxRate) internal pure {
        if (price < t.low || price > t.high) revert IDeskBook.PriceOutsideBand();
        if (fxRate < t.fxLow || fxRate > t.fxHigh) revert IDeskBook.FxOutsideBand();
        // For the currency pair the two are one number: its profit and loss converts at its own price.
        if (t.isCurrencyPair && price != fxRate) revert IDeskBook.FxRateIsNotThePrice();
    }

    function abs(int256 value) internal pure returns (uint256) {
        return value < 0 ? (-value).toUint256() : value.toUint256();
    }
}
