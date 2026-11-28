// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Book, BookOps, IDeskBook, Wiring} from "./DeskBook.sol";
import {DeskMath} from "./DeskMath.sol";
import {Fill, Kind, Order, OrderLock, State, Terms} from "./DeskTypes.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title DeskFills
/// @notice What a client's own order does to the settlement contract's state.
///
/// An order is filled in one of two ways. In one step, where the desk does not trade for it before the
/// fill: the client's authority, the margin and the fill are one transaction, and if it is refused there is
/// nothing to close. In two steps, where the desk hedges first: a lock checks the client's authority and
/// sets the margin and the budget room aside, the desk hedges, and the fill that follows needs nothing of
/// the client any more.
/// @dev A library that the settlement contract is linked with. Its functions run in that contract's
/// place, on that contract's state, after the contract has checked who signed.
library DeskFills {
    using SafeCast for uint256;
    using SafeCast for int256;

    uint256 internal constant LONG = 0;
    uint256 internal constant SHORT = 1;

    /// @dev The prices a fill under a lock may have, and the rate each end converts at.
    struct Range {
        uint256 low;
        uint256 high;
        uint256 fxAtLow;
        uint256 fxAtHigh;
    }

    // ------------------------------------------------------------------ one step

    /// @notice Books one fill of a client's order. The settlement contract has checked the three signatures.
    /// @dev The checks run in this order: the client's worst price; the price band and the FX band; expiry;
    /// margin. The guards on state, budget and caps run with the last.
    function settle(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        Order calldata order,
        Fill calldata fill,
        bytes32 orderHash,
        uint256 notionalCap
    ) external {
        BookOps.clearLock(book, w, order.trader, order.symbolId);
        BookOps.sync(book, t, order.symbolId);
        _spend(book, orderHash, order.size, fill.size);

        // 3. No worse than the client's worst price.
        if (order.isBuy ? fill.price > order.worstPrice : fill.price < order.worstPrice) {
            revert IDeskBook.WorseThanWorstPrice();
        }

        // 4. Inside the symbol's band and the FX band.
        BookOps.requireInBands(t, fill.price, fill.fxRate);

        // 5. In time.
        if (fill.issuedAt > order.expiry) revert IDeskBook.OrderExpired();
        BookOps.requireInTime(w, fill);

        // A session key signs orders up to its cap.
        if (DeskMath.notional(order.size, fill.price, fill.fxRate) > notionalCap) {
            revert IDeskBook.SessionCapExceeded();
        }
        _countSecond(book, t.perSecondNotionalCap, DeskMath.notional(fill.size, fill.price, fill.fxRate));

        // 6. Margin, with the guards on state, budget and caps.
        int256 realizedPnl = _apply(book, w, t, order, fill, orderHash);
        _emitFilled(order, fill, orderHash, realizedPnl);
    }

    function _apply(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        Order calldata order,
        Fill calldata fill,
        bytes32 orderHash
    ) private returns (int256 realizedPnl) {
        IDeskBook.Position storage position = book.positions[order.trader][order.symbolId];
        if (position.size == 0 || (position.size > 0) == order.isBuy) {
            if (order.reduceOnly) revert IDeskBook.ReduceOnly();
            _open(book, w, t, position, order, fill);
            return 0;
        }
        if (t.state == State.Frozen) revert IDeskBook.SymbolFrozen();
        realizedPnl = _reduce(book, w, t, order, fill);
        // A client's own order leaves no position with less than the least margin: it closes the position,
        // or what it leaves is large enough. An order that closes the whole position may be filled in parts:
        // what stands between two of them is on its way out.
        if (position.size == 0 || position.margin >= t.minMargin) return realizedPnl;
        if (order.size - book.orderFilled[orderHash] < BookOps.abs(position.size)) {
            revert IDeskBook.BelowLeastMargin();
        }
    }

    /// @dev Opens or increases a position. This is where the margin rule and the budget are enforced.
    function _open(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        IDeskBook.Position storage position,
        Order calldata order,
        Fill calldata fill
    ) private {
        _requireNoRequest(position);
        _requireOpenAllowed(w, t);
        IDeskBook.Opening memory o = _openingAt(t, position, order, fill.size, fill.price, fill.fxRate);
        uint256 which = order.isBuy ? LONG : SHORT;
        if (t.kind == Kind.Stock) {
            _requireSide(book, t, order.symbolId, order.isBuy);
            IDeskBook.Against memory a = _countAt(w, t, position, order, fill.price, true);
            (uint256 first, uint256 second) = BookOps.used(book, order.symbolId, which);
            if (o.held == 0) _takePlace(book.sides[order.symbolId][which], t);
            _write(book, w, t, position, order, fill.size, o);
            BookOps.count(book, t, order.symbolId, position, a);
            _requireRoom(book, t, order.symbolId, which, first, second, position.usage);
            _requireShareFarOut(t, order.isBuy, o, a, _fromTheBandsEnd(w, t, order.symbolId, order.isBuy));
        } else {
            uint256 total = book.sideSize[order.symbolId][which] + _added(t, position, order.isBuy, o);
            book.sideSize[order.symbolId][which] = total;
            _requireRateRoom(t, order.isBuy, total, BookOps.weight(t, order.isBuy, o.size, o.entry));
            _write(book, w, t, position, order, fill.size, o);
        }
        book.openNotional += o.notional;
        if (book.openNotional > t.globalNotionalCap) revert IDeskBook.GlobalCapExceeded();
        w.vault.lock(order.trader, o.margin);
    }

    /// @dev What a fill adds to the weight of its side of the index or the currency pair: the position's
    /// weight after it, less its weight now.
    function _added(Terms memory t, IDeskBook.Position storage position, bool isLong, IDeskBook.Opening memory o)
        private
        view
        returns (uint256)
    {
        return BookOps.weight(t, isLong, o.size, o.entry) - BookOps.weight(t, isLong, o.held, position.entryPrice);
    }

    /// @dev A position whose owner asked the desk to close it is not added to while the request stands. A
    /// request that is two simulated days old opens the escape hatch for the position, at the last mark,
    /// and a position grown behind it would leave at a mark that the price of the moment has left. To add
    /// to it, the owner takes the request back first.
    function _requireNoRequest(IDeskBook.Position storage position) private view {
        if (position.closeRequestedAt != 0) revert IDeskBook.CloseRequestStands();
    }

    /// @dev What a fill of a stock is counted against: the worse, for each of the two prices, of the
    /// scenario from its own price and the side's prices, and of what the position was counted against
    /// already while its side's own prices are the same.
    function _countAt(
        Wiring memory w,
        Terms memory t,
        IDeskBook.Position storage position,
        Order calldata order,
        uint256 price,
        bool refuse
    ) private view returns (IDeskBook.Against memory) {
        return BookOps.worse(
            _against(w, t, order.symbolId, order.isBuy, price, refuse),
            BookOps.againstOf(t, position, order.isBuy),
            order.isBuy
        );
    }

    /// @dev One account's share of a side's budget, held at entry for the whole position against the
    /// scenario from the far end of the day's band on its losing side (`_fromTheBandsEnd`), or against the prices it
    /// is counted against if those are worse. Within a day the risk signer steps the base inside the band,
    /// and the scenario from its far end is the worst that any count of that day can meet, a step of the
    /// exchange's limits included. So a position that uses nothing of the budget when it is opened uses no
    /// more than one account's share through every step of that day. What it uses on a later day, from a
    /// band of that day, is the rule for a side over its budget.
    function _requireShareFarOut(
        Terms memory t,
        bool isLong,
        IDeskBook.Opening memory o,
        IDeskBook.Against memory a,
        IDeskBook.Against memory far
    ) private pure {
        (uint256 first,) = BookOps.figures(t, isLong, o.size, o.entry, o.totalMargin, BookOps.worse(far, a, isLong));
        if (first > t.accountBudget) revert IDeskBook.AccountShareExceeded(t.accountBudget, first);
    }

    /// @dev The scenario from the far end of the day's band on a side's losing side: the lower end for a long,
    /// the upper for a short.
    function _fromTheBandsEnd(Wiring memory w, Terms memory t, uint256 symbolId, bool isLong)
        private
        view
        returns (IDeskBook.Against memory far)
    {
        (far.single, far.disaster) = w.limits.scenarioFrom(symbolId, isLong ? t.low : t.high, isLong);
    }

    /// @dev What a side of a stock must be for a position to be opened on it, or added to. Its count is
    /// complete: while positions are being counted again, the side's total is not known, and nothing opens
    /// on it. And it is not the side that loses where the limit is four times as wide today.
    function _requireSide(Book storage book, Terms memory t, uint256 symbolId, bool isLong) private view {
        if (!BookOps.complete(book, symbolId, isLong ? LONG : SHORT)) revert IDeskBook.CountNotComplete();
        if (isLong ? t.wideDown : t.wideUp) revert IDeskBook.WideSideOfAFourTimesDay();
    }

    /// @dev What a fill of a stock is counted against: for its side, the worse of the prices that side was
    /// last counted against and the prices of the scenario that starts from the fill's own price. For an
    /// increase the whole position is counted so.
    ///
    /// The older positions of the side are counted against the first of the two. Where the second is worse
    /// by more than a quarter of the limit, they are counted for less than the scenario from here would
    /// cost, and a newcomer would take room that they will need at the next announcement. That is the case
    /// when the price has moved that far since the count, and when it has passed a step of the exchange's
    /// limits. Nothing opens there before the risk kernel has had the side counted from the price of the
    /// moment.
    /// @param refuse False for a fill under a lock, which is counted and not refused.
    function _against(Wiring memory w, Terms memory t, uint256 symbolId, bool isLong, uint256 price, bool refuse)
        private
        view
        returns (IDeskBook.Against memory a)
    {
        a = BookOps.against(t, isLong);
        if (price == t.countBase) return a;
        (uint256 single, uint256 disaster) = w.limits.scenarioFrom(symbolId, price, isLong);
        uint256 behind = isLong ? _beyond(a.single, single) : _beyond(single, a.single);
        uint256 behindToo = isLong ? _beyond(a.disaster, disaster) : _beyond(disaster, a.disaster);
        if (refuse && (behind > t.quarterLimit || behindToo > t.quarterLimit)) {
            revert IDeskBook.CountBehindThePrice();
        }
        if (behind != 0) a.single = single;
        if (behindToo != 0) a.disaster = disaster;
    }

    /// @dev How far `a` lies above `b`, and nothing if it does not.
    function _beyond(uint256 a, uint256 b) private pure returns (uint256) {
        return a > b ? a - b : 0;
    }

    /// @dev A new position takes a place on its side. A side holds as many positions as one count can take
    /// in one transaction.
    function _takePlace(IDeskBook.Side storage side, Terms memory t) private {
        uint256 positions = uint256(side.positions) + 1;
        if (positions + side.lockedSlots > t.sidePositions) revert IDeskBook.SideFull();
        side.positions = positions.toUint32();
    }

    /// @dev The two caps of a stock's side, with what the locks that stand hold, and one account's share.
    /// Each is held only if this fill added to it: a side that stands over for another reason does not
    /// refuse a fill that adds nothing.
    function _requireRoom(
        Book storage book,
        Terms memory t,
        uint256 symbolId,
        uint256 which,
        uint256 firstBefore,
        uint256 secondBefore,
        uint256 ofThePosition
    ) private view {
        (uint256 first, uint256 second) = BookOps.used(book, symbolId, which);
        if (first > firstBefore) {
            if (first > t.budget) revert IDeskBook.BudgetFull(t.budget, first);
            if (ofThePosition > t.accountBudget) {
                revert IDeskBook.AccountShareExceeded(t.accountBudget, ofThePosition);
            }
        }
        if (second > secondBefore && second > t.secondBudget) {
            revert IDeskBook.SecondCapFull(t.secondBudget, second);
        }
    }

    /// @dev The budget of a side of the index or the currency pair, and one account's share of it.
    function _requireRateRoom(Terms memory t, bool isLong, uint256 sideWeight, uint256 positionWeight) private pure {
        uint256 total = BookOps.rateUsage(t, isLong, sideWeight);
        if (total > t.budget) revert IDeskBook.BudgetFull(t.budget, total);
        uint256 ofThePosition = BookOps.rateUsage(t, isLong, positionWeight);
        if (ofThePosition > t.accountBudget) revert IDeskBook.AccountShareExceeded(t.accountBudget, ofThePosition);
    }

    // ------------------------------------------------------------------ two steps: the lock

    /// @notice Locks a part of a client's order before the desk hedges it. The settlement contract has
    /// checked the client's signature, for the last time, and the desk's two over the lock.
    /// @dev The lock decides here everything that could refuse the fill later, for every fill it allows:
    /// the order's size and time, the bands, the caps, and for an order that opens the state, the margin
    /// rule and the budget. It moves the most margin such a fill can need out of free collateral and holds
    /// the most room and notional, and a place on the side if the fill is to open a position.
    function lock(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        Order calldata order,
        OrderLock calldata l,
        bytes32 lockHash,
        uint256 notionalCap
    ) external {
        // An order is locked while it is valid, and no order is valid for longer than the desk keeps one.
        // So a lock needs an order that its client signed seconds ago.
        if (block.timestamp > order.expiry || l.issuedAt > order.expiry) revert IDeskBook.OrderExpired();
        if (order.expiry > block.timestamp + w.orderValidity) revert IDeskBook.OrderValidTooLong();
        if (block.timestamp > l.deadline) revert IDeskBook.LockExpired();
        if (l.deadline < l.issuedAt || l.deadline - l.issuedAt > w.maxSettleDelay) {
            revert IDeskBook.SettleWindowTooLong();
        }
        BookOps.clearLock(book, w, order.trader, order.symbolId);
        BookOps.sync(book, t, order.symbolId);

        // The lock spends this much of the order, whether a fill follows or not.
        _spend(book, l.orderHash, order.size, l.size);

        Range memory r = _rangeOf(t, order, l);
        BookOps.requireInBands(t, r.low, r.fxAtLow);
        BookOps.requireInBands(t, r.high, r.fxAtHigh);
        if (DeskMath.notional(order.size, r.high, r.fxAtHigh) > notionalCap) revert IDeskBook.SessionCapExceeded();
        // The cap on one second counts the lock, so that no fill under it meets a second that is full.
        _countSecond(book, t.perSecondNotionalCap, DeskMath.notional(l.size, r.high, r.fxAtHigh));

        IDeskBook.StandingLock memory standing;
        standing.lockHash = lockHash;
        standing.deadline = l.deadline.toUint40();
        IDeskBook.Position storage position = book.positions[order.trader][order.symbolId];
        if (position.size == 0 || (position.size > 0) == order.isBuy) {
            if (order.reduceOnly) revert IDeskBook.ReduceOnly();
            _lockOpening(book, w, t, position, order, l.size, r, standing);
        } else {
            if (t.state == State.Frozen) revert IDeskBook.SymbolFrozen();
            _requireLeastLeft(t, position, l.size, order.size - book.orderFilled[l.orderHash]);
            _lockReducing(w, position, order, l, r, standing);
        }
        book.locks[order.trader][order.symbolId] = standing;
        emit IDeskBook.OrderLocked(
            l.orderHash, order.trader, order.symbolId, lockHash, l.size, standing.margin, l.deadline
        );
    }

    /// @dev A lock for an order that reduces holds no margin and no room.
    ///
    /// A fill that reduces may pay a profit, and what desk capital may become clients' in an hour has a
    /// ceiling. The most this lock's fill can pay, its whole size at the lock's price, is counted against
    /// the ceiling now, before the hedge, so that the fill cannot meet a ceiling that is full. What the
    /// fill does not pay is given back.
    function _lockReducing(
        Wiring memory w,
        IDeskBook.Position storage position,
        Order calldata order,
        OrderLock calldata l,
        Range memory r,
        IDeskBook.StandingLock memory standing
    ) private {
        uint256 held = BookOps.abs(position.size);
        if (l.size > held) revert IDeskBook.ExceedsPosition();
        int256 most =
            DeskMath.pnl(position.size > 0, l.size, position.entryPrice, l.price, order.isBuy ? r.fxAtLow : r.fxAtHigh);
        if (most <= 0) return;
        standing.credit = most.toUint256().toUint128();
        standing.creditSlot = w.vault.holdCredit(standing.credit).toUint64();
    }

    /// @dev What a lock's whole size leaves of a position carries the least margin, or the rest of the order
    /// takes the rest of the position. A fill that is hedged cannot be refused for it later.
    /// @param leftOfTheOrder What is left of the order after this lock.
    function _requireLeastLeft(
        Terms memory t,
        IDeskBook.Position storage position,
        uint256 size,
        uint256 leftOfTheOrder
    ) private view {
        uint256 held = BookOps.abs(position.size);
        // A lock for more than the position is refused where the lock is made.
        if (size >= held || leftOfTheOrder >= held - size) return;
        if ((uint256(position.margin) * (held - size)) / held < t.minMargin) revert IDeskBook.BelowLeastMargin();
    }

    /// @dev A fill under a lock lies between the order's worst price and the lock's price.
    ///
    /// The currency pair's price is its FX rate, so its fill converts at its own price, wherever that is in
    /// the range. A lock on the pair names its price as its rate, and leaves no number free.
    function _rangeOf(Terms memory t, Order calldata order, OrderLock calldata l)
        private
        pure
        returns (Range memory r)
    {
        if (order.isBuy ? l.price > order.worstPrice : l.price < order.worstPrice) {
            revert IDeskBook.WorseThanWorstPrice();
        }
        (r.low, r.high) = order.isBuy ? (l.price, order.worstPrice) : (order.worstPrice, l.price);
        if (t.isCurrencyPair) {
            if (l.fxRate != l.price) revert IDeskBook.FxRateIsNotThePrice();
            (r.fxAtLow, r.fxAtHigh) = (r.low, r.high);
        } else {
            (r.fxAtLow, r.fxAtHigh) = (l.fxRate, l.fxRate);
        }
    }

    /// @dev Sets aside what an opening under the lock can need. The margin rule and the room are decided
    /// at each end of the range, for the lock's whole size: what a fill needs is a straight line in its
    /// size and in its price, so no fill between the ends needs more than the larger of the two.
    function _lockOpening(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        IDeskBook.Position storage position,
        Order calldata order,
        uint256 size,
        Range memory r,
        IDeskBook.StandingLock memory standing
    ) private {
        _requireNoRequest(position);
        _requireOpenAllowed(w, t);
        IDeskBook.Opening memory low = _openingAt(t, position, order, size, r.low, r.fxAtLow);
        IDeskBook.Opening memory high = _openingAt(t, position, order, size, r.high, r.fxAtHigh);
        standing.opens = true;
        standing.isLong = order.isBuy;
        standing.margin = Math.max(low.margin, high.margin).toUint96();
        standing.notional = Math.max(low.notional, high.notional).toUint96();
        if (t.kind == Kind.Stock) {
            _requireSide(book, t, order.symbolId, order.isBuy);
            IDeskBook.Against[2] memory ends;
            IDeskBook.Against memory most = _mostAfter(w, t, position, order, r, low, high, ends);
            _holdRoom(book, t, position, order.symbolId, standing, low.held == 0, most);
            IDeskBook.Against memory far = _fromTheBandsEnd(w, t, order.symbolId, order.isBuy);
            _requireShareFarOut(t, order.isBuy, low, ends[0], far);
            _requireShareFarOut(t, order.isBuy, high, ends[1], far);
        } else {
            // The weight the largest fill would add, at the end of the range where that is more.
            standing.units =
                Math.max(_added(t, position, order.isBuy, low), _added(t, position, order.isBuy, high)).toUint64();
            _holdWeight(book, t, position, order.symbolId, standing, low.held);
        }
        book.openNotional += standing.notional;
        if (book.openNotional > t.globalNotionalCap) revert IDeskBook.GlobalCapExceeded();
        w.vault.lock(order.trader, standing.margin);
    }

    /// @dev Holds room on a side of the index or the currency pair for a lock: the weight its largest fill
    /// would add.
    function _holdWeight(
        Book storage book,
        Terms memory t,
        IDeskBook.Position storage position,
        uint256 symbolId,
        IDeskBook.StandingLock memory standing,
        uint256 held
    ) private {
        uint256 which = standing.isLong ? LONG : SHORT;
        uint256 total = book.sideSize[symbolId][which] + standing.units;
        book.sideSize[symbolId][which] = total;
        uint256 ofThePosition = BookOps.weight(t, standing.isLong, held, position.entryPrice) + standing.units;
        _requireRateRoom(t, standing.isLong, total, ofThePosition);
    }

    /// @dev What the whole position would use of its side's two caps after the largest fill the lock
    /// allows, at the end of the range where that is more. Each end is counted as a fill there would be,
    /// against the worse of the side's count and the scenario from that price.
    ///
    /// The lock's own price is the desk's, and it is where the market is: a lock whose price lies further
    /// from the side's count than a fill may is refused, as a fill there would be. The order's worst price
    /// is the client's. It may lie across a step of the exchange's limits from a market that has not
    /// passed the step, and an order must not fail for that: that end is counted, and not refused.
    ///
    /// Between the ends the exchange's limits can step. The fill itself is counted at its own price when
    /// it settles, whatever was held for it. One account's share is held at each end against the scenario
    /// from the far end of the day's band, as for a fill there.
    /// @param ends Takes the prices each end is counted against, low first.
    /// @return most The two figures, in the places of the two prices they were counted against.
    function _mostAfter(
        Wiring memory w,
        Terms memory t,
        IDeskBook.Position storage position,
        Order calldata order,
        Range memory r,
        IDeskBook.Opening memory low,
        IDeskBook.Opening memory high,
        IDeskBook.Against[2] memory ends
    ) private view returns (IDeskBook.Against memory most) {
        // For a buyer the lock's price is the low end of the range, for a seller the high end.
        ends[0] = _countAt(w, t, position, order, r.low, order.isBuy);
        ends[1] = _countAt(w, t, position, order, r.high, !order.isBuy);
        (most.single, most.disaster) = BookOps.figures(t, order.isBuy, low.size, low.entry, low.totalMargin, ends[0]);
        (uint256 first, uint256 second) =
            BookOps.figures(t, order.isBuy, high.size, high.entry, high.totalMargin, ends[1]);
        if (first > most.single) most.single = first;
        if (second > most.disaster) most.disaster = second;
    }

    /// @dev Holds a stock side's room for a lock, beyond what the position uses now, and a place if the
    /// lock is to open a position.
    function _holdRoom(
        Book storage book,
        Terms memory t,
        IDeskBook.Position storage position,
        uint256 symbolId,
        IDeskBook.StandingLock memory standing,
        bool opensAPosition,
        IDeskBook.Against memory most
    ) private {
        uint256 which = standing.isLong ? LONG : SHORT;
        IDeskBook.Side storage side = book.sides[symbolId][which];
        (uint256 firstBefore, uint256 secondBefore) = BookOps.used(book, symbolId, which);
        standing.usage = (most.single > position.usage ? most.single - position.usage : 0).toUint96();
        standing.secondUsage =
            (most.disaster > position.secondUsage ? most.disaster - position.secondUsage : 0).toUint64();
        side.lockedFirst += standing.usage;
        side.lockedSecond += standing.secondUsage;
        if (opensAPosition) {
            if (uint256(side.positions) + side.lockedSlots + 1 > t.sidePositions) revert IDeskBook.SideFull();
            side.lockedSlots += 1;
        }
        _requireRoom(book, t, symbolId, which, firstBefore, secondBefore, most.single);
    }

    // ------------------------------------------------------------------ two steps: the fill

    /// @notice Books the fill of a locked order. The settlement contract has checked that the fill is of
    /// the lock's order and that the desk signer and the risk signer signed it.
    /// @dev Nothing of the client is looked at, and neither the symbol's state nor the budget can refuse the
    /// fill: the lock decided those, and the desk has hedged since. The fill must be inside the lock and
    /// inside the bands of this moment, and it is counted against the count of this moment.
    function settleLocked(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        Order calldata order,
        OrderLock calldata l,
        bytes32 lockHash,
        Fill calldata fill
    ) external {
        IDeskBook.StandingLock memory standing = book.locks[order.trader][order.symbolId];
        if (standing.lockHash != lockHash) revert IDeskBook.NoLock();
        if (block.timestamp > l.deadline) revert IDeskBook.LockExpired();
        BookOps.requireInTime(w, fill);
        BookOps.sync(book, t, order.symbolId);

        if (order.isBuy ? fill.price > order.worstPrice : fill.price < order.worstPrice) {
            revert IDeskBook.WorseThanWorstPrice();
        }
        bool outside = fill.size == 0 || fill.size > l.size
            || (order.isBuy ? fill.price < l.price : fill.price > l.price)
            || (!t.isCurrencyPair && fill.fxRate != l.fxRate);
        if (outside) revert IDeskBook.OutsideLock();
        BookOps.requireInBands(t, fill.price, fill.fxRate);

        delete book.locks[order.trader][order.symbolId];
        int256 realizedPnl = 0;
        if (standing.opens) {
            _openLocked(book, w, t, order, fill, standing);
        } else {
            // What the lock held of the hour's ceiling makes way for what the fill pays.
            if (standing.credit != 0) w.vault.giveBackCredit(standing.creditSlot, standing.credit);
            realizedPnl = _reduce(book, w, t, order, fill);
        }
        _emitFilled(order, fill, l.orderHash, realizedPnl);
    }

    /// @dev Opens or increases a position with what a lock set aside, and gives back what the fill did not
    /// need.
    ///
    /// The fill posts its share of margin by the order's rate. Where the whole position needs more than that
    /// at this moment, the rest comes out of what the lock holds, as far as that reaches: the lock holds
    /// the margin of its whole size at the far end of its range.
    ///
    /// The position is counted anew, against the count of this moment, in place of the room the lock held.
    /// Nothing is refused here: a side that stands over a cap for it is the budget rule's to bring back.
    function _openLocked(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        Order calldata order,
        Fill calldata fill,
        IDeskBook.StandingLock memory standing
    ) private {
        IDeskBook.Position storage position = book.positions[order.trader][order.symbolId];
        IDeskBook.Opening memory o = _opening(t, position, order, fill.size, fill.price, fill.fxRate);
        if (o.totalMargin < o.required) {
            uint256 more = Math.min(o.required - o.totalMargin, standing.margin - o.margin);
            o.margin += more;
            o.totalMargin += more;
        }
        uint256 which = order.isBuy ? LONG : SHORT;
        if (t.kind == Kind.Stock) {
            IDeskBook.Side storage side = book.sides[order.symbolId][which];
            side.lockedFirst -= standing.usage;
            side.lockedSecond -= standing.secondUsage;
            if (o.held == 0) {
                // The place the lock held is the position's from here.
                side.lockedSlots -= 1;
                side.positions += 1;
            }
            IDeskBook.Against memory a = _countAt(w, t, position, order, fill.price, false);
            _write(book, w, t, position, order, fill.size, o);
            BookOps.count(book, t, order.symbolId, position, a);
        } else {
            // What the lock held makes way for what the fill adds.
            book.sideSize[order.symbolId][which] =
                book.sideSize[order.symbolId][which] - standing.units + _added(t, position, order.isBuy, o);
            _write(book, w, t, position, order, fill.size, o);
        }
        book.openNotional = book.openNotional - standing.notional + o.notional;
        w.vault.unlock(order.trader, standing.margin - o.margin);
    }

    /// @notice Ends a lock without a fill. Before the lock's time is over, the settlement contract has
    /// checked the desk signer's signature over the lock.
    function release(Book storage book, Wiring memory w, address account, uint256 symbolId, bool early) external {
        IDeskBook.StandingLock storage standing = book.locks[account][symbolId];
        if (standing.lockHash == bytes32(0)) revert IDeskBook.NoLock();
        if (!early && block.timestamp <= standing.deadline) revert IDeskBook.LockNotExpired();
        BookOps.endLock(book, w, account, symbolId);
    }

    // ------------------------------------------------------------------ shared by both ways

    /// @dev Counts `size` against an order. What is counted is spent: by a fill, or by a lock.
    function _spend(Book storage book, bytes32 orderHash, uint256 orderSize, uint256 size) private {
        uint256 spent = book.orderFilled[orderHash] + size;
        if (size == 0 || spent > orderSize) revert IDeskBook.FillExceedsOrder();
        book.orderFilled[orderHash] = spent;
    }

    function _reduce(Book storage book, Wiring memory w, Terms memory t, Order calldata order, Fill calldata fill)
        private
        returns (int256)
    {
        return BookOps.reduce(book, w, t, order.trader, order.symbolId, fill, 0, IDeskBook.Reduction.Client).pnl;
    }

    function _emitFilled(Order calldata order, Fill calldata fill, bytes32 orderHash, int256 realizedPnl) private {
        emit IDeskBook.Filled(
            orderHash,
            order.trader,
            order.symbolId,
            order.isBuy,
            fill.size,
            fill.price,
            fill.fxRate,
            fill.path,
            fill.hedgeRef,
            order.originId,
            realizedPnl
        );
    }

    /// @dev What a fill of `size` at `price` makes of a position.
    function _opening(
        Terms memory t,
        IDeskBook.Position storage position,
        Order calldata order,
        uint256 size,
        uint256 price,
        uint256 fxRate
    ) private view returns (IDeskBook.Opening memory o) {
        o.held = BookOps.abs(position.size);
        o.notional = DeskMath.notional(size, price, fxRate);
        o.margin = DeskMath.share(o.notional, order.marginBps);
        o.size = o.held + size;
        o.entry = DeskMath.averageEntry(order.isBuy, o.held, position.entryPrice, size, price);
        o.totalMargin = position.margin + o.margin;
        o.totalNotional = position.notional + o.notional;
        o.required = BookOps.requiredMargin(t, order.isBuy, o.size, o.entry, o.totalNotional);
    }

    /// @dev The same, held to the margin rule: the whole position, not only what the fill adds, must carry
    /// the required margin.
    ///
    /// The least margin a position carries is an amount, and an order carries a rate. So a fill posts its
    /// share by the order's rate, and what the position then still lacks of the least margin with it, out
    /// of the account's free collateral. A rate that reaches the amount at one price and one size would
    /// fall short at a better price and for a part of the order, and the desk has hedged by then.
    function _openingAt(
        Terms memory t,
        IDeskBook.Position storage position,
        Order calldata order,
        uint256 size,
        uint256 price,
        uint256 fxRate
    ) private view returns (IDeskBook.Opening memory o) {
        o = _opening(t, position, order, size, price, fxRate);
        if (o.totalMargin < t.minMargin) {
            o.margin += t.minMargin - o.totalMargin;
            o.totalMargin = t.minMargin;
        }
        if (o.totalMargin < o.required) revert IDeskBook.MarginInsufficient(o.required, o.totalMargin);
    }

    function _write(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        IDeskBook.Position storage position,
        Order calldata order,
        uint256 size,
        IDeskBook.Opening memory o
    ) private {
        if (o.held == 0) position.interestDay = t.today.toUint32();
        position.size = (order.isBuy ? o.size.toInt256() : -o.size.toInt256()).toInt128();
        position.entryPrice = o.entry.toUint64();
        position.margin = o.totalMargin.toUint80();
        position.notional = o.totalNotional.toUint64();
        BookOps.moveNet(book, w, order.symbolId, order.isBuy ? size.toInt256() : -size.toInt256());
    }

    /// @dev Opening needs an open symbol, the day session for a stock, today's bands, and the statement of
    /// the day before.
    function _requireOpenAllowed(Wiring memory w, Terms memory t) private view {
        if (t.state != State.Open) revert IDeskBook.SymbolNotOpen();
        if (t.kind == Kind.Stock && !t.daySession) revert IDeskBook.OutsideDaySession();
        if (t.bandDay != t.today || t.fxDay != t.today) revert IDeskBook.BandNotCurrent();
        if (!w.recon.upToDate()) revert IDeskBook.AttestationLate();
    }

    /// @dev Keyed on the timestamp, not the block: several blocks share one second and share one allowance.
    function _countSecond(Book storage book, uint256 cap, uint256 notional) private {
        if (book.secondStamp != block.timestamp) {
            book.secondStamp = block.timestamp;
            book.secondNotional = 0;
        }
        book.secondNotional += notional;
        if (book.secondNotional > cap) revert IDeskBook.PerSecondCapExceeded();
    }

    /// @notice Moves free collateral of an account into the margin of its position.
    /// @dev More margin lowers what a stock position would cost the desk in the scenario: the position is
    /// counted anew, and that is how a position on a side that stands over its budget is cured without a
    /// reduction. For the index and the currency pair it changes nothing: their use counts maintenance, not
    /// the margin posted.
    function addMargin(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        uint256 amount
    ) external {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        if (position.size == 0) revert IDeskBook.NoPosition();
        position.margin += amount.toUint80();
        if (t.kind == Kind.Stock) {
            BookOps.sync(book, t, symbolId);
            BookOps.recount(book, t, symbolId, position);
        }
        emit IDeskBook.MarginAdded(account, symbolId, amount);
        w.vault.lock(account, amount);
    }
}
