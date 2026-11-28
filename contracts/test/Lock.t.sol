// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../src/DeskBook.sol";
import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {Fill, Lock, Order, OrderLock, Session, State} from "../src/DeskTypes.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {DeskFixture} from "./DeskFixture.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev A smart account that its owner can make stop answering for its signatures.
contract FickleAccount is IERC1271 {
    address public immutable OWNER;
    bool public answers = true;

    constructor(address owner) {
        OWNER = owner;
    }

    function stopAnswering() external {
        answers = false;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        bool valid = answers && ECDSA.recoverCalldata(hash, signature) == OWNER;
        return valid ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

/// @notice The margin lock. An order that the desk hedges first is locked before the hedge: the client's
/// authority is checked and used there, and the margin and the budget room are set aside. The fill that
/// follows needs the desk's two signatures and nothing of the client.
contract LockTest is DeskFixture {
    /// @dev A buyer's margin rate that meets the margin rule at every price of the range below.
    uint256 internal constant RATE = 2500;
    /// @dev The range of the stock's locks here: a buyer's worst price, and the best a fill may give.
    uint256 internal constant WORST = 3450 * YEN;
    uint256 internal constant BEST = 3400 * YEN;

    // ------------------------------------------------------------------ helpers

    function _lockOf(Order memory order, uint256 size, uint256 price) internal view returns (OrderLock memory) {
        return OrderLock({
            orderHash: settlement.hashOrder(order),
            size: size,
            price: price,
            fxRate: FX_BASE,
            issuedAt: block.timestamp,
            deadline: block.timestamp + 30
        });
    }

    function _sendLock(Order memory order, OrderLock memory orderLock, uint256 clientKey) internal {
        bytes32 digest = settlement.hashOrderLock(orderLock);
        settlement.lock(
            order,
            _sign(clientKey, settlement.hashOrder(order)),
            orderLock,
            _sign(deskKey, digest),
            _sign(riskKey, digest)
        );
    }

    function _lock(Order memory order, uint256 size, uint256 price) internal returns (OrderLock memory orderLock) {
        orderLock = _lockOf(order, size, price);
        _sendLock(order, orderLock, keyOf[order.trader]);
    }

    function _expectLockRevert(Order memory order, OrderLock memory orderLock, uint256 clientKey, bytes4 err) internal {
        bytes32 digest = settlement.hashOrderLock(orderLock);
        bytes memory clientSig = _sign(clientKey, settlement.hashOrder(order));
        bytes memory deskSig = _sign(deskKey, digest);
        bytes memory riskSig = _sign(riskKey, digest);
        vm.expectRevert(err);
        settlement.lock(order, clientSig, orderLock, deskSig, riskSig);
    }

    function _expectLockRevert(Order memory order, OrderLock memory orderLock, bytes4 err) internal {
        _expectLockRevert(order, orderLock, keyOf[order.trader], err);
    }

    function _settleLocked(Order memory order, OrderLock memory orderLock, Fill memory fill) internal {
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.settleLocked(order, orderLock, fill, deskSig, riskSig);
    }

    function _expectFillRevert(Order memory order, OrderLock memory orderLock, Fill memory fill, bytes4 err) internal {
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(err);
        settlement.settleLocked(order, orderLock, fill, deskSig, riskSig);
    }

    function _expectOneStepRevert(Order memory order, Fill memory fill, bytes4 err) internal {
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[order.trader], settlement.hashOrder(order));
        vm.expectRevert(err);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    function _releaseEarly(address account, uint256 symbolId) internal {
        bytes32 lockHash = settlement.lockOf(account, symbolId).lockHash;
        settlement.releaseLockEarly(account, symbolId, _sign(deskKey, settlement.hashLockRelease(lockHash)));
    }

    function _announce(uint256 symbolId, uint256 provisionalClose) internal {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(symbolId, provisionalClose, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
    }

    function _assertSamePosition(address one, address other, uint256 symbolId) internal view {
        IDeskBook.Position memory a = _position(one, symbolId);
        IDeskBook.Position memory b = _position(other, symbolId);
        assertEq(a.size, b.size, "size");
        assertEq(a.entryPrice, b.entryPrice, "entry price");
        assertEq(a.margin, b.margin, "margin");
        assertEq(a.usage, b.usage, "usage");
        assertEq(a.notional, b.notional, "notional");
        assertEq(a.interestDay, b.interestDay, "interest day");
        assertEq(vault.locked(one), vault.locked(other), "locked collateral");
        assertEq(vault.free(one), vault.free(other), "free collateral");
    }

    // ------------------------------------------------------------------ the lock

    function test_ALockSetsAsideTheMarginAndTheRoomOfTheLargestFillItAllows() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lockOf(order, 100, BEST);
        bytes32 lockHash = settlement.hashOrderLock(orderLock);
        bytes memory clientSig = _sign(keyOf[alice], orderLock.orderHash);
        bytes memory deskSig = _sign(deskKey, lockHash);
        bytes memory riskSig = _sign(riskKey, lockHash);
        // For a buyer the far end of the range is the worst price.
        uint256 notional = DeskMath.notional(100, WORST, FX_BASE);
        uint256 margin = DeskMath.share(notional, RATE);
        uint256 freeBefore = vault.free(alice);

        vm.expectEmit(address(settlement));
        emit IDeskBook.OrderLocked(orderLock.orderHash, alice, STOCK, lockHash, 100, margin, orderLock.deadline);
        settlement.lock(order, clientSig, orderLock, deskSig, riskSig);

        IDeskBook.StandingLock memory standing = settlement.lockOf(alice, STOCK);
        assertEq(standing.lockHash, lockHash);
        assertEq(standing.margin, margin);
        assertEq(standing.notional, notional);
        assertGt(standing.usage, 0);
        assertTrue(standing.opens);
        assertTrue(standing.isLong);
        assertEq(standing.deadline, orderLock.deadline);

        // The margin is out of free collateral, and the room and the notional count as used.
        assertEq(vault.free(alice), freeBefore - margin);
        assertEq(vault.locked(alice), margin);
        assertEq(settlement.budgetUsed(STOCK, 0), standing.usage);
        assertEq(settlement.openNotional(), notional);
        // The order is spent and the lock is used. There is no position yet.
        assertEq(settlement.orderFilled(orderLock.orderHash), 100);
        assertTrue(settlement.used(lockHash));
        assertEq(_position(alice, STOCK).size, 0);
        _assertSolvent();
    }

    function test_ForASellerTheLargestMarginIsAtTheLocksPrice() public {
        // Bob sells no lower than 3,400, and a fill may give him up to 3,450.
        Order memory order = _order(bob, STOCK, false, 100, BEST, RATE);
        _lock(order, 100, WORST);
        IDeskBook.StandingLock memory standing = settlement.lockOf(bob, STOCK);
        assertEq(standing.notional, DeskMath.notional(100, WORST, FX_BASE));
        assertEq(standing.margin, DeskMath.share(standing.notional, RATE));
        assertFalse(standing.isLong);
        assertEq(settlement.budgetUsed(STOCK, 1), standing.usage);
    }

    function test_AFillUnderALockLeavesWhatAFillInOneStepLeaves() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);

        vm.expectEmit(address(settlement));
        emit IDeskBook.Filled(
            orderLock.orderHash, alice, STOCK, true, 100, STOCK_BASE, FX_BASE, fill.path, fill.hedgeRef, ORIGIN, 0
        );
        // No signature of the client goes with the fill.
        settlement.settleLocked(order, orderLock, fill, deskSig, riskSig);

        // Bob takes the same fill in one step.
        _trade(bob, STOCK, true, 100, STOCK_BASE, RATE);
        _assertSamePosition(alice, bob, STOCK);
        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.size, 100);
        assertEq(settlement.lockOf(alice, STOCK).lockHash, bytes32(0), "the fill ended the lock");
        assertEq(settlement.budgetUsed(STOCK, 0), 2 * uint256(position.usage));
        assertEq(settlement.openNotional(), 2 * uint256(position.notional));
        assertEq(settlement.clientNet(STOCK), 200);
        _assertSolvent();
    }

    function test_APartOfTheLockMayFill_AndTheRestOfTheMarginGoesBack() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        _settleLocked(order, orderLock, _fillOf(order, 3440 * YEN, 30));
        _trade(bob, STOCK, true, 30, 3440 * YEN, RATE);
        _assertSamePosition(alice, bob, STOCK);
        // One fill ends the lock. What it left of the order stays spent.
        assertEq(settlement.orderFilled(orderLock.orderHash), 100);
        _expectFillRevert(order, orderLock, _fillOf(order, 3440 * YEN, 30), IDeskBook.NoLock.selector);
    }

    // ------------------------------------------------------------------ nothing of the client reaches the fill

    function test_AfterTheLockNothingInTheClientsHandsReachesTheFill() public {
        // Alice trades with a session key, and holds a position in the index besides.
        (address key, uint256 sessionKey) = makeAddrAndKey("alice's session key");
        Session memory session = Session(alice, key, block.timestamp + 3600, 10_000 * USD);
        settlement.registerSession(session, _sign(keyOf[alice], settlement.hashSession(session)));
        _trade(alice, INDEX, true, 1, INDEX_BASE, 1200);

        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lockOf(order, 100, BEST);
        _sendLock(order, orderLock, sessionKey);

        // She retires the key and moves every dollar that is free into the other position.
        vm.startPrank(alice);
        settlement.revokeSession(key);
        settlement.addMargin(INDEX, vault.free(alice));
        vm.stopPrank();
        assertEq(vault.free(alice), 0);

        // The order sent a second time, in one step, is refused while the lock stands.
        _expectOneStepRevert(order, _fillOf(order, STOCK_BASE, 1), IDeskBook.LockStands.selector);

        // The fill arrives after the hedge, and settles.
        _settleLocked(order, orderLock, _fillOf(order, STOCK_BASE, 100));
        assertEq(_position(alice, STOCK).size, 100);
        // And after it the order has nothing left to fill.
        _expectOneStepRevert(order, _fillOf(order, STOCK_BASE, 1), IDeskBook.FillExceedsOrder.selector);
        _assertSolvent();
    }

    function test_ASmartAccountThatStopsAnsweringStillTakesItsFill() public {
        FickleAccount account = new FickleAccount(alice);
        address trader = address(account);
        vm.prank(ops.faucetOperator);
        token.faucet(trader);
        uint256 amount = token.FAUCET_AMOUNT();
        vm.startPrank(trader);
        token.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();

        Order memory order = _order(trader, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lockOf(order, 100, BEST);
        _sendLock(order, orderLock, keyOf[alice]);
        account.stopAnswering();

        // In one step an order of this account is refused from now on.
        Order memory second = _order(trader, INDEX, true, 1, INDEX_BASE, 1200);
        Fill memory refused = _fillOf(second, INDEX_BASE, 1);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(refused);
        bytes memory ownerSig = _sign(keyOf[alice], settlement.hashOrder(second));
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.settle(second, ownerSig, refused, deskSig, riskSig);

        // The locked fill is not: the account was asked once, at the lock.
        _settleLocked(order, orderLock, _fillOf(order, STOCK_BASE, 100));
        assertEq(_position(trader, STOCK).size, 100);
    }

    // ------------------------------------------------------------------ a lock is not cheap room

    function test_ALockIsUsedOnce_AndAReleaseDoesNotGiveTheOrderBack() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 60, BEST);
        _expectLockRevert(order, orderLock, IDeskBook.AlreadyUsed.selector);

        _releaseEarly(alice, STOCK);
        assertEq(vault.locked(alice), 0);
        // Anybody has seen the lock and its signatures. Sent again, it holds nothing a second time.
        _expectLockRevert(order, orderLock, IDeskBook.AlreadyUsed.selector);

        // The order stays spent by what was locked: 40 of its 100 are left.
        assertEq(settlement.orderFilled(orderLock.orderHash), 60);
        _expectLockRevert(order, _lockOf(order, 41, BEST), IDeskBook.FillExceedsOrder.selector);
        _lock(order, 40, BEST);
        assertEq(settlement.orderFilled(orderLock.orderHash), 100);
    }

    function test_RevertWhen_TheOrderIsOverOrIsValidForLongerThanAnOrderLives() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        order.expiry = block.timestamp + settlement.ORDER_VALIDITY() + 1;
        _expectLockRevert(order, _lockOf(order, 100, BEST), IDeskBook.OrderValidTooLong.selector);

        order.expiry = block.timestamp + settlement.ORDER_VALIDITY();
        OrderLock memory orderLock = _lockOf(order, 100, BEST);
        // A lock issued after the order's end.
        orderLock.issuedAt = order.expiry + 1;
        orderLock.deadline = order.expiry + 10;
        _expectLockRevert(order, orderLock, IDeskBook.OrderExpired.selector);

        orderLock = _lockOf(order, 100, BEST);
        vm.warp(order.expiry + 1);
        _expectLockRevert(order, orderLock, IDeskBook.OrderExpired.selector);
    }

    function test_RevertWhen_TheLocksOwnTimeIsOverOrTooLong() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lockOf(order, 100, BEST);
        orderLock.deadline = orderLock.issuedAt + settlement.MAX_SETTLE_DELAY() + 1;
        _expectLockRevert(order, orderLock, IDeskBook.SettleWindowTooLong.selector);

        orderLock.issuedAt = block.timestamp - 20;
        orderLock.deadline = block.timestamp - 1;
        _expectLockRevert(order, orderLock, IDeskBook.LockExpired.selector);
    }

    function test_RevertWhen_TheLockIsNotSignedByAllThreeOrIsOfAnotherOrder() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lockOf(order, 100, BEST);
        bytes32 digest = settlement.hashOrderLock(orderLock);
        bytes memory clientSig = _sign(keyOf[alice], orderLock.orderHash);
        bytes memory deskSig = _sign(deskKey, digest);
        bytes memory riskSig = _sign(riskKey, digest);

        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.lock(order, _sign(keyOf[bob], orderLock.orderHash), orderLock, deskSig, riskSig);
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.lock(order, clientSig, orderLock, riskSig, riskSig);
        vm.expectRevert(IDeskBook.BadRiskSignature.selector);
        settlement.lock(order, clientSig, orderLock, deskSig, deskSig);

        // A lock that names another order of the same client.
        Order memory other = _order(alice, STOCK, true, 100, WORST, RATE);
        _expectLockRevert(other, orderLock, IDeskBook.FillOfAnotherOrder.selector);
    }

    function test_RevertWhen_TheLocksRangeIsWorseThanTheOrderOrOutsideTheBand() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        _expectLockRevert(order, _lockOf(order, 100, WORST + YEN), IDeskBook.WorseThanWorstPrice.selector);
        _expectLockRevert(order, _lockOf(order, 100, STOCK_LOW - YEN), IDeskBook.PriceOutsideBand.selector);
        OrderLock memory orderLock = _lockOf(order, 100, BEST);
        orderLock.fxRate = FX_HIGH + 1;
        _expectLockRevert(order, orderLock, IDeskBook.FxOutsideBand.selector);
        _expectLockRevert(order, _lockOf(order, 0, BEST), IDeskBook.FillExceedsOrder.selector);
    }

    function test_ALockIsHeldToTheRulesOfAnOpening() public {
        // One account may use the whole budget, so that each rule below is the one that refuses.
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.AccountShare, 0, BPS);
        // Too little margin for the far end of the range.
        Order memory thin = _order(alice, STOCK, true, 100, WORST, _minMarginBps(STOCK, true, 100, BEST, FX_BASE));
        OrderLock memory thinLock = _lockOf(thin, 100, BEST);
        bytes32 digest = settlement.hashOrderLock(thinLock);
        bytes memory clientSig = _sign(keyOf[alice], thinLock.orderHash);
        bytes memory deskSig = _sign(deskKey, digest);
        bytes memory riskSig = _sign(riskKey, digest);
        vm.expectPartialRevert(IDeskBook.MarginInsufficient.selector);
        settlement.lock(thin, clientSig, thinLock, deskSig, riskSig);

        // More than the account holds free.
        Order memory large = _order(alice, STOCK, true, 1000, WORST, RATE);
        OrderLock memory largeLock = _lockOf(large, 1000, BEST);
        digest = settlement.hashOrderLock(largeLock);
        clientSig = _sign(keyOf[alice], largeLock.orderHash);
        deskSig = _sign(deskKey, digest);
        riskSig = _sign(riskKey, digest);
        vm.expectPartialRevert(bytes4(keccak256("InsufficientFree(uint256,uint256)")));
        settlement.lock(large, clientSig, largeLock, deskSig, riskSig);

        // A symbol that is not open, and an order that may only reduce.
        Order memory reduceOnly = _order(carol, STOCK, true, 100, WORST, RATE);
        reduceOnly.reduceOnly = true;
        _expectLockRevert(reduceOnly, _lockOf(reduceOnly, 100, BEST), IDeskBook.ReduceOnly.selector);
        _setState(STOCK, State.CloseOnly, Lock.None);
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        _expectLockRevert(order, _lockOf(order, 100, BEST), IDeskBook.SymbolNotOpen.selector);
    }

    /// @dev The order's worst price is the client's. It may lie across a step of the exchange's limits from a
    /// market that has not passed the step, where the scenario is worse than the side's count by more than
    /// a fill may be. An order must not fail for that: the lock is counted at that end, holds the room of
    /// it, and is not refused. The lock's own price is the desk's and is where the market is: there the
    /// lock is held to the count as a fill is.
    function test_ALockIsCountedAtTheOrdersWorstPrice_AndHeldToTheCountAtItsOwn() public {
        // The limit steps from 500 to 700 yen at 3,000. The sides are counted from 2,990: a long's scenario
        // from there ends at 1,240, and from 3,005 at 1,055, which is 185 yen worse. A quarter of the limit
        // is 175.
        uint256 below = 2990 * YEN;
        uint256 above = 3005 * YEN;
        _stepTo(STOCK, below);
        uint256 rate = _minMarginBps(STOCK, true, 100, above, FX_BASE) + 300;

        Order memory far = _order(alice, STOCK, true, 100, above, rate);
        _expectOneStepRevert(far, _fillOf(far, above, 100), IDeskBook.CountBehindThePrice.selector);

        Order memory order = _order(bob, STOCK, true, 100, above, rate);
        OrderLock memory orderLock = _lock(order, 100, below);
        uint256 held = settlement.lockOf(bob, STOCK).usage;
        _settleLocked(order, orderLock, _fillOf(order, below, 100));
        // The lock held the room of the far end, which is more than the fill at the market uses.
        assertGt(held, _position(bob, STOCK).usage);
        assertEq(settlement.budgetUsed(STOCK, 0), _position(bob, STOCK).usage);

        Order memory past = _order(carol, STOCK, true, 100, 3010 * YEN, rate);
        _expectLockRevert(past, _lockOf(past, 100, above), IDeskBook.CountBehindThePrice.selector);
    }

    function test_ALockIsHeldToTheBudgetAndToTheCapOnOpenNotional() public {
        // The cap on open notional leaves room for a fill at the lock's price, and not for one at the worst.
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.GlobalNotional, 0, DeskMath.notional(100, BEST, FX_BASE));
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        _expectLockRevert(order, _lockOf(order, 100, BEST), IDeskBook.GlobalCapExceeded.selector);

        // A budget of nothing: no room to hold.
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.SymbolBudget, STOCK_2, 0);
        Order memory other = _order(alice, STOCK_2, true, 1, type(uint64).max, RATE);
        other.worstPrice = _symbolDay(STOCK_2).base;
        OrderLock memory otherLock = _lockOf(other, 1, other.worstPrice);
        bytes32 digest = settlement.hashOrderLock(otherLock);
        bytes memory clientSig = _sign(keyOf[alice], otherLock.orderHash);
        bytes memory deskSig = _sign(deskKey, digest);
        bytes memory riskSig = _sign(riskKey, digest);
        vm.expectPartialRevert(IDeskBook.BudgetFull.selector);
        settlement.lock(other, clientSig, otherLock, deskSig, riskSig);
    }

    function test_ASessionKeysCapIsHeldAtTheFarEndOfTheLocksRange() public {
        (address key, uint256 sessionKey) = makeAddrAndKey("alice's session key");
        // The cap lets a fill at the lock's price through, and not one at the order's worst price.
        Session memory session = Session(alice, key, block.timestamp + 3600, DeskMath.notional(100, BEST, FX_BASE));
        settlement.registerSession(session, _sign(keyOf[alice], settlement.hashSession(session)));
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        _expectLockRevert(order, _lockOf(order, 100, BEST), sessionKey, IDeskBook.SessionCapExceeded.selector);

        Order memory inside = _order(alice, STOCK, true, 100, BEST, RATE);
        _sendLock(inside, _lockOf(inside, 100, BEST), sessionKey);
        assertEq(settlement.orderFilled(settlement.hashOrder(inside)), 100);
    }

    function test_TheCapOnOneSecondCountsTheLock_AndNotItsFill() public {
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.PerSecondNotional, 0, 10_000 * USD);

        // Ten index units are 4,069 dollars of notional.
        Order memory order = _order(alice, INDEX, true, 10, INDEX_BASE, 1200);
        OrderLock memory orderLock = _lock(order, 10, INDEX_BASE);
        assertEq(settlement.secondNotional(), 4_069_367_057);
        _trade(bob, INDEX, true, 10, INDEX_BASE, 1200);
        Order memory third = _order(carol, INDEX, true, 10, INDEX_BASE, 1200);
        _expectLockRevert(third, _lockOf(third, 10, INDEX_BASE), IDeskBook.PerSecondCapExceeded.selector);

        // The second is full. The fill that was locked in it settles all the same.
        _settleLocked(order, orderLock, _fillOf(order, INDEX_BASE, 10));
        assertEq(settlement.secondNotional(), 2 * 4_069_367_057);
        assertEq(_position(alice, INDEX).size, 10);
    }

    // ------------------------------------------------------------------ one lock at a time

    function test_OneLockStandsAtATime_AndNoFillInOneStepBesideIt() public {
        Order memory order = _order(alice, STOCK, true, 50, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 50, BEST);
        bytes32 firstHash = settlement.hashOrderLock(orderLock);
        uint256 held = settlement.lockOf(alice, STOCK).margin;

        Order memory second = _order(alice, STOCK, true, 50, WORST, RATE);
        _expectLockRevert(second, _lockOf(second, 50, BEST), IDeskBook.LockStands.selector);
        _expectOneStepRevert(second, _fillOf(second, STOCK_BASE, 50), IDeskBook.LockStands.selector);

        // Another symbol of hers and another account are free.
        Order memory other = _order(alice, INDEX, true, 1, INDEX_BASE, 1200);
        _lock(other, 1, INDEX_BASE);
        _trade(bob, STOCK, true, 50, STOCK_BASE, RATE);

        // When the lock's time is over, her next order ends it.
        vm.warp(orderLock.deadline + 1);
        Order memory third = _order(alice, STOCK, true, 50, WORST, RATE);
        OrderLock memory thirdLock = _lockOf(third, 50, BEST);
        bytes32 thirdHash = settlement.hashOrderLock(thirdLock);
        bytes memory clientSig = _sign(keyOf[alice], thirdLock.orderHash);
        bytes memory deskSig = _sign(deskKey, thirdHash);
        bytes memory riskSig = _sign(riskKey, thirdHash);
        vm.expectEmit(address(settlement));
        emit IDeskBook.LockReleased(alice, STOCK, firstHash, held);
        settlement.lock(third, clientSig, thirdLock, deskSig, riskSig);
        assertEq(settlement.lockOf(alice, STOCK).lockHash, thirdHash);
        _assertSolvent();
    }

    // ------------------------------------------------------------------ the release

    function test_AnyoneReleasesALockWhoseTimeIsOver_AlsoInAPause() public {
        uint256 freeBefore = vault.free(alice);
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        bytes32 lockHash = settlement.hashOrderLock(orderLock);
        uint256 held = settlement.lockOf(alice, STOCK).margin;

        vm.prank(carol);
        vm.expectRevert(IDeskBook.LockNotExpired.selector);
        settlement.releaseLock(alice, STOCK);

        vm.warp(orderLock.deadline + 1);
        vm.prank(ops.guardian);
        limits.pause();

        vm.expectEmit(address(settlement));
        emit IDeskBook.LockReleased(alice, STOCK, lockHash, held);
        vm.prank(carol);
        settlement.releaseLock(alice, STOCK);

        assertEq(vault.free(alice), freeBefore, "the margin is free again");
        assertEq(vault.locked(alice), 0);
        assertEq(settlement.budgetUsed(STOCK, 0), 0);
        assertEq(settlement.openNotional(), 0);
        assertEq(settlement.lockOf(alice, STOCK).lockHash, bytes32(0));
        vm.expectRevert(IDeskBook.NoLock.selector);
        settlement.releaseLock(alice, STOCK);
        _assertSolvent();
    }

    function test_TheDeskSignerReleasesALockEarly_AndThatLockOnly() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        _lock(order, 100, BEST);
        bytes32 first = settlement.lockOf(alice, STOCK).lockHash;
        bytes memory release = _sign(deskKey, settlement.hashLockRelease(first));

        bytes memory byTheWrongKey = _sign(riskKey, settlement.hashLockRelease(first));
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.releaseLockEarly(alice, STOCK, byTheWrongKey);

        settlement.releaseLockEarly(alice, STOCK, release);
        assertEq(settlement.lockOf(alice, STOCK).lockHash, bytes32(0));
        assertEq(vault.locked(alice), 0);

        // A new order and a new lock. The release of the first does not end the second.
        Order memory next = _order(alice, STOCK, true, 100, WORST, RATE);
        _lock(next, 100, BEST);
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.releaseLockEarly(alice, STOCK, release);

        // Where no lock stands there is nothing to release.
        bytes memory ofNothing = _sign(deskKey, settlement.hashLockRelease(bytes32(0)));
        vm.expectRevert(IDeskBook.NoLock.selector);
        settlement.releaseLockEarly(bob, STOCK, ofNothing);
    }

    // ------------------------------------------------------------------ the fill

    function test_RevertWhen_TheFillIsNotInsideItsLock() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 60, BEST);

        _expectFillRevert(order, orderLock, _fillOf(order, STOCK_BASE, 61), IDeskBook.OutsideLock.selector);
        _expectFillRevert(order, orderLock, _fillOf(order, STOCK_BASE, 0), IDeskBook.OutsideLock.selector);
        _expectFillRevert(order, orderLock, _fillOf(order, BEST - YEN, 60), IDeskBook.OutsideLock.selector);
        _expectFillRevert(order, orderLock, _fillOf(order, WORST + YEN, 60), IDeskBook.WorseThanWorstPrice.selector);
        _expectFillRevert(
            order, orderLock, _fill(orderLock.orderHash, STOCK_BASE, 60, FX_BASE + 1), IDeskBook.OutsideLock.selector
        );

        // A lock that was not made: the same order with another size.
        _expectFillRevert(order, _lockOf(order, 100, BEST), _fillOf(order, STOCK_BASE, 60), IDeskBook.NoLock.selector);
        // A fill of another order, and an order that is not the lock's.
        Order memory second = _order(alice, STOCK, true, 100, WORST, RATE);
        _expectFillRevert(order, orderLock, _fillOf(second, STOCK_BASE, 60), IDeskBook.FillOfAnotherOrder.selector);
        _expectFillRevert(second, orderLock, _fillOf(order, STOCK_BASE, 60), IDeskBook.FillOfAnotherOrder.selector);

        // A fill needs the desk's two signatures like any other.
        Fill memory fill = _fillOf(order, STOCK_BASE, 60);
        bytes memory deskSig = _sign(deskKey, settlement.hashFill(fill));
        vm.expectRevert(IDeskBook.BadRiskSignature.selector);
        settlement.settleLocked(order, orderLock, fill, deskSig, deskSig);

        // After the lock's deadline nothing settles under it.
        vm.warp(orderLock.deadline + 1);
        _expectFillRevert(order, orderLock, _fillOf(order, STOCK_BASE, 60), IDeskBook.LockExpired.selector);
    }

    function test_AFillSettlesThoughTheSymbolWasFrozenAfterTheLock() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        _setState(STOCK, State.Frozen, Lock.None);

        // In one step nothing opens in the symbol now.
        Order memory second = _order(bob, STOCK, true, 100, STOCK_BASE, RATE);
        _expectOneStepRevert(second, _fillOf(second, STOCK_BASE, 100), IDeskBook.SymbolNotOpen.selector);

        // The desk has hedged the locked order, and its fill settles.
        _settleLocked(order, orderLock, _fillOf(order, STOCK_BASE, 100));
        assertEq(_position(alice, STOCK).size, 100);
    }

    function test_RevertWhen_TheDeskIsPausedBetweenTheLockAndTheFill() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        vm.prank(ops.guardian);
        limits.pause();

        _expectFillRevert(order, orderLock, _fillOf(order, STOCK_BASE, 100), IDeskBook.IsPaused.selector);
        Order memory second = _order(bob, STOCK, true, 100, WORST, RATE);
        _expectLockRevert(second, _lockOf(second, 100, BEST), IDeskBook.IsPaused.selector);

        // The lock is released in the pause, and the margin is free again.
        _releaseEarly(alice, STOCK);
        assertEq(vault.locked(alice), 0);
    }

    function test_AFillIsHeldToTheMarginRuleOfItsOwnMoment_OutOfWhatTheLockHolds() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        IDeskBook.StandingLock memory standing = settlement.lockOf(alice, STOCK);
        uint256 freeWithLock = vault.free(alice);

        // Tomorrow's band is announced in between, far lower. From now on a long needs more margin.
        _announce(STOCK, 2900 * YEN);
        uint256 notional = DeskMath.notional(50, STOCK_BASE, FX_BASE);
        uint256 byTheOrdersRate = DeskMath.share(notional, RATE);
        uint256 required = settlement.requiredMargin(STOCK, true, 50, STOCK_BASE, notional);
        assertGt(required, byTheOrdersRate);
        assertLt(required, standing.margin);

        _settleLocked(order, orderLock, _fillOf(order, STOCK_BASE, 50));
        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.margin, required, "the rest came out of what the lock held");
        assertEq(vault.locked(alice), required);
        assertEq(vault.free(alice), freeWithLock + standing.margin - required);
        assertFalse(settlement.isReducible(alice, STOCK, STOCK_BASE, FX_BASE));
        // The room is counted new for the fill, in place of what the lock held.
        assertEq(settlement.budgetUsed(STOCK, 0), position.usage);
        assertEq(settlement.openNotional(), notional);
        _assertSolvent();
    }

    function test_WhereTheLockHoldsTooLittleForTheNewBandTheFillLandsWithAllOfIt() public {
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        IDeskBook.StandingLock memory standing = settlement.lockOf(alice, STOCK);
        uint256 freeWithLock = vault.free(alice);
        _announce(STOCK, 2900 * YEN);

        // The whole size at the worst price: the lock holds exactly this fill's share and no more.
        _settleLocked(order, orderLock, _fillOf(order, WORST, 100));
        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.size, 100, "the fill is not refused: the desk has hedged");
        assertEq(position.margin, standing.margin);
        assertEq(vault.free(alice), freeWithLock);
        // The band rule deals with it from here, as with any position the announcement left short.
        assertTrue(settlement.isReducible(alice, STOCK, WORST, FX_BASE));
    }

    // ------------------------------------------------------------------ an order that reduces

    function test_ALockForAnOrderThatReducesHoldsNoMargin() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, RATE);
        _trade(bob, STOCK, true, 100, STOCK_BASE, RATE);
        uint256 lockedBefore = vault.locked(alice);
        uint256 usedBefore = settlement.budgetUsed(STOCK, 0);

        // She sells no lower than 3,400. No more can be locked than she holds.
        Order memory tooMuch = _order(alice, STOCK, false, 101, BEST, 0);
        _expectLockRevert(tooMuch, _lockOf(tooMuch, 101, WORST), IDeskBook.ExceedsPosition.selector);
        Order memory order = _order(alice, STOCK, false, 60, BEST, 0);
        OrderLock memory orderLock = _lock(order, 60, WORST);

        IDeskBook.StandingLock memory standing = settlement.lockOf(alice, STOCK);
        assertFalse(standing.opens);
        assertEq(uint256(standing.margin) + standing.usage + standing.notional, 0);
        assertEq(vault.locked(alice), lockedBefore);
        assertEq(settlement.budgetUsed(STOCK, 0), usedBefore);

        _settleLocked(order, orderLock, _fillOf(order, 3430 * YEN, 60));
        _trade(bob, STOCK, false, 60, 3430 * YEN, 0);
        _assertSamePosition(alice, bob, STOCK);
        assertEq(_position(alice, STOCK).size, 40);
        _assertSolvent();
    }

    // ------------------------------------------------------------------ the least margin a position carries

    /// @dev The least margin is an amount, and an order carries a rate. A lock sets the amount aside where
    /// the rate gives less, and a fill of any part of it lands with the least margin, as a fill in one step
    /// does: a hedge that is done never meets a position that is too small for its margin.
    function test_ALockSetsTheLeastMarginAside_AndAPartOfItLandsWithIt() public {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.MinMargin, 0, LEAST_MARGIN);

        // A hundred shares at 25% carry about 540 by the order's rate.
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        assertEq(settlement.lockOf(alice, STOCK).margin, LEAST_MARGIN);
        assertEq(vault.locked(alice), LEAST_MARGIN);

        _settleLocked(order, orderLock, _fillOf(order, 3440 * YEN, 30));
        assertEq(_position(alice, STOCK).margin, LEAST_MARGIN);
        assertEq(vault.locked(alice), LEAST_MARGIN);
        _trade(bob, STOCK, true, 30, 3440 * YEN, RATE);
        _assertSamePosition(alice, bob, STOCK);
        _assertSolvent();
    }

    /// @dev The condition the least margin was approved on: the lock reserves what a fill needs on top of
    /// the order's rate. A client who moves every free dollar away after the lock does not make the fill
    /// fail. It lands with the least margin, out of what the lock holds. In one step the same fill, after
    /// the same move, finds nothing to take the difference from.
    function test_TheLockReservesTheLeastMargin_AndFreeCollateralMovedAwayDoesNotReachTheFill() public {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.MinMargin, 0, LEAST_MARGIN);
        // Alice holds a position in the index besides, into which she can move what is free.
        _trade(alice, INDEX, true, 1, INDEX_BASE, 2500);
        // A hundred shares at 25% carry about 540 by the order's rate, at the dearer end of the lock's range.
        Order memory order = _order(alice, STOCK, true, 100, WORST, RATE);
        uint256 byRate = (DeskMath.notional(100, WORST, FX_BASE) * RATE) / BPS;
        assertLt(byRate, 541 * USD);
        assertGt(byRate, 539 * USD);

        // In one step: she moves everything away first, and the fill is refused for the whole least margin.
        uint256 oneStep = vm.snapshotState();
        vm.startPrank(alice);
        settlement.addMargin(INDEX, vault.free(alice));
        vm.stopPrank();
        Fill memory refused = _fillOf(order, 3440 * YEN, 30);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(refused);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(abi.encodeWithSelector(MarginVault.InsufficientFree.selector, LEAST_MARGIN, 0));
        settlement.settle(order, clientSig, refused, deskSig, riskSig);
        vm.revertToState(oneStep);

        // Under a lock: the lock takes the least margin out of her free collateral, not the rate's 540.
        uint256 lockedBefore = vault.locked(alice);
        OrderLock memory orderLock = _lock(order, 100, BEST);
        assertEq(settlement.lockOf(alice, STOCK).margin, LEAST_MARGIN);
        assertEq(vault.locked(alice), lockedBefore + LEAST_MARGIN);
        // She moves every dollar that is still free into the other position. The desk has hedged by now.
        vm.startPrank(alice);
        settlement.addMargin(INDEX, vault.free(alice));
        vm.stopPrank();
        assertEq(vault.free(alice), 0);

        // The fill of a part settles, and the position carries the least margin: all of it came from the lock.
        _settleLocked(order, orderLock, _fillOf(order, 3440 * YEN, 30));
        assertEq(_position(alice, STOCK).size, 30);
        assertEq(_position(alice, STOCK).margin, LEAST_MARGIN);
        assertEq(vault.free(alice), 0);
        _assertSolvent();
    }

    /// @dev A client's order that reduces leaves the least margin on the position, or closes it. The lock
    /// decides that, for its whole size: the fill that follows is not refused.
    function test_ALockForAReductionLeavesTheLeastMargin_OrItsOrderClosesThePosition() public {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.MinMargin, 0, LEAST_MARGIN);
        // Three hundred shares at full leverage carry about 1,430.
        _trade(carol, STOCK, true, 300, STOCK_BASE, _minMarginBps(STOCK, true, 300, STOCK_BASE, FX_BASE));
        assertGt(_position(carol, STOCK).margin, LEAST_MARGIN);

        // Selling a hundred would leave two thirds of that, about 953.
        Order memory part = _order(carol, STOCK, false, 100, BEST, 0);
        _expectLockRevert(part, _lockOf(part, 100, WORST), IDeskBook.BelowLeastMargin.selector);

        // An order for all of it is locked and filled in parts: what stands between two is on its way out.
        Order memory all = _order(carol, STOCK, false, 300, BEST, 0);
        OrderLock memory first = _lock(all, 100, WORST);
        _settleLocked(all, first, _fillOf(all, 3430 * YEN, 100));
        assertEq(_position(carol, STOCK).size, 200);
        assertLt(_position(carol, STOCK).margin, LEAST_MARGIN);
        OrderLock memory second = _lock(all, 200, WORST);
        _settleLocked(all, second, _fillOf(all, 3430 * YEN, 200));
        assertEq(_position(carol, STOCK).size, 0);
        assertEq(vault.locked(carol), 0);
        _assertSolvent();
    }

    /// @dev What desk capital may become clients' profit in an hour has a ceiling, and a fill that would
    /// pass it reverts. A fill that is hedged must not meet a ceiling that is full, so its lock holds the
    /// most it can pay.
    function test_ALockForAReductionHoldsTheProfitItsFillCanPay() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        // She sells no lower than 66,000, and a fill may give her up to 66,300.
        Order memory order = _order(alice, INDEX, false, 10, 66_000 * YEN, 0);
        OrderLock memory orderLock = _lock(order, 10, 66_300 * YEN);
        uint256 most = uint256(DeskMath.pnl(true, 10, INDEX_BASE, 66_300 * YEN, FX_BASE));
        assertGt(most, 0);
        assertEq(settlement.lockOf(alice, INDEX).credit, most);
        assertEq(vault.creditedLastHour(), most);

        // The fill pays less than that. What it did not pay is given back.
        _settleLocked(order, orderLock, _fillOf(order, 66_100 * YEN, 10));
        uint256 paid = uint256(DeskMath.pnl(true, 10, INDEX_BASE, 66_100 * YEN, FX_BASE));
        assertEq(vault.creditedLastHour(), paid);
        assertEq(vault.free(alice), 5000 * USD + paid);
        _assertSolvent();
    }

    function test_AReleasedLockGivesBackTheProfitItHeld_AndAFullCeilingRefusesTheLock() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        Order memory order = _order(alice, INDEX, false, 10, 66_000 * YEN, 0);
        _lock(order, 10, 66_300 * YEN);
        assertGt(vault.creditedLastHour(), 0);
        _releaseEarly(alice, INDEX);
        assertEq(vault.creditedLastHour(), 0);

        // With the hour's ceiling used up, the lock is refused, before any hedge.
        vm.prank(address(settlement));
        vault.holdCredit(100_000 * USD);
        Order memory next = _order(alice, INDEX, false, 10, 66_000 * YEN, 0);
        OrderLock memory nextLock = _lockOf(next, 10, 66_300 * YEN);
        bytes32 digest = settlement.hashOrderLock(nextLock);
        bytes memory clientSig = _sign(keyOf[alice], nextLock.orderHash);
        bytes memory deskSig = _sign(deskKey, digest);
        bytes memory riskSig = _sign(riskKey, digest);
        vm.expectPartialRevert(bytes4(keccak256("CreditCeilingReached(uint256,uint256)")));
        settlement.lock(next, clientSig, nextLock, deskSig, riskSig);

        // A lock for a sale at a loss holds nothing, and is taken.
        Order memory atALoss = _order(alice, INDEX, false, 10, 64_000 * YEN, 0);
        _lock(atALoss, 10, 64_500 * YEN);
        assertEq(settlement.lockOf(alice, INDEX).credit, 0);
    }

    function test_RevertWhen_LockingAReductionInAFrozenSymbol() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, RATE);
        _setState(STOCK, State.Frozen, Lock.None);
        Order memory order = _order(alice, STOCK, false, 60, BEST, 0);
        _expectLockRevert(order, _lockOf(order, 60, WORST), IDeskBook.SymbolFrozen.selector);
    }

    // ------------------------------------------------------------------ the currency pair

    function test_TheCurrencyPairsFillConvertsAtItsOwnPriceInsideTheLock() public {
        uint256 worst = FX_BASE + 2000;
        uint256 best = FX_BASE - 2000;
        uint256 rate = _minMarginBps(FX, true, 1000, worst, worst) + 100;
        Order memory order = _order(alice, FX, true, 1000, worst, rate);

        // The pair's price is its FX rate. Its lock names its price as its rate and leaves no number free.
        OrderLock memory orderLock = _lockOf(order, 1000, best);
        _expectLockRevert(order, orderLock, IDeskBook.FxRateIsNotThePrice.selector);
        orderLock.fxRate = best;
        _sendLock(order, orderLock, keyOf[alice]);
        // A thousand dollars of the pair are a thousand dollars at every price of the range.
        assertEq(settlement.lockOf(alice, FX).notional, 1000 * USD);

        // A fill anywhere in the range converts at its own price, and at no other rate.
        uint256 price = FX_BASE + 700;
        _expectFillRevert(
            order, orderLock, _fill(orderLock.orderHash, price, 1000, best), IDeskBook.FxRateIsNotThePrice.selector
        );
        _settleLocked(order, orderLock, _fill(orderLock.orderHash, price, 1000, price));
        _trade2(bob, 1000, price, rate);
        _assertSamePosition(alice, bob, FX);
        assertEq(_position(alice, FX).entryPrice, price);
    }

    /// @dev The same fill of the pair in one step.
    function _trade2(address trader, uint256 size, uint256 price, uint256 rate) internal {
        Order memory order = _order(trader, FX, true, size, price, rate);
        _settle(order, _fill(settlement.hashOrder(order), price, size, price));
    }

    // ------------------------------------------------------------------ forced actions and the hatch

    function test_AForcedReductionDoesNotWaitForALock_AndEndsIt() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, _minMarginBps(STOCK, true, 100, STOCK_BASE, FX_BASE));
        // An order of one share on its way must not keep a position that is due from being reduced.
        Order memory order = _order(alice, STOCK, true, 1, WORST, 5000);
        OrderLock memory orderLock = _lock(order, 1, BEST);
        bytes32 lockHash = settlement.hashOrderLock(orderLock);
        uint256 freeWithLock = vault.free(alice);
        uint256 held = settlement.lockOf(alice, STOCK).margin;
        assertGt(held, 0);

        _announce(STOCK, 2900 * YEN);
        assertTrue(settlement.isReducible(alice, STOCK, 2900 * YEN, FX_BASE));
        (uint256 nonce, Fill memory forced) =
            _forcedFill(settlement.FORCE_REDUCE(), alice, STOCK, 2900 * YEN, 64, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(forced);
        vm.expectEmit(address(settlement));
        emit IDeskBook.LockReleased(alice, STOCK, lockHash, held);
        settlement.forceReduce(alice, STOCK, nonce, forced, deskSig, riskSig);

        assertEq(_position(alice, STOCK).size, 36);
        assertEq(settlement.lockOf(alice, STOCK).lockHash, bytes32(0));
        assertEq(vault.free(alice), freeWithLock + held, "the lock's margin is free again");
        assertEq(vault.locked(alice), _position(alice, STOCK).margin);
        // The fill of the ended lock no longer settles. Its hedge is the desk's to close.
        _expectFillRevert(order, orderLock, _fillOf(order, STOCK_BASE, 1), IDeskBook.NoLock.selector);
        _assertSolvent();
    }

    function test_ATakeoverEndsTheLockThatStandsOnThePosition() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, _minMarginBps(STOCK, true, 100, STOCK_BASE, FX_BASE));
        Order memory order = _order(alice, STOCK, false, 1, BEST, 0);
        _lock(order, 1, WORST);

        _setState(STOCK, State.Frozen, Lock.Down);
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_LOW);
        (uint256 nonce, Fill memory fill) = _forcedFill(settlement.TAKE_OVER(), alice, STOCK, 2218 * YEN, 100, FX_BASE);
        fill.hedgeRef = bytes32(0);
        fill.path = 0;
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.takeOver(alice, STOCK, nonce, fill, deskSig, riskSig);

        assertEq(settlement.lockOf(alice, STOCK).lockHash, bytes32(0));
        assertEq(_position(alice, STOCK).size, 0);
        assertEq(vault.locked(alice), 0);
        assertEq(settlement.takeoverBookOf(STOCK, true).size, 100);
    }

    function test_TheHatchWaitsForALockThatStands_AndEndsOneThatIsOver() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        vm.warp(START + DAY + 3601);
        assertFalse(recon.alive());

        // The desk still locks a sale of hers.
        Order memory order = _order(alice, INDEX, false, 4, INDEX_BASE, 0);
        OrderLock memory orderLock = _lock(order, 4, INDEX_BASE);
        vm.prank(alice);
        vm.expectRevert(IDeskBook.LockStands.selector);
        settlement.escapeClose(INDEX);

        // Half a minute later the lock's time is over, and the hatch ends it.
        vm.warp(orderLock.deadline + 1);
        vm.prank(alice);
        settlement.escapeClose(INDEX);
        assertEq(_position(alice, INDEX).size, 0);
        assertEq(settlement.lockOf(alice, INDEX).lockHash, bytes32(0));
        assertEq(vault.locked(alice), 0);
        _assertSolvent();
    }
}
