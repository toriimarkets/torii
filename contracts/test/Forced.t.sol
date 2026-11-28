// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../src/DeskBook.sol";
import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {DeskSettlement} from "../src/DeskSettlement.sol";
import {Fill, Lock, Order, State} from "../src/DeskTypes.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {ReconAttestor} from "../src/ReconAttestor.sol";
import {DeskFixture} from "./DeskFixture.sol";

/// @notice What the desk may do to a position without the client's order, and what a client may do
/// without the desk: forced reductions, takeovers, the escape hatch, and overnight interest.
contract ForcedTest is DeskFixture {
    uint256 internal constant LOT_MIN_BPS = 2227;
    uint256 internal constant LOT_MARGIN = 476_547_049;
    uint256 internal constant LOT_NOTIONAL = 2_139_861_016;

    function _announce(uint256 symbolId, uint256 provisionalClose) internal {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(symbolId, provisionalClose, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
    }

    function _forceReduce(address account, uint256 symbolId, uint256 size, uint256 price) internal {
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.FORCE_REDUCE(), account, symbolId, price, size, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.forceReduce(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _expectForceReduceRevert(address account, uint256 symbolId, uint256 size, uint256 price, bytes4 err)
        internal
    {
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.FORCE_REDUCE(), account, symbolId, price, size, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(err);
        settlement.forceReduce(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _takeOver(address account, uint256 symbolId, uint256 size, uint256 price) internal {
        (uint256 nonce, Fill memory fill) = _forcedFill(settlement.TAKE_OVER(), account, symbolId, price, size, FX_BASE);
        fill.hedgeRef = bytes32(0);
        fill.path = 0;
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.takeOver(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _expectTakeOverRevert(address account, uint256 symbolId, uint256 size, uint256 price, bytes4 err)
        internal
    {
        (uint256 nonce, Fill memory fill) = _forcedFill(settlement.TAKE_OVER(), account, symbolId, price, size, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(err);
        settlement.takeOver(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _settleTakeover(uint256 symbolId, bool isLong, uint256 size, uint256 price) internal {
        uint8 action = isLong ? settlement.SETTLE_TAKEOVER_LONG() : settlement.SETTLE_TAKEOVER_SHORT();
        (uint256 nonce, Fill memory fill) = _forcedFill(action, address(0), symbolId, price, size, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.settleTakeover(symbolId, isLong, nonce, fill, deskSig, riskSig);
    }

    // ------------------------------------------------------------------ forced reduction

    function test_RevertWhen_ForceReducingAPositionThatMeetsTheRule() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        assertFalse(settlement.isReducible(alice, STOCK, STOCK_LOW, FX_BASE));
        // Not even at the lower limit: the margin reaches it.
        _expectForceReduceRevert(alice, STOCK, 100, STOCK_LOW, IDeskBook.NotReducible.selector);
        assertFalse(settlement.isReducible(bob, STOCK, STOCK_BASE, FX_BASE));
    }

    /// @dev The pre-close check. The stock is heading for a close at 2,900, so tomorrow's band will reach
    /// down to 2,400. A long from 3,418 with margin for 700 yen a share would be under-margined tomorrow.
    /// The desk reduces it today, and the margin that stays makes the rest of the position safe.
    function test_APositionThatWouldBeUnderMarginedTomorrowIsReducedToday() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        assertTrue(settlement.isReducible(alice, STOCK, 2900 * YEN, FX_BASE));

        uint256 loss = 207_550_242;
        uint256 fee = 5_809_805;
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.FORCE_REDUCE(), alice, STOCK, 2900 * YEN, 64, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectEmit(address(settlement));
        emit IDeskBook.ForceReduced(alice, STOCK, 64, 2900 * YEN, FX_BASE, fill.hedgeRef, -int256(loss), fee);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);

        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.size, 36);
        // Only the loss and the fee left the position.
        assertEq(position.margin, LOT_MARGIN - loss - fee);
        assertEq(vault.locked(alice), position.margin);
        assertEq(vault.free(alice), 5000 * USD - LOT_MARGIN, "nothing went back to free collateral");
        assertEq(vault.insuranceFund(), 60_000 * USD + fee, "the fee went to the insurance fund");
        assertEq(vault.deskCapital(), 2_000_000 * USD + loss);
        assertEq(position.notional, LOT_NOTIONAL - (LOT_NOTIONAL * 64) / 100);
        assertEq(settlement.clientNet(STOCK), 36);
        _assertSolvent();

        // 36 shares with that margin reach tomorrow's lower limit.
        assertFalse(settlement.isReducible(alice, STOCK, 2900 * YEN, FX_BASE));
        _expectForceReduceRevert(alice, STOCK, 1, 2900 * YEN, IDeskBook.NotReducible.selector);
    }

    // ------------------------------------------------------------------ a reduction that is locked first

    function _lockReduction(address account, uint256 symbolId, uint256 size, uint256 price)
        internal
        returns (Fill memory fill)
    {
        uint256 nonce;
        (nonce, fill) = _forcedFill(settlement.LOCK_REDUCTION(), account, symbolId, price, size, FX_BASE);
        fill.hedgeRef = bytes32(0);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.lockReduction(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _expectLockReductionRevert(address account, uint256 symbolId, uint256 size, uint256 price, bytes4 err)
        internal
    {
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.LOCK_REDUCTION(), account, symbolId, price, size, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(err);
        settlement.lockReduction(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    /// @dev The race. The desk closes its hedge for a reduction before the fill reaches the chain. A client
    /// whose margin landed in between made the fill fail, and the desk put its hedge back at its own cost,
    /// round after round. The time to add margin is before the lock.
    function test_MarginAddedAfterTheLockDoesNotStopTheReduction() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);

        // Without a lock the margin wins: the fill that the desk has hedged for is refused.
        uint256 before = vm.snapshotState();
        vm.prank(alice);
        settlement.addMargin(STOCK, 1000 * USD);
        _expectForceReduceRevert(alice, STOCK, 64, 2900 * YEN, IDeskBook.NotReducible.selector);
        vm.revertToState(before);

        // The desk locks the reduction. Then it closes its hedge, and alice's margin lands before its fill.
        vm.expectEmit(address(settlement));
        emit IDeskBook.ReductionLocked(alice, STOCK, 64, 2900 * YEN, block.timestamp + 10, 0);
        Fill memory locked = _lockReduction(alice, STOCK, 64, 2900 * YEN);
        assertEq(_position(alice, STOCK).reduceUnits, 64);
        assertEq(_position(alice, STOCK).reduceUntil, locked.deadline);
        vm.warp(block.timestamp + 2);
        vm.prank(alice);
        settlement.addMargin(STOCK, 1000 * USD);
        assertFalse(settlement.isReducible(alice, STOCK, 2900 * YEN, FX_BASE), "her margin reaches the band again");

        uint256 loss = 207_550_242;
        uint256 fee = 5_809_805;
        _forceReduce(alice, STOCK, 64, 2900 * YEN);
        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.size, 36);
        // What she added stays with what is left of her position: only the loss and the fee left it.
        assertEq(position.margin, LOT_MARGIN + 1000 * USD - loss - fee);
        assertEq(vault.insuranceFund(), 60_000 * USD + fee);
        // One fill ends the lock. A second reduction needs a position that is under-margined.
        assertEq(position.reduceUnits, 0);
        assertEq(position.reduceUntil, 0);
        _expectForceReduceRevert(alice, STOCK, 1, 2900 * YEN, IDeskBook.NotReducible.selector);
        _assertSolvent();
    }

    function test_ALockedReductionTakesNoMoreThanWasLockedAndOnlyInItsTime() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        Fill memory locked = _lockReduction(alice, STOCK, 64, 2900 * YEN);
        vm.prank(alice);
        settlement.addMargin(STOCK, 1000 * USD);

        // One unit more than was locked is a reduction without a lock, and the position meets the rule now.
        _expectForceReduceRevert(alice, STOCK, 65, 2900 * YEN, IDeskBook.NotReducible.selector);
        // Less than was locked is inside it: the hedge may have traded in part.
        uint256 inside = vm.snapshotState();
        _forceReduce(alice, STOCK, 40, 2900 * YEN);
        assertEq(_position(alice, STOCK).size, 60);
        assertEq(_position(alice, STOCK).reduceUntil, 0, "a part ends the lock as the whole does");
        vm.revertToState(inside);

        // At its deadline the lock still stands, and a second later it is over by itself.
        vm.warp(locked.deadline + 1);
        _expectForceReduceRevert(alice, STOCK, 64, 2900 * YEN, IDeskBook.NotReducible.selector);
        vm.warp(locked.deadline);
        _forceReduce(alice, STOCK, 64, 2900 * YEN);
        assertEq(_position(alice, STOCK).size, 36);
    }

    /// @dev Nothing keeps a fill from being dated ahead of the chain: its deadline only has to follow its
    /// own date by no more than the longest a fill may take. A lock that stood until such a deadline could
    /// be kept for a day, and the reduction would go ahead long after the margin was back. So the lock ends
    /// with the longest a fill may take, counted from the block that made it.
    function test_ALockMadeWithAFillDatedAheadStandsNoLongerThanAFillMayTake() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        uint256 made = block.timestamp;
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.LOCK_REDUCTION(), alice, STOCK, 2900 * YEN, 64, FX_BASE);
        fill.hedgeRef = bytes32(0);
        fill.issuedAt = made + 600;
        fill.deadline = made + 600 + settlement.MAX_SETTLE_DELAY();
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectEmit(address(settlement));
        emit IDeskBook.ReductionLocked(alice, STOCK, 64, 2900 * YEN, made + settlement.MAX_SETTLE_DELAY(), 0);
        settlement.lockReduction(alice, STOCK, nonce, fill, deskSig, riskSig);
        assertEq(_position(alice, STOCK).reduceUntil, made + settlement.MAX_SETTLE_DELAY());

        vm.prank(alice);
        settlement.addMargin(STOCK, 1000 * USD);
        // A second after that the lock is over, long before the deadline its fill carried.
        vm.warp(made + settlement.MAX_SETTLE_DELAY() + 1);
        _expectForceReduceRevert(alice, STOCK, 64, 2900 * YEN, IDeskBook.NotReducible.selector);
    }

    /// @dev The desk dates a lock with its reading of the chain, which is a little older than the block the
    /// lock is made in. Such a lock ends with the deadline of its fill.
    function test_ALockMadeWithAFillDatedBeforeItsBlockEndsWithThatFillsDeadline() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        vm.warp(block.timestamp + 10);
        uint256 made = block.timestamp;
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.LOCK_REDUCTION(), alice, STOCK, 2900 * YEN, 64, FX_BASE);
        fill.hedgeRef = bytes32(0);
        fill.issuedAt = made - 4;
        fill.deadline = made - 4 + settlement.MAX_SETTLE_DELAY();
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectEmit(address(settlement));
        emit IDeskBook.ReductionLocked(alice, STOCK, 64, 2900 * YEN, fill.deadline, 0);
        settlement.lockReduction(alice, STOCK, nonce, fill, deskSig, riskSig);
        assertEq(_position(alice, STOCK).reduceUntil, fill.deadline);
        assertLt(fill.deadline, made + settlement.MAX_SETTLE_DELAY());
    }

    function test_RevertWhen_LockingAReductionThatTheRuleDoesNotAllow() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        // The position meets the rule: there is nothing to lock.
        _expectLockReductionRevert(alice, STOCK, 64, STOCK_BASE, IDeskBook.NotReducible.selector);
        _announce(STOCK, 2900 * YEN);
        // More than the position, or nothing, or a position that is not there.
        _expectLockReductionRevert(alice, STOCK, 101, 2900 * YEN, IDeskBook.ExceedsPosition.selector);
        _expectLockReductionRevert(alice, STOCK, 0, 2900 * YEN, IDeskBook.ExceedsPosition.selector);
        _expectLockReductionRevert(bob, STOCK, 10, 2900 * YEN, IDeskBook.ExceedsPosition.selector);
        // A price outside the band.
        _expectLockReductionRevert(alice, STOCK, 64, STOCK_LOW - 1, IDeskBook.PriceOutsideBand.selector);

        // Both keys sign a lock, and a lock is a lock: it is no fill of a reduction, and the other way round.
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.LOCK_REDUCTION(), alice, STOCK, 2900 * YEN, 64, FX_BASE);
        bytes32 digest = settlement.hashFill(fill);
        vm.expectRevert(IDeskBook.BadRiskSignature.selector);
        settlement.lockReduction(alice, STOCK, nonce, fill, _sign(deskKey, digest), _sign(deskKey, digest));
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.FillOfAnotherOrder.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);
        // Used once.
        settlement.lockReduction(alice, STOCK, nonce, fill, deskSig, riskSig);
        vm.expectRevert(IDeskBook.AlreadyUsed.selector);
        settlement.lockReduction(alice, STOCK, nonce, fill, deskSig, riskSig);

        // Not in a pause, like the reduction itself.
        vm.prank(ops.guardian);
        limits.pause();
        _expectLockReductionRevert(alice, STOCK, 64, 2900 * YEN, IDeskBook.IsPaused.selector);
    }

    /// @dev A lock of a reduction is the two keys' alone, and they could make one after another. So it holds
    /// nobody: the escape hatch does not wait for it.
    function test_TheEscapeHatchDoesNotWaitForALockedReduction() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        vm.warp(START + DAY);
        _roll(1, INDEX, 58_000 * YEN);
        _roll(1, FX, FX_BASE);
        _attest(0);
        vm.warp(START + DAY + 3601);
        assertFalse(recon.alive());

        // At 58,000 the long is below maintenance.
        assertTrue(settlement.isReducible(alice, INDEX, 58_000 * YEN, FX_BASE));
        _lockReduction(alice, INDEX, 6, 58_000 * YEN);
        vm.prank(alice);
        settlement.escapeClose(INDEX);
        assertEq(_position(alice, INDEX).size, 0);
        assertEq(_position(alice, INDEX).reduceUntil, 0, "the lock went with the position");
        // The desk's fill finds no position and no lock. That hedge is the desk's to put back.
        _expectForceReduceRevert(alice, INDEX, 6, 58_000 * YEN, IDeskBook.NotReducible.selector);
        _assertSolvent();
    }

    function test_ForcingTheWholePositionReturnsWhatIsLeft() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        _forceReduce(alice, STOCK, 100, 2900 * YEN);

        // 100 shares lost 518 yen each. The fee is half a percent of 290,000 yen.
        uint256 loss = DeskMath.toUsdUp(100 * 518 * YEN, FX_BASE);
        uint256 fee = DeskMath.share(DeskMath.notional(100, 2900 * YEN, FX_BASE), 50);
        assertEq(_position(alice, STOCK).size, 0);
        assertEq(vault.locked(alice), 0);
        assertEq(vault.free(alice), 5000 * USD - loss - fee);
        assertEq(vault.insuranceFund(), 60_000 * USD + fee);
        _assertSolvent();
    }

    function test_AForcedReductionNeedsARealHedgeClose() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.FORCE_REDUCE(), alice, STOCK, 2900 * YEN, 64, FX_BASE);
        fill.hedgeRef = bytes32(0);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.NoHedge.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);
    }

    function test_AForcedFillIsBoundToItsAccountItsSymbolAndItsAction() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _trade(bob, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.FORCE_REDUCE(), alice, STOCK, 2900 * YEN, 10, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);

        // The same signed fill cannot hit another account, another symbol, or act as a takeover.
        vm.expectRevert(IDeskBook.FillOfAnotherOrder.selector);
        settlement.forceReduce(bob, STOCK, nonce, fill, deskSig, riskSig);
        vm.expectRevert(IDeskBook.FillOfAnotherOrder.selector);
        settlement.forceReduce(alice, STOCK_2, nonce, fill, deskSig, riskSig);
        vm.expectRevert(IDeskBook.FillOfAnotherOrder.selector);
        settlement.forceReduce(alice, STOCK, nonce + 1, fill, deskSig, riskSig);
        vm.expectRevert(IDeskBook.FillOfAnotherOrder.selector);
        settlement.takeOver(alice, STOCK, nonce, fill, deskSig, riskSig);

        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);
        // And only once.
        vm.expectRevert(IDeskBook.AlreadyUsed.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);
        assertEq(_position(alice, STOCK).size, 90);
        assertEq(_position(bob, STOCK).size, 100);
    }

    function test_AForcedFillPassesTheSameSignatureBandAndTimeChecks() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.FORCE_REDUCE(), alice, STOCK, 2900 * YEN, 10, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);

        vm.expectRevert(IDeskBook.BadRiskSignature.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, deskSig);
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, riskSig, riskSig);

        fill.price = STOCK_LOW - 1;
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.PriceOutsideBand.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);

        fill.price = 2900 * YEN;
        fill.fxRate = FX_HIGH + 1;
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.FxOutsideBand.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);

        fill.fxRate = FX_BASE;
        fill.deadline = fill.issuedAt + 31;
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.SettleWindowTooLong.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);

        fill.deadline = fill.issuedAt + 10;
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.warp(block.timestamp + 11);
        vm.expectRevert(IDeskBook.FillExpired.selector);
        settlement.forceReduce(alice, STOCK, nonce, fill, deskSig, riskSig);
    }

    /// @dev A stronger yen makes a JPY loss cost more collateral. If tomorrow's FX band is announced
    /// lower, a stock position that was fine becomes reducible.
    function test_ALowerFxBandTomorrowMakesAStockPositionReducible() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        assertFalse(settlement.isReducible(alice, STOCK, STOCK_BASE, FX_BASE));
        _announce(FX, 150 * YEN);
        assertTrue(settlement.isReducible(alice, STOCK, STOCK_BASE, FX_BASE));

        // And a new position must already meet tomorrow's floor.
        Order memory order = _order(bob, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[bob], settlement.hashOrder(order));
        vm.expectPartialRevert(IDeskBook.MarginInsufficient.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    /// @dev The index has no price limit to hide behind. It is reduced when equity falls below maintenance.
    function test_TheIndexIsReducedBelowMaintenance() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        // Five percent down: equity is still above 6% of the notional.
        assertFalse(settlement.isReducible(alice, INDEX, 61_750 * YEN, FX_BASE));
        _expectForceReduceRevert(alice, INDEX, 5, 61_750 * YEN, IDeskBook.NotReducible.selector);
        // Seven percent down it is not.
        assertTrue(settlement.isReducible(alice, INDEX, 60_450 * YEN, FX_BASE));

        uint256 margin = _position(alice, INDEX).margin;
        _forceReduce(alice, INDEX, 5, 60_450 * YEN);
        IDeskBook.Position memory position = _position(alice, INDEX);
        assertEq(position.size, 5);
        uint256 loss = DeskMath.toUsdUp(5 * 4550 * YEN, FX_BASE);
        uint256 fee = DeskMath.share(DeskMath.notional(5, 60_450 * YEN, FX_BASE), 50);
        assertEq(position.margin, margin - loss - fee);
        // Half the size on most of the margin is above maintenance again.
        assertFalse(settlement.isReducible(alice, INDEX, 60_450 * YEN, FX_BASE));
        _assertSolvent();
    }

    /// @dev If the price is already past the bankruptcy price when the desk gets to reduce, the margin is
    /// used up and the rest is bad debt. The client pays no more than the margin.
    function test_AForcedReductionPastBankruptcyBooksBadDebt() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        uint256 margin = _position(alice, INDEX).margin;
        // Fourteen percent down, still inside the 16% band. The loss on the whole position is larger than
        // its 12% margin.
        uint256 price = 55_900 * YEN;
        uint256 loss = DeskMath.toUsdUp(10 * 9100 * YEN, FX_BASE);
        assertGt(loss, margin);

        (uint256 nonce, Fill memory fill) = _forcedFill(settlement.FORCE_REDUCE(), alice, INDEX, price, 10, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectEmit(address(settlement));
        emit IDeskBook.BadDebt(INDEX, alice, loss - margin, loss - margin, 0);
        settlement.forceReduce(alice, INDEX, nonce, fill, deskSig, riskSig);

        assertEq(vault.free(alice), 5000 * USD - margin, "the client lost the margin and no more");
        assertEq(vault.insuranceFund(), 60_000 * USD - (loss - margin));
        assertEq(_position(alice, INDEX).size, 0);
        _assertSolvent();
    }

    /// @dev A partial forced reduction whose loss is larger than the whole margin uses the margin up. What
    /// is left of the position has none, and closing it is bad debt from the first yen.
    function test_APartialForcedReductionCanUseUpTheWholeMargin() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        uint256 margin = _position(alice, INDEX).margin;
        uint256 price = 55_900 * YEN;
        uint256 lossOfNine = DeskMath.toUsdUp(9 * 9100 * YEN, FX_BASE);
        assertGt(lossOfNine, margin);

        _forceReduce(alice, INDEX, 9, price);
        IDeskBook.Position memory position = _position(alice, INDEX);
        assertEq(position.size, 1);
        assertEq(position.margin, 0);
        assertEq(vault.locked(alice), 0);
        assertEq(vault.free(alice), 5000 * USD - margin);
        uint256 insurance = vault.insuranceFund();
        assertEq(insurance, 60_000 * USD - (lossOfNine - margin));

        _forceReduce(alice, INDEX, 1, price);
        assertEq(vault.insuranceFund(), insurance - DeskMath.toUsdUp(9100 * YEN, FX_BASE));
        assertEq(vault.free(alice), 5000 * USD - margin, "the client lost the margin and no more");
        _assertSolvent();
    }

    /// @dev A position can be reducible under tomorrow's band while the price of the forced fill is in
    /// its favour. The profit is the client's, and only the fee leaves the margin.
    function test_AForcedReductionAtAProfitPaysTheClient() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        _forceReduce(alice, STOCK, 50, 3500 * YEN);

        uint256 profit = DeskMath.toUsdDown(50 * 82 * YEN, FX_BASE);
        uint256 fee = DeskMath.share(DeskMath.notional(50, 3500 * YEN, FX_BASE), 50);
        assertEq(_position(alice, STOCK).margin, LOT_MARGIN - fee);
        assertEq(vault.free(alice), 5000 * USD - LOT_MARGIN + profit);
        assertEq(vault.insuranceFund(), 60_000 * USD + fee);
        _assertSolvent();
    }

    // ------------------------------------------------------------------ the limit lock, over three days

    /// @dev The limit-lock drill on the contract. A short at full leverage, a stock that locks at its
    /// upper limit for two days with no trades, and an open on day three far above it.
    function test_ALimitLockOverThreeDaysStaysInsideTheBudget() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        uint256 usage = _position(bob, STOCK).usage;
        assertEq(usage, 1_057_291_304 + LOT_CLOSING);

        // Day one: the stock locks at 4,118. Frozen. The margin reaches the limit, so there is no bad
        // debt, and the position cannot be taken over while it has equity left.
        _setState(STOCK, State.Frozen, Lock.Up);
        _expectTakeOverRevert(bob, STOCK, 100, STOCK_HIGH, IDeskBook.EquityLeft.selector);
        assertEq(vault.insuranceFund(), 60_000 * USD);

        // Day two: the base is yesterday's limit and the stock locks again, at 4,818.
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_HIGH);
        assertEq(_symbolDay(STOCK).high, 4818 * YEN);

        // The short is taken over at the limit price. It loses its margin, and what the margin does not
        // cover at 4,818 is bad debt at once.
        uint256 lossAtLimit = 876_479_059;
        vm.expectEmit(address(settlement));
        emit IDeskBook.TakenOver(bob, STOCK, -100, 4818 * YEN, LOT_MARGIN, lossAtLimit - LOT_MARGIN);
        _takeOver(bob, STOCK, 100, 4818 * YEN);

        assertEq(_position(bob, STOCK).size, 0);
        assertEq(vault.free(bob), 5000 * USD - LOT_MARGIN, "the client lost the margin and no more");
        assertEq(vault.locked(bob), 0);
        assertEq(settlement.clientNet(STOCK), 0);
        assertEq(vault.insuranceFund(), 60_000 * USD - (lossAtLimit - LOT_MARGIN));
        IDeskBook.TakeoverBook memory book = settlement.takeoverBookOf(STOCK, false);
        assertEq(book.size, 100);
        assertEq(book.mark, 4818 * YEN);
        // The desk carries the position now, and the budget counts it against the scenario it will meet
        // from here: from its mark of 4,818 to 7,018, the scenario price of today's base, with the cost of
        // closing there. What the takeover has cost already is booked, and is not counted twice.
        assertEq(limits.terms(STOCK).countHigh, 7018 * YEN);
        assertEq(book.usage, 1_399_292_557);
        assertEq(settlement.budgetUsed(STOCK, 1), book.usage);
        assertEq(settlement.openNotional(), LOT_NOTIONAL);

        // Day three: two limit days in a row, so the upper limit is four times as wide. The stock opens
        // at 5,490, 14% above yesterday's limit.
        vm.warp(START + 2 * DAY);
        _attest(1);
        _roll(2, FX, FX_BASE);
        _roll(2, STOCK, 4818 * YEN);
        vm.prank(ops.riskSigner);
        limits.setExpandedLimit(STOCK, true);
        assertEq(_symbolDay(STOCK).high, 7618 * YEN);

        // The desk closes what it took over, at the real price. It needs no one to lift the freeze first.
        uint256 lossAtOpen = 420_709_949;
        vm.expectEmit(address(settlement));
        emit IDeskBook.BadDebt(STOCK, address(0), lossAtOpen, lossAtOpen, 0);
        _settleTakeover(STOCK, false, 100, 5490 * YEN);

        book = settlement.takeoverBookOf(STOCK, false);
        assertEq(book.size, 0);
        assertEq(book.mark, 0);
        assertEq(settlement.budgetUsed(STOCK, 1), 0);
        assertEq(settlement.openNotional(), 0);

        // The whole loss beyond the client's margin, paid by the insurance fund.
        uint256 badDebt = (lossAtLimit - LOT_MARGIN) + lossAtOpen;
        assertEq(badDebt, 820_641_959);
        assertEq(vault.insuranceFund(), 60_000 * USD - badDebt);
        // It is no more than what the position used of the budget when it was opened.
        assertLe(badDebt, usage);
        // No other client paid.
        assertEq(vault.free(alice), 5000 * USD);
        assertEq(vault.free(carol), 5000 * USD);
        _assertSolvent();
    }

    function test_ALockAtTheLowerLimitTakesOverLongs() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        _setState(STOCK, State.Frozen, Lock.Down);
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_LOW);
        // Base 2,718, limit 500: today's lower limit is 2,218.
        assertEq(_symbolDay(STOCK).low, 2218 * YEN);

        // The short is winning. Only the long can be taken over.
        _expectTakeOverRevert(bob, STOCK, 100, 2218 * YEN, IDeskBook.WrongSide.selector);
        _takeOver(alice, STOCK, 100, 2218 * YEN);

        IDeskBook.TakeoverBook memory book = settlement.takeoverBookOf(STOCK, true);
        assertEq(book.size, 100);
        assertEq(book.mark, 2218 * YEN);
        assertEq(settlement.takeoverBookOf(STOCK, false).size, 0);
        assertEq(settlement.clientNet(STOCK), -100);
        assertEq(vault.free(alice), 5000 * USD - LOT_MARGIN);

        // The stock reopens higher than the takeover mark: a gain, which stays with the desk.
        vm.warp(START + 2 * DAY);
        _attest(1);
        _roll(2, FX, FX_BASE);
        _roll(2, STOCK, 2218 * YEN);
        uint256 insurance = vault.insuranceFund();
        _settleTakeover(STOCK, true, 40, 2300 * YEN);
        assertEq(vault.insuranceFund(), insurance, "a gain books no bad debt");
        book = settlement.takeoverBookOf(STOCK, true);
        assertEq(book.size, 60);
        assertEq(book.mark, 2218 * YEN);

        // The rest closes lower: a loss against the mark.
        _settleTakeover(STOCK, true, 60, 2100 * YEN);
        assertEq(vault.insuranceFund(), insurance - DeskMath.toUsdUp(60 * 118 * YEN, FX_BASE));
        assertEq(settlement.takeoverBookOf(STOCK, true).size, 0);
        assertEq(settlement.budgetUsed(STOCK, 0), 0);
        _assertSolvent();
    }

    function test_TwoTakeoversAverageTheirMark() public {
        address dave = _trader("dave", 5000 * USD);
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        _trade(dave, STOCK, false, 50, STOCK_BASE, LOT_MIN_BPS);
        _setState(STOCK, State.Frozen, Lock.Up);

        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_HIGH);
        _takeOver(bob, STOCK, 100, 4818 * YEN);

        vm.warp(START + 2 * DAY);
        _attest(1);
        _roll(2, FX, FX_BASE);
        _roll(2, STOCK, 4818 * YEN);
        // Day three without the wider limit: the limit price is 5,518.
        _takeOver(dave, STOCK, 50, 5518 * YEN);

        IDeskBook.TakeoverBook memory book = settlement.takeoverBookOf(STOCK, false);
        assertEq(book.size, 150);
        // (100 x 4,818 + 50 x 5,518) / 150 = 5,051.33..., rounded down for a short book.
        assertEq(book.mark, 50_513_333);
        _assertSolvent();
    }

    function test_RevertWhen_TakingOverOutsideALimitLock() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        // Not frozen.
        _expectTakeOverRevert(bob, STOCK, 100, STOCK_HIGH, IDeskBook.NotLocked.selector);
        // Frozen, but not at a limit.
        _setState(STOCK, State.Frozen, Lock.None);
        _expectTakeOverRevert(bob, STOCK, 100, STOCK_HIGH, IDeskBook.NotLocked.selector);
        _setState(STOCK, State.Frozen, Lock.Up);
        // No position.
        _expectTakeOverRevert(alice, STOCK, 100, STOCK_HIGH, IDeskBook.NoPosition.selector);
        // Not the limit price, and not the whole position.
        _expectTakeOverRevert(bob, STOCK, 100, STOCK_HIGH - YEN, IDeskBook.NotAtLimitPrice.selector);
        _expectTakeOverRevert(bob, STOCK, 99, STOCK_HIGH, IDeskBook.NotWholePosition.selector);

        // The next day, before the band is rolled, the limit price is not known yet.
        vm.warp(START + DAY);
        _expectTakeOverRevert(bob, STOCK, 100, STOCK_HIGH, IDeskBook.BandNotCurrent.selector);
    }

    function test_RevertWhen_SettlingMoreThanTheTakeoverBookHolds() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        _setState(STOCK, State.Frozen, Lock.Up);
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_HIGH);
        _takeOver(bob, STOCK, 100, 4818 * YEN);

        uint8 action = settlement.SETTLE_TAKEOVER_SHORT();
        (uint256 nonce, Fill memory fill) = _forcedFill(action, address(0), STOCK, 4800 * YEN, 101, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.ExceedsPosition.selector);
        settlement.settleTakeover(STOCK, false, nonce, fill, deskSig, riskSig);

        // A fill signed for the short book cannot close the long book.
        (nonce, fill) = _forcedFill(action, address(0), STOCK, 4800 * YEN, 10, FX_BASE);
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.FillOfAnotherOrder.selector);
        settlement.settleTakeover(STOCK, true, nonce, fill, deskSig, riskSig);

        fill.hedgeRef = bytes32(0);
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.NoHedge.selector);
        settlement.settleTakeover(STOCK, false, nonce, fill, deskSig, riskSig);

        (nonce, fill) = _forcedFill(action, address(0), STOCK, 4800 * YEN, 0, FX_BASE);
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.ExceedsPosition.selector);
        settlement.settleTakeover(STOCK, false, nonce, fill, deskSig, riskSig);
    }

    // ------------------------------------------------------------------ what was counted and what it cost

    /// @dev The single-symbol scenario for a short sold at the lower limit price before the stock turned:
    /// it closes the day at the upper limit, locks there the next day, and opens one and a half limits
    /// higher on the third. The bad debt is exactly what the position counted when it was opened.
    function test_TheScenarioCostsWhatAPositionOpenedAwayFromTheBaseCounted() public {
        _openAtFullLeverage(bob, STOCK, false, 100, STOCK_LOW);
        uint256 usage = _position(bob, STOCK).usage;
        assertEq(usage, 1_019_340_011 + LOT_CLOSING);
        uint256 insuranceBefore = vault.insuranceFund();

        _setState(STOCK, State.Frozen, Lock.Up);
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_HIGH);
        _takeOver(bob, STOCK, 100, 4818 * YEN);

        vm.warp(START + 2 * DAY);
        _attest(1);
        _roll(2, FX, FX_BASE);
        _roll(2, STOCK, 4818 * YEN);
        vm.prank(ops.riskSigner);
        limits.setExpandedLimit(STOCK, true);
        // 5,868 is the scenario price of the day the position was opened.
        _settleTakeover(STOCK, false, 100, 5868 * YEN);

        // The count also holds the cost of closing beyond the scenario price. A close exactly at that price
        // does not need it.
        assertEq(insuranceBefore - vault.insuranceFund(), usage - LOT_CLOSING, "the scenario cost what was counted");
        assertEq(settlement.budgetUsed(STOCK, 1), 0);
        _assertSolvent();
    }

    /// @dev An index long may lose down to maintenance before anyone may reduce it. Its usage counts
    /// that: after a day 5% down, a gap to the far end of the next band costs less than was counted.
    function test_AnIndexGapAfterADriftCostsLessThanWasCounted() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        uint256 usage = settlement.budgetUsed(INDEX, 0);
        assertEq(usage, 411_006_073);

        // Day 1: the index closed 5% down. The position is above maintenance and cannot be reduced.
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, INDEX, 61_750 * YEN);
        assertFalse(settlement.isReducible(alice, INDEX, 61_750 * YEN, FX_BASE));

        // It gaps to the low end of the day's band, 16% below the new base.
        (uint256 low,) = limits.bandOf(INDEX);
        uint256 insuranceBefore = vault.insuranceFund();
        _forceReduce(alice, INDEX, 10, low);
        uint256 badDebt = insuranceBefore - vault.insuranceFund();
        assertEq(badDebt, 333_688_099);
        assertLe(badDebt, usage, "the gap cost more than was counted");
    }

    // ------------------------------------------------------------------ the escape hatch

    function test_RevertWhen_EscapingWhileTheHeartbeatIsAlive() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        vm.prank(alice);
        vm.expectRevert(IDeskBook.HatchShut.selector);
        settlement.escapeClose(INDEX);
    }

    /// @dev The operator disappears. Clients take their margin back, less any loss at the last attested
    /// mark, with nobody's signature but their own transaction. A profit at that mark is not paid: no
    /// price leaves desk capital that the desk signer and the risk signer did not both sign.
    function test_WithoutAHeartbeatAClientTakesTheMarginBackLessAnyLossAtTheLastMark() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        _trade(bob, INDEX, false, 4, INDEX_BASE, 1200);
        uint256 deskBefore = vault.deskCapital();

        // The last attestation marks the index at 66,300 and the yen at 158.
        vm.warp(START + DAY);
        _roll(1, INDEX, 66_300 * YEN);
        _roll(1, FX, 158 * YEN);
        _attest(0);
        assertEq(recon.markOf(INDEX), 66_300 * YEN);

        // Then silence. A pause does not hold anyone back either.
        vm.prank(ops.guardian);
        limits.pause();
        vm.warp(START + DAY + 3601);
        assertFalse(recon.alive());

        // The long shows a profit of 1,300 yen a unit at the mark. It closes at its entry price instead.
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, INDEX, 10, INDEX_BASE, 158 * YEN, 0);
        vm.prank(alice);
        settlement.escapeClose(INDEX);
        assertEq(_position(alice, INDEX).size, 0);
        assertEq(vault.free(alice), 5000 * USD, "the margin came back, and nothing else");
        assertEq(vault.deskCapital(), deskBefore, "the desk paid nothing");

        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(token.balanceOf(alice), 5000 * USD);

        // The short lost 1,300 yen a unit at the mark, converted at 158. That loss is the desk's.
        uint256 loss = DeskMath.toUsdUp(4 * 1300 * YEN, 158 * YEN);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(bob, INDEX, -4, 66_300 * YEN, 158 * YEN, -int256(loss));
        vm.prank(bob);
        settlement.escapeClose(INDEX);
        assertEq(vault.free(bob), 5000 * USD - loss);
        assertEq(vault.deskCapital(), deskBefore + loss);
        assertEq(settlement.clientNet(INDEX), 0);
        _assertSolvent();

        vm.prank(carol);
        vm.expectRevert(IDeskBook.NoPosition.selector);
        settlement.escapeClose(INDEX);
    }

    /// @dev The attestor stops after the statement of day 0. The engine keeps trading on day 1, and the
    /// stock rises two limits. A client sells short at the real price of 4,818 and waits for the hatch.
    /// At the old mark of 3,418 the short shows a profit of 876.48 on 512.78 of margin. It is not paid.
    function test_APositionOpenedAfterTheLastMarkEscapesWithItsMarginAndNoProfit() public {
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_HIGH);
        assertEq(recon.markOf(STOCK), STOCK_BASE);
        vm.warp(START + DAY + 900);

        uint256 deskBefore = vault.deskCapital();
        uint256 insuranceBefore = vault.insuranceFund();
        _stepTo(STOCK, 4818 * YEN);
        _openAtFullLeverage(alice, STOCK, false, 100, 4818 * YEN);
        uint256 margin = _position(alice, STOCK).margin;
        assertEq(margin, 512_777_813);

        vm.warp(START + DAY + 3601);
        assertFalse(recon.alive());
        vm.prank(alice);
        settlement.escapeClose(STOCK);

        assertEq(vault.free(alice), 5000 * USD, "the margin came back, and nothing else");
        assertEq(vault.deskCapital(), deskBefore);
        assertEq(vault.insuranceFund(), insuranceBefore);
        _assertSolvent();
    }

    /// @dev The attestor's key alone: it marks a stock at the top of its band and goes silent. A long
    /// opened at the base would show 438.24 of profit at that mark. The key cannot make the desk pay it.
    function test_TheAttestorsKeyAloneCannotMakeTheDeskPay() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        uint256 deskBefore = vault.deskCapital();

        vm.warp(START + DAY);
        ReconAttestor.SymbolReport[] memory reports = _reports();
        reports[STOCK - 1].mark = STOCK_HIGH;
        uint256 capital = limits.capital();
        vm.prank(ops.attestor);
        recon.attest(0, capital, reports, keccak256("report"));

        vm.warp(START + DAY + 3601);
        vm.prank(alice);
        settlement.escapeClose(STOCK);
        assertEq(vault.free(alice), 5000 * USD);
        assertEq(vault.deskCapital(), deskBefore);
    }

    function test_WithoutAnyAttestationAPositionClosesAtItsEntryPrice() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        vm.warp(START + 3601);
        assertEq(recon.markOf(STOCK), 0);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, STOCK, 100, STOCK_BASE, 1, 0);
        vm.prank(alice);
        settlement.escapeClose(STOCK);
        // No profit, no loss: the margin comes back whole.
        assertEq(vault.free(alice), 5000 * USD);
        assertEq(vault.locked(alice), 0);
        _assertSolvent();
    }

    /// @dev A loss past the margin stops at the margin. It is not booked as bad debt, so the insurance fund
    /// pays nothing at a price that only the attestor gave. What lies beyond the margin is the desk's.
    function test_AnEscapeAtALossTakesTheMarginAndBooksNoBadDebt() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        uint256 margin = _position(alice, INDEX).margin;
        uint256 deskBefore = vault.deskCapital();
        uint256 insuranceBefore = vault.insuranceFund();
        // The last mark is 15% below the entry: more than the 12% margin.
        vm.warp(START + DAY);
        _roll(1, INDEX, 55_250 * YEN);
        _roll(1, FX, FX_BASE);
        _attest(0);
        vm.warp(START + DAY + 3601);

        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, INDEX, 10, 55_250 * YEN, FX_BASE, -int256(margin));
        vm.prank(alice);
        settlement.escapeClose(INDEX);
        assertEq(vault.free(alice), 5000 * USD - margin);
        assertEq(vault.deskCapital(), deskBefore + margin, "the desk takes the margin");
        assertEq(vault.insuranceFund(), insuranceBefore, "the insurance fund pays nothing at a mark");
        _assertSolvent();
    }

    /// @dev What is left, and the desk bears: a client who escapes avoids the loss since the last mark.
    function test_AnEscapeAvoidsTheLossSinceTheLastMark() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        // The statement of day 0 marks the stock at its base. Then it falls, and nobody attests again.
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_LOW);
        vm.warp(START + DAY + 3601);

        vm.prank(alice);
        settlement.escapeClose(STOCK);
        // At the real price of 2,718 the long has lost 700 yen a share. At the mark it has lost nothing.
        assertEq(vault.free(alice), 5000 * USD);
    }

    // ------------------------------------------------------------------ overnight interest

    function _charge(uint256 day, IDeskBook.InterestItem[] memory items) internal {
        bytes32 digest = settlement.hashInterest(day, items);
        settlement.chargeInterest(day, items, _sign(deskKey, digest), _sign(riskKey, digest));
    }

    function _item(address account, uint256 symbolId, int256 amount)
        internal
        pure
        returns (IDeskBook.InterestItem[] memory items)
    {
        items = new IDeskBook.InterestItem[](1);
        items[0] = IDeskBook.InterestItem(account, symbolId, amount);
    }

    function test_InterestIsChargedOnceAPositionAndDay() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        uint256 aliceFree = vault.free(alice);
        uint256 bobFree = vault.free(bob);

        // Not for the day the position was opened.
        _charge(0, _item(alice, STOCK, int256(1 * USD)));
        assertEq(vault.free(alice), aliceFree);

        vm.warp(START + DAY);
        IDeskBook.InterestItem[] memory items = new IDeskBook.InterestItem[](2);
        // The long pays 0.12 dollars. The short receives 0.03.
        items[0] = IDeskBook.InterestItem(alice, STOCK, 120_000);
        items[1] = IDeskBook.InterestItem(bob, STOCK, -30_000);
        vm.expectEmit(address(settlement));
        emit IDeskBook.InterestCharged(1, alice, STOCK, 120_000, 0);
        vm.expectEmit(address(settlement));
        emit IDeskBook.InterestCharged(1, bob, STOCK, -30_000, 0);
        _charge(1, items);

        assertEq(vault.free(alice), aliceFree - 120_000);
        assertEq(vault.free(bob), bobFree + 30_000);
        assertEq(vault.deskCapital(), 2_000_000 * USD + 90_000);
        assertEq(_position(alice, STOCK).margin, LOT_MARGIN, "free collateral paid, not the margin");
        assertEq(_position(alice, STOCK).interestDay, 1);

        // Sending the batch again changes nothing.
        _charge(1, items);
        assertEq(vault.free(alice), aliceFree - 120_000);
        assertEq(vault.free(bob), bobFree + 30_000);
        _assertSolvent();
    }

    /// @dev Interest paid to a client is desk capital that becomes a client's, and counts against the
    /// hour's ceiling on that. What does not fit is not lost: the position stays uncharged for the day.
    function test_InterestThatDoesNotFitUnderTheCeilingWaitsForALaterBatch() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        vm.warp(START + DAY);
        vm.prank(address(settlement));
        vault.holdCredit(100_000 * USD);

        _charge(1, _item(alice, INDEX, -int256(2 * USD)));
        assertEq(vault.free(alice), 5000 * USD - _position(alice, INDEX).margin, "nothing was paid");
        assertEq(_position(alice, INDEX).interestDay, 0, "and the day is not marked as charged");

        // An hour later the same batch is sent again, and pays.
        vm.warp(START + DAY + 3600);
        vm.expectEmit(address(settlement));
        emit IDeskBook.InterestCharged(1, alice, INDEX, -int256(2 * USD), 0);
        _charge(1, _item(alice, INDEX, -int256(2 * USD)));
        assertEq(vault.free(alice), 5000 * USD - _position(alice, INDEX).margin + 2 * USD);
        assertEq(_position(alice, INDEX).interestDay, 1);
    }

    function test_InterestComesOutOfTheMarginWhenNothingIsFree() public {
        address dave = _trader("dave", 5000 * USD);
        _trade(dave, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        // Dave withdraws everything that is free.
        vm.prank(dave);
        vault.requestWithdraw(5000 * USD);
        vm.warp(START + 60);
        vault.executeWithdraw(dave);
        assertEq(vault.free(dave), 0);

        vm.warp(START + DAY);
        vm.expectEmit(address(settlement));
        emit IDeskBook.InterestCharged(1, dave, STOCK, 120_000, 120_000);
        _charge(1, _item(dave, STOCK, 120_000));
        assertEq(_position(dave, STOCK).margin, LOT_MARGIN - 120_000);
        assertEq(vault.locked(dave), LOT_MARGIN - 120_000);
        _assertSolvent();
    }

    /// @dev The same in the index. Its side is counted by its units and not by its positions' margins, so
    /// nothing is counted again there.
    function test_InterestComesOutOfTheMarginOfAnIndexPositionAndItsSideIsNotCountedAgain() public {
        address dave = _trader("dave", 5000 * USD);
        _trade(dave, INDEX, true, 10, INDEX_BASE, 1200);
        uint256 margin = _position(dave, INDEX).margin;
        uint256 used = settlement.budgetUsed(INDEX, 0);
        assertGt(used, 0);
        vm.prank(dave);
        vault.requestWithdraw(5000 * USD);
        vm.warp(START + 60);
        vault.executeWithdraw(dave);
        assertEq(vault.free(dave), 0);

        vm.warp(START + DAY);
        vm.expectEmit(address(settlement));
        emit IDeskBook.InterestCharged(1, dave, INDEX, 120_000, 120_000);
        _charge(1, _item(dave, INDEX, 120_000));
        assertEq(_position(dave, INDEX).margin, margin - 120_000);
        assertEq(vault.locked(dave), margin - 120_000);
        assertEq(settlement.budgetUsed(INDEX, 0), used);
        _assertSolvent();
    }

    function test_RevertWhen_InterestIsLargerThanTheLimitAllows() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        vm.warp(START + DAY);
        // Ten basis points of 2,139.86 dollars is 2.139861 dollars.
        uint256 most = (LOT_NOTIONAL * 10) / BPS;
        assertEq(most, 2_139_861);
        IDeskBook.InterestItem[] memory items = _item(alice, STOCK, int256(most + 1));
        bytes32 digest = settlement.hashInterest(1, items);
        bytes memory deskSig = _sign(deskKey, digest);
        bytes memory riskSig = _sign(riskKey, digest);
        vm.expectRevert(IDeskBook.InterestTooLarge.selector);
        settlement.chargeInterest(1, items, deskSig, riskSig);

        items = _item(alice, STOCK, -int256(most + 1));
        digest = settlement.hashInterest(1, items);
        deskSig = _sign(deskKey, digest);
        riskSig = _sign(riskKey, digest);
        vm.expectRevert(IDeskBook.InterestTooLarge.selector);
        settlement.chargeInterest(1, items, deskSig, riskSig);

        _charge(1, _item(alice, STOCK, int256(most)));
        assertEq(vault.free(alice), 5000 * USD - LOT_MARGIN - most);
    }

    function test_RevertWhen_InterestIsNotSignedByBothOrIsForADayToCome() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        IDeskBook.InterestItem[] memory items = _item(alice, STOCK, 100);
        bytes32 digest = settlement.hashInterest(1, items);
        bytes memory deskSig = _sign(deskKey, digest);
        bytes memory riskSig = _sign(riskKey, digest);

        vm.expectRevert(IDeskBook.DayNotStarted.selector);
        settlement.chargeInterest(1, items, deskSig, riskSig);

        vm.warp(START + DAY);
        vm.expectRevert(IDeskBook.BadRiskSignature.selector);
        settlement.chargeInterest(1, items, deskSig, deskSig);
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.chargeInterest(1, items, riskSig, riskSig);

        // The signatures are for these items and no others.
        items[0].amount = 101;
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.chargeInterest(1, items, deskSig, riskSig);
    }

    function test_InterestSkipsPositionsThatAreGone() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _trade(alice, STOCK, false, 100, STOCK_BASE, 0);
        vm.warp(START + DAY);
        uint256 free = vault.free(alice);
        _charge(1, _item(alice, STOCK, 120_000));
        assertEq(vault.free(alice), free);
    }
}
