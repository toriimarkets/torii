// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Book, BookOps, IDeskBook, Wiring} from "./DeskBook.sol";
import {DeskMath} from "./DeskMath.sol";
import {Fill, Kind, Lock, State, Terms} from "./DeskTypes.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title DeskForced
/// @notice What happens to a position without an order of its client: a reduction by force, a takeover,
/// the closing of a takeover book, the count of a stock's side and a reduction for its budget, the escape
/// hatch, and overnight interest.
///
/// A reduction by force and a takeover end a lock that stands on the position. The escape hatch waits for
/// one.
///
/// A client can ask the desk to close a position. The desk answers with a fill of its own, in any state
/// of the symbol. If the position still stands two simulated days later, the hatch is open for it from
/// the next statement on.
/// @dev A library that the settlement contract is linked with. Its functions run in that contract's
/// place, on that contract's state, after the contract has checked who signed.
library DeskForced {
    using SafeCast for uint256;
    using SafeCast for int256;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant LONG = 0;
    uint256 internal constant SHORT = 1;
    /// @dev The symbol whose mark converts profit and loss in the escape hatch: the currency pair.
    uint256 internal constant FX_SYMBOL = 1;
    /// @dev The three reductions the desk locks before it closes its hedge, as a position's lock names them.
    uint8 internal constant BY_FORCE = 0;
    uint8 internal constant FOR_THE_BUDGET = 1;
    uint8 internal constant ON_REQUEST = 2;

    /// @notice Reduces a client's position without the client's order.
    /// @dev Allowed only if the position is under-margined: a stock position whose bankruptcy price is
    /// inside today's band or the band announced for tomorrow, or any position whose equity at the fill
    /// price is below maintenance. The fill must carry a real hedge close. The margin stays with what is
    /// left of the position, so a reduction makes the rest safer.
    ///
    /// The desk closes its hedge before this fill is sent. So it locks the reduction first, with
    /// `lockReduction`, and a reduction that is locked goes ahead as it was locked: the position was
    /// under-margined then, and margin that is added after the lock does not undo what the desk has traded
    /// for. One fill ends the lock. Without a lock the position must be under-margined at the fill.
    function forceReduce(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        Fill calldata fill
    ) external {
        if (fill.hedgeRef == bytes32(0)) revert IDeskBook.NoHedge();
        IDeskBook.Position storage position = book.positions[account][symbolId];
        if (
            !_useLock(book, w, t, account, symbolId, fill, BY_FORCE)
                && !BookOps.isReducible(t, position, fill.price, fill.fxRate)
        ) {
            revert IDeskBook.NotReducible();
        }
        // A forced action does not wait for a lock: an order on its way must not keep a position that is
        // due from being reduced. It ends the lock, and the fill of that lock no longer settles.
        BookOps.endLock(book, w, account, symbolId);

        IDeskBook.Closing memory c =
            BookOps.reduce(book, w, t, account, symbolId, fill, t.liquidationFeeBps, IDeskBook.Reduction.Forced);
        emit IDeskBook.ForceReduced(account, symbolId, fill.size, fill.price, fill.fxRate, fill.hedgeRef, c.pnl, c.fee);
    }

    /// @notice Locks a reduction by force, before the desk closes its hedge for it.
    /// @dev The settlement contract has checked both signatures over a fill that names this action, the
    /// account and the symbol, and that it is inside the bands and in time. The fill carries no hedge. Its
    /// size is the most the reduction may take, and its price and rate are those at which the position is
    /// under-margined now. Until the fill's deadline, `forceReduce` takes up to that size whether or not the
    /// position is still under-margined then. The time to add margin is before the lock.
    ///
    /// A lock on an order of the account's ends here, as it would with the reduction itself. The lock holds
    /// nothing of the client's and no room on a side, so it needs no release: its time ends it. The escape
    /// hatch does not wait for it, because the desk signer and the risk signer could make one after another.
    ///
    /// What the reduction can pay the client is held against the hour's ceiling on credit now, before the
    /// hedge, as an order's lock holds it: the profit of the fill's whole size at the lock's price and rate.
    /// The fill under the lock is at that price or worse for the client, and at that rate.
    ///
    /// The lock stands for as long as a fill may take to settle, counted from this block, and no longer. A
    /// fill's own dates do not bound it: nothing keeps a fill from being dated ahead of the chain, and a lock
    /// that stood until such a deadline would let a reduction go ahead long after the margin was back.
    function lockReduction(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        Fill calldata fill
    ) external {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        if (fill.size == 0 || fill.size > BookOps.abs(position.size)) revert IDeskBook.ExceedsPosition();
        if (!BookOps.isReducible(t, position, fill.price, fill.fxRate)) revert IDeskBook.NotReducible();
        BookOps.endLock(book, w, account, symbolId);
        _lock(book, w, account, symbolId, fill, BY_FORCE);
    }

    /// @dev Writes a lock of a reduction down until it stands: as long as a fill may take to settle, counted
    /// from this block, and no longer than its own fill. Holds what its fill can pay of the hour's ceiling.
    function _lock(
        Book storage book,
        Wiring memory w,
        address account,
        uint256 symbolId,
        Fill calldata fill,
        uint8 kind
    ) private {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        uint256 until = block.timestamp + w.maxSettleDelay;
        if (fill.deadline < until) until = fill.deadline;
        position.reduceUnits = fill.size.toUint56();
        position.reduceUntil = until.toUint32();
        position.lockedFor = kind;
        // A lock made again gives back what the one before it held.
        BookOps.endHold(book, w, account, symbolId);
        IDeskBook.ReductionHold memory hold;
        hold.price = fill.price.toUint64();
        hold.fxRate = fill.fxRate.toUint64();
        int256 most = DeskMath.pnl(position.size > 0, fill.size, position.entryPrice, fill.price, fill.fxRate);
        if (most > 0) {
            hold.credit = most.toUint256().toUint96();
            hold.creditSlot = w.vault.holdCredit(hold.credit).toUint32();
        }
        book.reductionHolds[account][symbolId] = hold;
        emit IDeskBook.ReductionLocked(account, symbolId, fill.size, fill.price, until, kind);
    }

    /// @dev Whether a lock of the desk's stands that covers this fill of this kind of reduction: in time, no
    /// more units, at the lock's price or worse for the client, and at the lock's rate, which for the
    /// currency pair is its price. A reduction ends the lock, whichever kind it is and whether the lock
    /// covered it or not, and gives back what the lock held of the hour's ceiling before the fill pays: a
    /// fill that the lock covers pays no more than was held.
    function _useLock(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        Fill calldata fill,
        uint8 kind
    ) private returns (bool covers) {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        uint256 until = position.reduceUntil;
        if (until == 0) return false;
        IDeskBook.ReductionHold memory hold = book.reductionHolds[account][symbolId];
        bool isLong = position.size > 0;
        covers = position.lockedFor == kind && block.timestamp <= until && fill.size <= position.reduceUnits
            && (isLong ? fill.price <= hold.price : fill.price >= hold.price)
            && (t.isCurrencyPair || fill.fxRate == hold.fxRate);
        (position.reduceUnits, position.reduceUntil, position.lockedFor) = (0, 0, 0);
        BookOps.endHold(book, w, account, symbolId);
    }

    /// @notice Moves a client's whole position to the desk's takeover book.
    /// @dev Allowed only while the stock is frozen at a limit, for a position on the losing side whose
    /// equity at the limit price is zero or less. The client loses the margin and no more. What the margin
    /// does not cover at the limit price is bad debt at once.
    /// @param fill Carries the limit price, the whole size and the FX rate. It has no hedge.
    function takeOver(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        Fill calldata fill
    ) external {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        int256 signedSize = position.size;
        if (signedSize == 0) revert IDeskBook.NoPosition();
        bool isLong = signedSize > 0;
        if (t.state != State.Frozen || t.lock == Lock.None) revert IDeskBook.NotLocked();
        if (t.bandDay != t.today) revert IDeskBook.BandNotCurrent();
        // A stock locked at the upper limit hurts shorts; at the lower limit, longs.
        if (isLong != (t.lock == Lock.Down)) revert IDeskBook.WrongSide();
        if (fill.price != (isLong ? t.low : t.high)) revert IDeskBook.NotAtLimitPrice();
        if (fill.size != BookOps.abs(signedSize)) revert IDeskBook.NotWholePosition();

        int256 pnl = DeskMath.pnl(isLong, fill.size, position.entryPrice, fill.price, fill.fxRate);
        uint256 margin = position.margin;
        if (pnl > -margin.toInt256()) revert IDeskBook.EquityLeft();
        BookOps.endLock(book, w, account, symbolId);

        // The takeover book inherits the size and the notional, and is counted as the desk's own from here.
        BookOps.sync(book, t, symbolId);
        _intoTakeoverBook(book.takeovers[symbolId][isLong ? LONG : SHORT], position, fill.size, fill.price);
        BookOps.uncount(book, symbolId, position);
        BookOps.moveNet(book, w, symbolId, -signedSize);
        delete book.positions[account][symbolId];
        BookOps.countBook(book, t, symbolId, isLong);

        // The third value is the fee paid. A takeover carries no fee.
        // forge-lint: disable-next-line(unused-return)
        (uint256 badDebt, uint256 fromInsurance,) = w.vault.release(account, margin, pnl, 0);
        emit IDeskBook.TakenOver(account, symbolId, signedSize, fill.price, margin, badDebt);
        if (badDebt != 0) {
            emit IDeskBook.BadDebt(symbolId, account, badDebt, fromInsurance, badDebt - fromInsurance);
        }
    }

    function _intoTakeoverBook(
        IDeskBook.TakeoverBook storage taken,
        IDeskBook.Position storage position,
        uint256 size,
        uint256 price
    ) private {
        // The mark rounds against the desk, like an entry price.
        uint256 mark = DeskMath.averageEntry(position.size > 0, taken.size, taken.mark, size, price);
        taken.mark = mark.toUint64();
        taken.size = (taken.size + size).toUint128();
        taken.notional += position.notional;
    }

    /// @notice Closes part of a takeover book at a real price.
    /// @dev A loss against the takeover mark is bad debt: the insurance fund pays first, the desk bears the
    /// rest. No client pays. A gain stays with the desk.
    function settleTakeover(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        uint256 symbolId,
        bool isLong,
        Fill calldata fill
    ) external {
        if (fill.hedgeRef == bytes32(0)) revert IDeskBook.NoHedge();

        IDeskBook.TakeoverBook storage taken = book.takeovers[symbolId][isLong ? LONG : SHORT];
        uint256 held = taken.size;
        if (fill.size == 0 || fill.size > held) revert IDeskBook.ExceedsPosition();
        uint256 notionalOut = fill.size == held ? taken.notional : (uint256(taken.notional) * fill.size) / held;
        int256 pnl = DeskMath.pnl(isLong, fill.size, taken.mark, fill.price, fill.fxRate);

        BookOps.sync(book, t, symbolId);
        taken.size = (held - fill.size).toUint128();
        taken.notional -= notionalOut.toUint128();
        if (taken.size == 0) taken.mark = 0;
        BookOps.countBook(book, t, symbolId, isLong);
        book.openNotional -= notionalOut;

        emit IDeskBook.TakeoverSettled(symbolId, isLong, fill.size, fill.price, fill.fxRate, fill.hedgeRef, pnl);
        if (pnl < 0) {
            uint256 loss = (-pnl).toUint256();
            uint256 fromInsurance = w.vault.coverBadDebt(loss);
            emit IDeskBook.BadDebt(symbolId, address(0), loss, fromInsurance, loss - fromInsurance);
        }
    }

    // ------------------------------------------------------------------ the count, and a side that is over

    /// @notice Holds one side of a symbol against its caps, and for a stock counts positions of that side
    /// first. Anyone may call it.
    /// @dev A stock side's use of its budget is the sum over its positions, and each position's figure
    /// depends on its own entry price and margin. When the scenario prices of a side have become worse, the
    /// limits contract starts a new count of that side, and until every position of it is counted here
    /// nothing opens on it. The takeover book of the side is counted with the first call. The index and the
    /// currency pair have nothing to count: their use follows from the side's size.
    ///
    /// When a side is counted and stands over a cap, the share by which it does is what each of its
    /// positions may be reduced by for the budget, and no more. Within one count that share only rises, so
    /// that nobody lowers it for the positions that are reduced last by calling this in between.
    /// @param accounts Accounts with a stock position on that side. Others are passed over.
    function recount(Book storage book, Terms memory t, uint256 symbolId, bool isLong, address[] calldata accounts)
        external
    {
        uint256 which = isLong ? LONG : SHORT;
        IDeskBook.Side storage side = book.sides[symbolId][which];
        if (t.kind == Kind.Stock) {
            BookOps.sync(book, t, symbolId);
            _countSide(book, t, symbolId, isLong, accounts);
            if (!BookOps.complete(book, symbolId, which)) return;
        } else if (side.since != t.countNumber) {
            side.since = t.countNumber.toUint32();
            side.giveUpBps = 0;
        }
        uint256 over = BookOps.overBps(book, t, symbolId, which);
        if (over > side.giveUpBps) side.giveUpBps = over.toUint32();
        _emitCounted(book, t, symbolId, which);
    }

    function _countSide(Book storage book, Terms memory t, uint256 symbolId, bool isLong, address[] calldata accounts)
        private
    {
        IDeskBook.TakeoverBook storage taken = book.takeovers[symbolId][isLong ? LONG : SHORT];
        if (taken.size != 0 && taken.countNumber != t.countNumber) BookOps.countBook(book, t, symbolId, isLong);
        for (uint256 i = 0; i < accounts.length; ++i) {
            IDeskBook.Position storage position = book.positions[accounts[i]][symbolId];
            int256 size = position.size;
            if (size == 0 || (size > 0) != isLong || position.countNumber == t.countNumber) continue;
            BookOps.recount(book, t, symbolId, position);
        }
    }

    function _emitCounted(Book storage book, Terms memory t, uint256 symbolId, uint256 which) private {
        (uint256 first,) = BookOps.usedOf(book, t, symbolId, which);
        emit IDeskBook.SideCounted(symbolId, which == LONG, t.countNumber, first, book.sides[symbolId][which].giveUpBps);
    }

    /// @notice Reduces a position on a side that stands over its budget.
    /// @dev The settlement contract has checked both signatures over a fill that names this action, the
    /// account and the symbol, inside the bands and in time. The fill carries a real hedge close and no
    /// fee, and margin is released in proportion, as when a client reduces.
    ///
    /// What the two keys cannot do with it:
    /// - reduce on a side that was not held against its caps in the count of the moment, or that stands
    ///   inside them by now, because margin was added or others were reduced;
    /// - reduce clients while the desk's own takeover book on that side holds anything: the desk closes its
    ///   own book first;
    /// - reduce a position twice in one count, or by more than the share by which the side stood over,
    ///   rounded up to a whole unit;
    /// - trade it away from the market: the price is within a quarter of the limit of the price that the
    ///   risk signer last named for the symbol.
    ///
    /// The desk closes its hedge before this fill is sent. So it locks the reduction first, with
    /// `lockBudgetReduction`, which asks all of the above but the hedge. A reduction that is locked goes
    /// ahead as it was locked, up to the size of the lock: the side stood over then, and margin that anybody
    /// on it has added since does not undo what the desk has traded for. Only the price is asked again,
    /// because it is the price of the hedge. One fill ends the lock.
    function reduceForBudget(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        Fill calldata fill
    ) external {
        if (fill.hedgeRef == bytes32(0)) revert IDeskBook.NoHedge();
        BookOps.sync(book, t, symbolId);
        IDeskBook.Position storage position = book.positions[account][symbolId];
        uint256 held = BookOps.abs(position.size);
        if (!_useLock(book, w, t, account, symbolId, fill, FOR_THE_BUDGET)) {
            _requireShare(book, t, symbolId, position, fill.size);
        }
        _requireNearTheCount(t, fill.price);

        BookOps.endLock(book, w, account, symbolId);
        IDeskBook.Closing memory c = BookOps.reduce(book, w, t, account, symbolId, fill, 0, IDeskBook.Reduction.Client);
        if (fill.size != held) {
            position.budgetReduced = true;
            // A stock position carries the number of its count. For the others this is all the number says.
            if (t.kind != Kind.Stock) position.countNumber = t.countNumber.toUint32();
        }
        emit IDeskBook.ForceReduced(account, symbolId, fill.size, fill.price, fill.fxRate, fill.hedgeRef, c.pnl, 0);
    }

    /// @notice Locks a reduction for the budget, before the desk closes its hedge for it.
    /// @dev The settlement contract has checked both signatures over a fill that names this action, the
    /// account and the symbol, and that it is inside the bands and in time. The fill carries no hedge, and
    /// its size is the most the reduction may take. Everything that `reduceForBudget` asks is asked here:
    /// the side was held against its caps in the count of the moment and stands over, the desk's own
    /// takeover book on it is empty, the position was not reduced in this count, the size is no more than
    /// its share, and the price is near the one the count was made from. Until the lock ends,
    /// `reduceForBudget` takes up to that size without asking again, but for the price. The time to add
    /// margin is before the lock.
    ///
    /// Like the lock of a reduction by force: a lock on an order of the account's ends here, the lock holds
    /// nothing of the client's and needs no release, it holds what its fill can pay of the hour's ceiling,
    /// the escape hatch does not wait for it, and it stands for as long as a fill may take to settle,
    /// counted from this block, and no longer. It is a lock for the budget and for nothing else: a
    /// reduction by force does not pass under it, with its fee, and neither does a reduction for the budget
    /// under a lock that was made for the margin rule.
    function lockBudgetReduction(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        Fill calldata fill
    ) external {
        BookOps.sync(book, t, symbolId);
        IDeskBook.Position storage position = book.positions[account][symbolId];
        if (fill.size == 0) revert IDeskBook.ExceedsPosition();
        _requireShare(book, t, symbolId, position, fill.size);
        _requireNearTheCount(t, fill.price);
        BookOps.endLock(book, w, account, symbolId);
        _lock(book, w, account, symbolId, fill, FOR_THE_BUDGET);
    }

    /// @dev What a reduction for the budget asks of the side and of the position, at the lock or, without a
    /// lock, at the fill.
    function _requireShare(
        Book storage book,
        Terms memory t,
        uint256 symbolId,
        IDeskBook.Position storage position,
        uint256 size
    ) private view {
        uint256 held = BookOps.abs(position.size);
        if (held == 0) revert IDeskBook.NoPosition();
        uint256 which = position.size > 0 ? LONG : SHORT;
        _requireOver(book, t, symbolId, which);
        if (position.budgetReduced && (t.kind == Kind.Stock || position.countNumber == t.countNumber)) {
            revert IDeskBook.AlreadyReducedInThisCount();
        }
        if (size > (held * book.sides[symbolId][which].giveUpBps + BPS - 1) / BPS) revert IDeskBook.MoreThanItsShare();
    }

    /// @dev A reduction for the budget trades near the price that the count of its side was made from.
    function _requireNearTheCount(Terms memory t, uint256 price) private pure {
        uint256 away = price > t.countClose ? price - t.countClose : t.countClose - price;
        if (away > t.quarterLimit) revert IDeskBook.NotNearTheCountedClose();
    }

    /// @dev A side on which a reduction for the budget is due: it was held against its caps in the count of
    /// the moment, the desk's own book on it is empty, and it still stands over a cap.
    function _requireOver(Book storage book, Terms memory t, uint256 symbolId, uint256 which) private view {
        if (t.kind == Kind.Stock) {
            if (!BookOps.complete(book, symbolId, which)) revert IDeskBook.CountNotComplete();
            if (book.takeovers[symbolId][which].size != 0) revert IDeskBook.TakeoverBookFirst();
        } else if (book.sides[symbolId][which].since != t.countNumber) {
            revert IDeskBook.CountNotComplete();
        }
        if (BookOps.overBps(book, t, symbolId, which) == 0) revert IDeskBook.NotOverBudget();
    }

    // ------------------------------------------------------------------ a request to close, and the hatch

    /// @notice Closes a position, or part of it, because its owner asked the desk to.
    /// @dev The settlement contract has checked both signatures over a fill that names this action, the
    /// account and the symbol, and that the fill is inside the bands and in time. It carries a real hedge
    /// close and no fee. It works in every state of the symbol, a freeze included: that is what a request
    /// is for. A part that is closed does not start the request's clock again.
    ///
    /// A request that was taken back still lets a fill settle that was issued no later than the second in
    /// which it was taken back, and a fill settles half a minute after it was issued at most.
    ///
    /// The desk closes its hedge before this fill is sent. So it locks the close first, with
    /// `lockCloseOnRequest`, which holds what the fill can pay of the hour's ceiling: a fill under that lock
    /// settles whether or not the request was taken back meanwhile, and no account's profit in between
    /// fills the hour before it.
    function closeOnRequest(
        Book storage book,
        Wiring memory w,
        Terms memory t,
        address account,
        uint256 symbolId,
        Fill calldata fill
    ) external {
        if (fill.hedgeRef == bytes32(0)) revert IDeskBook.NoHedge();
        IDeskBook.Position storage position = book.positions[account][symbolId];
        // A request stands, or one stood when the fill was issued, or the desk locked the close while one
        // stood. The desk closes its hedge before the fill is sent, and a request that is taken back after
        // that does not undo it.
        bool locked = _useLock(book, w, t, account, symbolId, fill, ON_REQUEST);
        if (!locked && position.closeRequestedAt == 0 && fill.issuedAt > position.closeTakenBackAt) {
            revert IDeskBook.NoCloseRequest();
        }
        bool wasLong = position.size > 0;
        BookOps.endLock(book, w, account, symbolId);
        IDeskBook.Closing memory c = BookOps.reduce(book, w, t, account, symbolId, fill, 0, IDeskBook.Reduction.Client);
        emit IDeskBook.Filled(
            fill.orderHash,
            account,
            symbolId,
            !wasLong,
            fill.size,
            fill.price,
            fill.fxRate,
            fill.path,
            fill.hedgeRef,
            bytes32(0),
            c.pnl
        );
    }

    /// @notice Locks a close on the owner's request, before the desk closes its hedge for it.
    /// @dev The settlement contract has checked both signatures over a fill that names this action, the
    /// account and the symbol, and that it is inside the bands and in time. The fill carries no hedge, and
    /// its size is the most the close may take. A request must stand now. Like the locks of the two
    /// reductions: a lock on an order of the account's ends here, the lock holds what its fill can pay of
    /// the hour's ceiling, its fill is at its price or worse for the client and at its rate, and it stands
    /// for as long as a fill may take to settle, counted from this block, and no longer.
    function lockCloseOnRequest(
        Book storage book,
        Wiring memory w,
        address account,
        uint256 symbolId,
        Fill calldata fill
    ) external {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        if (position.closeRequestedAt == 0) revert IDeskBook.NoCloseRequest();
        if (fill.size == 0 || fill.size > BookOps.abs(position.size)) revert IDeskBook.ExceedsPosition();
        BookOps.endLock(book, w, account, symbolId);
        _lock(book, w, account, symbolId, fill, ON_REQUEST);
    }

    /// @notice Closes an account's position and gives the margin back, less any loss. Needs no signature
    /// from anyone: the operator may be gone. A pause does not stop it.
    /// @dev Open in two cases. For everybody while the attestor's heartbeat is lost. And for a position
    /// whose owner asked the desk to close it two simulated days ago or longer, whatever kept the desk from
    /// doing so, from the first statement that is posted after those two days.
    ///
    /// That statement is what keeps a requested exit from an old mark: the position leaves at the mark of a
    /// statement that is younger than the end of its two days, and while statements keep coming that mark
    /// is a simulated day old at most. A pause changes nothing about it. If statements stop, the heartbeat
    /// is lost two simulated days after the last one, and everybody leaves at the last mark.
    ///
    /// Nothing leaves desk capital or the insurance fund at a price that the desk signer and the risk
    /// signer did not both sign, and a mark is the attestor's word alone. So the hatch pays no profit: a
    /// position that shows one closes at its entry price. And it books no bad debt: a loss stops at the
    /// margin.
    function escapeClose(Book storage book, Wiring memory w, address account, uint256 symbolId) external {
        IDeskBook.Position storage position = book.positions[account][symbolId];
        int256 signedSize = position.size;
        if (signedSize == 0) revert IDeskBook.NoPosition();
        if (w.recon.alive()) {
            uint256 asked = position.closeRequestedAt;
            if (asked == 0 || w.recon.lastAttestedAt() < asked + 2 * w.daySeconds) revert IDeskBook.HatchShut();
        }
        // The hatch waits for a lock that stands, which is half a minute at most, and ends one that is over.
        BookOps.clearLock(book, w, account, symbolId);

        Terms memory t = w.limits.terms(symbolId);
        Fill memory exit;
        exit.size = BookOps.abs(signedSize);
        (exit.price, exit.fxRate) = _exitPrice(w, t, symbolId, signedSize > 0, position.entryPrice);
        IDeskBook.Closing memory c = BookOps.reduce(book, w, t, account, symbolId, exit, 0, IDeskBook.Reduction.Escape);
        emit IDeskBook.EscapeClosed(account, symbolId, signedSize, exit.price, exit.fxRate, c.pnl);
    }

    /// @dev The price a position leaves at through the hatch, and the rate its loss converts at: the last
    /// attested mark.
    ///
    /// One case takes an option out of that. A stock that is locked against the position has not traded at
    /// its mark: a short in a stock locked at the upper limit would leave at yesterday's limit while the
    /// stock opens beyond it. It leaves at the far end of the band the stock can have today: the limit that the
    /// exchange's table gives from the attestor's last mark, the close the statement reports locked, four times
    /// as wide where the attestations of two days in a row reported that lock.
    ///
    /// A lock is the word of the one key that froze the stock, and that key can also pause; the risk
    /// signer's can also roll the days, and a band rolled from a false close can end at the stock's true
    /// price. So neither the roll nor the band is asked. The far end is taken only where the stock is frozen
    /// with a lock against the position and the attestor's last statement says, in a line of its own, that
    /// the stock closed locked at that limit: two keys, whichever froze it. Without that line the position leaves
    /// at the last mark, and at its entry if there has never been a statement.
    function _exitPrice(Wiring memory w, Terms memory t, uint256 symbolId, bool isLong, uint256 entry)
        private
        view
        returns (uint256 price, uint256 fxRate)
    {
        price = w.recon.markOf(symbolId);
        fxRate = w.recon.markOf(FX_SYMBOL);
        Lock against = isLong ? Lock.Down : Lock.Up;
        if (t.kind == Kind.Stock && t.state == State.Frozen && t.lock == against) {
            (Lock locked, uint256 lockedDays) = w.recon.closedLockedOf(symbolId);
            // The statement that says so marked every symbol, the stock and the currency pair with it.
            if (locked == against) price = w.limits.limitFrom(symbolId, price, isLong, lockedDays >= 2);
        }
        bool winning = isLong ? price > entry : price < entry;
        if (price == 0 || fxRate == 0 || winning) price = entry;
        if (fxRate == 0) fxRate = 1;
        // The currency pair's loss converts at its own price.
        if (t.isCurrencyPair) fxRate = price;
    }

    // ------------------------------------------------------------------ interest

    /// @notice Charges or pays overnight interest on positions, once per position and day.
    /// @dev A charge comes from free collateral first and from the position's margin only if that runs
    /// out. Each item is bounded by the interest limit on the position's notional. An item for a position
    /// that is gone, or that was already charged for the day, is skipped, so a batch can be sent again.
    function chargeInterest(
        Book storage book,
        Wiring memory w,
        uint256 day,
        uint256 maxBps,
        IDeskBook.InterestItem[] calldata items
    ) external {
        for (uint256 i = 0; i < items.length; ++i) {
            _chargeInterest(book, w, day, maxBps, items[i]);
        }
    }

    /// @dev A charge that reaches the margin leaves less behind a stock position, so the position uses more of
    /// its side's budget: it is counted again.
    function _takeFromMargin(
        Book storage book,
        Wiring memory w,
        uint256 symbolId,
        IDeskBook.Position storage position,
        uint256 amount
    ) private {
        position.margin -= amount.toUint80();
        Terms memory t = w.limits.terms(symbolId);
        if (t.kind != Kind.Stock) return;
        BookOps.sync(book, t, symbolId);
        BookOps.recount(book, t, symbolId, position);
    }

    function _chargeInterest(
        Book storage book,
        Wiring memory w,
        uint256 day,
        uint256 maxBps,
        IDeskBook.InterestItem calldata item
    ) private {
        IDeskBook.Position storage position = book.positions[item.account][item.symbolId];
        if (position.size == 0 || position.interestDay >= day) return;

        uint256 amount = item.amount < 0 ? (-item.amount).toUint256() : item.amount.toUint256();
        if (amount > (uint256(position.notional) * maxBps) / BPS) revert IDeskBook.InterestTooLarge();
        uint256 fromMargin = 0;
        int256 settled = item.amount;
        if (item.amount > 0) {
            fromMargin = w.vault.chargeInterest(item.account, amount, position.margin);
            if (fromMargin != 0) _takeFromMargin(book, w, item.symbolId, position, fromMargin);
        } else if (amount != 0) {
            // The desk pays what it has. The event carries what was paid. What does not fit under the
            // hour's ceiling on what desk capital may become clients' is not paid now: the item stays
            // uncharged for the day, and a later batch carries it again.
            uint256 paid = w.vault.payInterest(item.account, amount);
            if (paid == 0) return;
            settled = -paid.toInt256();
        }
        position.interestDay = day.toUint32();
        emit IDeskBook.InterestCharged(day, item.account, item.symbolId, settled, fromMargin);
    }
}
