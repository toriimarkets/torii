// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../src/DeskBook.sol";
import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {CloseRequest, Fill, Lock, Order, Session, State} from "../src/DeskTypes.sol";
import {LimitTable} from "../src/LimitTable.sol";
import {ReconAttestor} from "../src/ReconAttestor.sol";
import {DeskFixture} from "./DeskFixture.sol";

/// @notice The way out of a position that does not depend on the desk: a client asks the desk to close,
/// the desk answers with a fill of its own, and if the position still stands two simulated days later the
/// escape hatch is open for it, whatever state the desk is in.
contract ExitTest is DeskFixture {
    function _closeOnRequest(address account, uint256 symbolId, uint256 size, uint256 price) internal {
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.CLOSE_ON_REQUEST(), account, symbolId, price, size, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.closeOnRequest(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _expectCloseOnRequestRevert(address account, uint256 symbolId, uint256 size, bytes4 err) internal {
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.CLOSE_ON_REQUEST(), account, symbolId, STOCK_BASE, size, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(err);
        settlement.closeOnRequest(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _request(address trader, uint256 symbolId) internal {
        vm.prank(trader);
        settlement.requestClose(symbolId);
    }

    /// @dev The line of the last statement on a stock: whether it closed locked, and at which limit.
    function _lockOf(uint256 symbolId) internal view returns (Lock locked) {
        (locked,) = recon.closedLockedOf(symbolId);
    }

    // ------------------------------------------------------------------ the second review's findings

    /// @dev F-35. The key that pauses can also freeze any stock with a lock, at a limit or not. A position on
    /// the locked side then left through the hatch at the far end of the band and not at the mark: one key
    /// set the price of the exit it forced. The far end is taken only where a second key has said that the
    /// stock closed at that limit. The independent review's test, as it wrote it.
    function test_F35_APauseAndAFreezeByOneKeyCostAFullyMarginedClientNothingWhenTheMarketDidNotMove() public {
        // Alice is long a hundred shares at full leverage. The stock does not move for the whole test.
        _openAtFullLeverage(alice, STOCK, true, 100, STOCK_BASE);
        uint256 margin = _position(alice, STOCK).margin;
        assertEq(vault.free(alice) + margin, 5000 * USD);

        // The guardian's key, alone: a pause, and a freeze of the stock "locked at its lower limit".
        vm.startPrank(ops.guardian);
        limits.pause();
        limits.tightenState(STOCK, State.Frozen, Lock.Down);
        vm.stopPrank();

        // Alice asks the desk to close. In a pause nobody can answer. Statements keep coming, each marks the
        // stock where it has been all along, and the kernel rolls each day from the same close.
        _request(alice, STOCK);
        _startDay(1);
        _startDay(2);
        assertEq(recon.markOf(STOCK), STOCK_BASE, "the mark is where she bought");
        assertTrue(recon.alive());
        assertTrue(_lockOf(STOCK) == Lock.None, "no statement says it closed locked");

        vm.prank(alice);
        settlement.escapeClose(STOCK);
        assertEq(vault.free(alice), 5000 * USD, "the exit cost her margin although the price never moved");
    }

    /// @dev The same without the lock: the control.
    function test_F35_APauseAloneLeavesTheExitAtTheMark() public {
        _openAtFullLeverage(alice, STOCK, true, 100, STOCK_BASE);
        vm.startPrank(ops.guardian);
        limits.pause();
        limits.tightenState(STOCK, State.Frozen, Lock.None);
        vm.stopPrank();
        _request(alice, STOCK);
        _startDay(1);
        _startDay(2);
        vm.prank(alice);
        settlement.escapeClose(STOCK);
        assertEq(vault.free(alice), 5000 * USD);
    }

    /// @dev F-36. Once a request is two simulated days old and a statement has followed, the hatch is open for
    /// the position at the last mark. A position grown behind the request would leave at a mark that the
    /// price of the moment has left. So the contract adds nothing to a position while its request stands.
    /// From the independent review's test, which also took a request that ended with the increase.
    function test_F36_NothingIsAddedToAPositionWhileItsRequestStands() public {
        // One unit of the index, and a request that nobody answers for two simulated days.
        _trade(alice, INDEX, true, 1, INDEX_BASE, 1200);
        _request(alice, INDEX);
        _startDay(1);
        _startDay(2);

        // Twenty more, signed by both keys as any order: refused.
        Order memory order = _order(alice, INDEX, true, 20, INDEX_BASE, 1200);
        Fill memory fill = _fill(settlement.hashOrder(order), INDEX_BASE, 20, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.CloseRequestStands.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        assertEq(_position(alice, INDEX).size, 1);

        // Taken back, the request no longer stands, and the position may grow.
        vm.prank(alice);
        settlement.cancelCloseRequest(INDEX);
        _trade(alice, INDEX, true, 20, INDEX_BASE, 1200);
        assertEq(_position(alice, INDEX).size, 21);
        assertEq(_position(alice, INDEX).closeRequestedAt, 0);
    }

    /// @dev F-45. The desk closes its hedge before the fill of a close on request is sent. When the hour's
    /// ceiling on credit was nearly full, another account's profit between the two made that fill fail after
    /// the hedge. The desk locks the close first, and the lock holds what its fill can pay of the ceiling.
    /// From the independent review's test on the desk's services, here on the contracts.
    function test_F45_ALockedCloseOnRequestSettlesWhenAnotherProfitFillsTheHourMeanwhile() public {
        vm.prank(address(timelock));
        vault.setCreditCeiling(100 * USD);
        _trade(alice, STOCK, true, 100, STOCK_BASE, 5000);
        _trade(bob, STOCK, true, 100, STOCK_BASE, 5000);
        _request(alice, STOCK);
        // The stock is 100 yen higher: each long shows about 62.61 of profit.
        uint256 higher = STOCK_BASE + 100 * YEN;
        uint256 profit = uint256(DeskMath.pnl(true, 100, STOCK_BASE, higher, FX_BASE));

        // Without a lock the race: bob takes his profit first, and alice's close then meets a full hour.
        uint256 unlocked = vm.snapshotState();
        _trade(bob, STOCK, false, 100, higher, 0);
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.CLOSE_ON_REQUEST(), alice, STOCK, higher, 100, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectPartialRevert(bytes4(keccak256("CreditCeilingReached(uint256,uint256)")));
        settlement.closeOnRequest(alice, STOCK, nonce, fill, deskSig, riskSig);
        vm.revertToState(unlocked);

        // With it: the lock holds alice's profit, so bob's sale is what meets the full hour.
        (nonce, fill) = _forcedFill(settlement.LOCK_CLOSE_ON_REQUEST(), alice, STOCK, higher, 100, FX_BASE);
        fill.hedgeRef = bytes32(0);
        (deskSig, riskSig) = _deskAndRisk(fill);
        settlement.lockCloseOnRequest(alice, STOCK, nonce, fill, deskSig, riskSig);
        assertEq(vault.creditedLastHour(), profit, "the lock holds the profit its fill can pay");
        IDeskBook.ReductionHold memory hold = settlement.reductionHoldOf(alice, STOCK);
        assertEq(hold.credit, profit);
        assertEq(hold.price, higher);
        assertEq(hold.fxRate, FX_BASE);
        assertEq(_position(alice, STOCK).lockedFor, 2, "a lock of a close on request");
        Order memory sale = _order(bob, STOCK, false, 100, higher, 0);
        Fill memory sold = _fill(settlement.hashOrder(sale), higher, 100, FX_BASE);
        (deskSig, riskSig) = _deskAndRisk(sold);
        bytes memory clientSig = _sign(keyOf[bob], settlement.hashOrder(sale));
        vm.expectPartialRevert(bytes4(keccak256("CreditCeilingReached(uint256,uint256)")));
        settlement.settle(sale, clientSig, sold, deskSig, riskSig);

        uint256 before = vault.free(alice);
        _closeOnRequest(alice, STOCK, 100, higher);
        assertEq(_position(alice, STOCK).size, 0);
        assertEq(vault.creditedLastHour(), profit, "what the lock held made way for what the fill paid");
        assertGt(vault.free(alice), before + profit);
        assertEq(settlement.reductionHoldOf(alice, STOCK).price, 0, "a used lock holds nothing");
    }

    /// @dev Under its lock a close on request settles after the request was taken back, at the lock's price
    /// or worse for the client and at its rate. Anything else is not under the lock: with no request it is
    /// refused.
    function test_F45_AFillUnderTheLockOfACloseIsHeldToTheLocksPrice() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, 5000);
        _lockClose(alice, 100, STOCK_BASE, IDeskBook.NoCloseRequest.selector);
        _request(alice, STOCK);
        _lockClose(alice, 100, STOCK_BASE, bytes4(0));
        vm.prank(alice);
        settlement.cancelCloseRequest(STOCK);
        // A fill issued in the second of the taking back would settle by that rule alone.
        vm.warp(block.timestamp + 1);

        // A higher price is better for the long than the lock's: not under the lock, and no request stands.
        uint256 snap = vm.snapshotState();
        _expectCloseAtRevert(alice, 100, STOCK_BASE + 1 * YEN, FX_BASE, IDeskBook.NoCloseRequest.selector);
        vm.revertToState(snap);
        // Another rate is not under the lock either.
        _expectCloseAtRevert(alice, 100, STOCK_BASE, FX_BASE + 1, IDeskBook.NoCloseRequest.selector);
        vm.revertToState(snap);
        // At the lock's price it settles.
        _closeOnRequest(alice, STOCK, 100, STOCK_BASE);
        assertEq(_position(alice, STOCK).size, 0);
    }

    /// @param err The error the lock is refused with. None: it is made.
    function _lockClose(address account, uint256 size, uint256 price, bytes4 err) internal {
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.LOCK_CLOSE_ON_REQUEST(), account, STOCK, price, size, FX_BASE);
        fill.hedgeRef = bytes32(0);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        if (err != bytes4(0)) vm.expectRevert(err);
        settlement.lockCloseOnRequest(account, STOCK, nonce, fill, deskSig, riskSig);
    }

    function _expectCloseAtRevert(address account, uint256 size, uint256 price, uint256 fxRate, bytes4 err) internal {
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.CLOSE_ON_REQUEST(), account, STOCK, price, size, fxRate);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(err);
        settlement.closeOnRequest(account, STOCK, nonce, fill, deskSig, riskSig);
    }

    // ------------------------------------------------------------------ the request

    function test_ARequestToCloseExistsOnlyForAPositionAndEndsWithIt() public {
        vm.prank(alice);
        vm.expectRevert(IDeskBook.NoPosition.selector);
        settlement.requestClose(STOCK);

        _trade(alice, STOCK, true, 100, STOCK_BASE, 2500);
        vm.expectEmit(address(settlement));
        emit IDeskBook.CloseRequested(alice, STOCK);
        vm.prank(alice);
        settlement.requestClose(STOCK);
        uint256 asked = block.timestamp;
        assertEq(_position(alice, STOCK).closeRequestedAt, asked);

        // A request that stands keeps its clock.
        vm.warp(asked + 100);
        _request(alice, STOCK);
        assertEq(_position(alice, STOCK).closeRequestedAt, asked);

        // It can be taken back.
        vm.expectEmit(address(settlement));
        emit IDeskBook.CloseRequestTakenBack(alice, STOCK);
        vm.prank(alice);
        settlement.cancelCloseRequest(STOCK);
        assertEq(_position(alice, STOCK).closeRequestedAt, 0);
        vm.prank(alice);
        vm.expectRevert(IDeskBook.NoCloseRequest.selector);
        settlement.cancelCloseRequest(STOCK);

        // It ends with the position: the next position of the account has no request.
        _request(alice, STOCK);
        _trade(alice, STOCK, false, 100, STOCK_BASE, 0);
        _trade(alice, STOCK, true, 100, STOCK_BASE, 2500);
        assertEq(_position(alice, STOCK).closeRequestedAt, 0);
    }

    function test_ARequestSignedByTheClientIsSubmittedByAnyone() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, 2500);
        CloseRequest memory request = CloseRequest(alice, STOCK, true, 1, block.timestamp + 60);
        bytes memory signature = _sign(keyOf[alice], settlement.hashCloseRequest(request));

        bytes memory notHers = _sign(keyOf[bob], settlement.hashCloseRequest(request));
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.requestCloseFor(request, notHers);

        vm.prank(carol);
        settlement.requestCloseFor(request, signature);
        assertEq(_position(alice, STOCK).closeRequestedAt, block.timestamp);
        vm.expectRevert(IDeskBook.AlreadyUsed.selector);
        settlement.requestCloseFor(request, signature);

        // A session key takes the request back.
        (address key, uint256 sessionKey) = makeAddrAndKey("alice's session key");
        Session memory session = Session(alice, key, block.timestamp + 3600, 10_000 * USD);
        settlement.registerSession(session, _sign(keyOf[alice], settlement.hashSession(session)));
        CloseRequest memory back = CloseRequest(alice, STOCK, false, 2, block.timestamp + 60);
        settlement.requestCloseFor(back, _sign(sessionKey, settlement.hashCloseRequest(back)));
        assertEq(_position(alice, STOCK).closeRequestedAt, 0);

        // A session key that has ended signs for nobody.
        CloseRequest memory afterTheKey = CloseRequest(alice, STOCK, true, 4, block.timestamp + 7200);
        bytes memory byTheKey = _sign(sessionKey, settlement.hashCloseRequest(afterTheKey));
        vm.warp(block.timestamp + 3601);
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.requestCloseFor(afterTheKey, byTheKey);

        CloseRequest memory late = CloseRequest(alice, STOCK, true, 3, block.timestamp - 1);
        bytes memory lateSignature = _sign(keyOf[alice], settlement.hashCloseRequest(late));
        vm.expectRevert(IDeskBook.RequestExpired.selector);
        settlement.requestCloseFor(late, lateSignature);
    }

    // ------------------------------------------------------------------ the desk's answer

    function test_TheDeskClosesAPositionOnRequestAlsoInAFrozenSymbol() public {
        _trade(bob, STOCK, true, 100, STOCK_BASE, 2500);
        uint256 margin = _position(bob, STOCK).margin;
        uint256 freeBefore = vault.free(bob);
        vm.prank(ops.guardian);
        limits.tightenState(STOCK, State.Frozen, Lock.None);

        // Bob's own order to close is refused in the frozen symbol, and the desk needs his request.
        Order memory order = _order(bob, STOCK, false, 100, STOCK_BASE, 0);
        Fill memory refused = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(refused);
        bytes memory clientSig = _sign(keyOf[bob], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.SymbolFrozen.selector);
        settlement.settle(order, clientSig, refused, deskSig, riskSig);
        _expectCloseOnRequestRevert(bob, STOCK, 60, IDeskBook.NoCloseRequest.selector);

        _request(bob, STOCK);
        uint256 asked = block.timestamp;
        vm.warp(asked + 20);
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.CLOSE_ON_REQUEST(), bob, STOCK, STOCK_BASE, 60, FX_BASE);
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.expectEmit(address(settlement));
        emit IDeskBook.Filled(
            fill.orderHash, bob, STOCK, false, 60, STOCK_BASE, FX_BASE, fill.path, fill.hedgeRef, bytes32(0), 0
        );
        settlement.closeOnRequest(bob, STOCK, nonce, fill, deskSig, riskSig);

        // A part is closed, with no fee, and the margin of that part is free again.
        IDeskBook.Position memory position = _position(bob, STOCK);
        assertEq(position.size, 40);
        assertEq(vault.free(bob), freeBefore + (margin * 60) / 100);
        assertEq(position.closeRequestedAt, asked, "a partial answer does not start the clock again");
        _assertSolvent();
    }

    /// @dev The race. The desk closes its hedge for a request before its fill reaches the chain. A client
    /// who took the request back in between made the fill fail, and the desk put its hedge back at its own
    /// cost, round after round.
    function test_AFillIssuedBeforeTheRequestWasTakenBackStillSettles() public {
        _trade(bob, STOCK, true, 100, STOCK_BASE, 2500);
        _request(bob, STOCK);
        vm.warp(block.timestamp + 20);
        // The desk has closed its hedge and both keys have signed the fill.
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.CLOSE_ON_REQUEST(), bob, STOCK, STOCK_BASE, 60, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        // Bob's taking back lands first, three seconds later.
        vm.warp(block.timestamp + 3);
        vm.prank(bob);
        settlement.cancelCloseRequest(STOCK);
        assertEq(_position(bob, STOCK).closeRequestedAt, 0);
        assertEq(_position(bob, STOCK).closeTakenBackAt, block.timestamp);

        settlement.closeOnRequest(bob, STOCK, nonce, fill, deskSig, riskSig);
        // The part the desk had traded for is closed. No request stands: the rest is bob's to keep.
        assertEq(_position(bob, STOCK).size, 40);
        assertEq(_position(bob, STOCK).closeRequestedAt, 0);
        _assertSolvent();
    }

    function test_AFillIssuedInTheSecondOfTheTakingBackSettlesAndOneIssuedAfterItDoesNot() public {
        _trade(bob, STOCK, true, 100, STOCK_BASE, 2500);
        _request(bob, STOCK);
        vm.warp(block.timestamp + 20);
        vm.prank(bob);
        settlement.cancelCloseRequest(STOCK);

        // Five blocks share one second: a fill of the same second may have been issued before the block
        // that took the request back.
        uint256 same = vm.snapshotState();
        _closeOnRequest(bob, STOCK, 60, STOCK_BASE);
        assertEq(_position(bob, STOCK).size, 40);
        vm.revertToState(same);

        // A second later the desk knows that no request stands, and so does the contract.
        vm.warp(block.timestamp + 1);
        _expectCloseOnRequestRevert(bob, STOCK, 60, IDeskBook.NoCloseRequest.selector);
        // A request that is made again stands as any other.
        _request(bob, STOCK);
        _closeOnRequest(bob, STOCK, 60, STOCK_BASE);
        assertEq(_position(bob, STOCK).size, 40);
    }

    function test_APositionThatEndedTakesItsTakingBackWithIt() public {
        _trade(bob, STOCK, true, 100, STOCK_BASE, 2500);
        _request(bob, STOCK);
        vm.prank(bob);
        settlement.cancelCloseRequest(STOCK);
        // Bob closes the position himself and opens another, all in the second of the taking back.
        _trade(bob, STOCK, false, 100, STOCK_BASE, 0);
        _trade(bob, STOCK, true, 100, STOCK_BASE, 2500);
        assertEq(_position(bob, STOCK).closeTakenBackAt, 0);
        // The new position was never asked to be closed.
        _expectCloseOnRequestRevert(bob, STOCK, 60, IDeskBook.NoCloseRequest.selector);
    }

    function test_RevertWhen_TheAnswerHasNoHedgeOrTheDeskIsPaused() public {
        _trade(bob, STOCK, true, 100, STOCK_BASE, 2500);
        _request(bob, STOCK);
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.CLOSE_ON_REQUEST(), bob, STOCK, STOCK_BASE, 60, FX_BASE);
        fill.hedgeRef = bytes32(0);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.NoHedge.selector);
        settlement.closeOnRequest(bob, STOCK, nonce, fill, deskSig, riskSig);

        vm.prank(ops.guardian);
        limits.pause();
        _expectCloseOnRequestRevert(bob, STOCK, 60, IDeskBook.IsPaused.selector);
        // In a pause a client can still ask, and take a request back.
        vm.prank(bob);
        settlement.cancelCloseRequest(STOCK);
        _request(bob, STOCK);
    }

    // ------------------------------------------------------------------ two simulated days, then the hatch

    /// @dev F-07 (d) of the independent review: one key froze a stock that was not at a limit, and its
    /// owner could neither close nor leave.
    function test_TwoSimulatedDaysAfterARequestThePositionLeavesByItself() public {
        _openAtFullLeverage(bob, STOCK, true, 100, STOCK_BASE);
        vm.prank(ops.guardian);
        limits.tightenState(STOCK, State.Frozen, Lock.None);
        _request(bob, STOCK);

        // Statements keep coming, so the hatch for everybody stays shut. Nobody answers Bob.
        _startDay(1);
        vm.prank(bob);
        vm.expectRevert(IDeskBook.HatchShut.selector);
        settlement.escapeClose(STOCK);
        // Alice asked for nothing: for her it stays shut.
        _startDay(2);
        assertTrue(recon.alive());

        vm.prank(bob);
        settlement.escapeClose(STOCK);
        assertEq(_position(bob, STOCK).size, 0);
        // The stock is marked where he bought it: the whole margin is back.
        assertEq(vault.free(bob), 5000 * USD);
        assertEq(vault.locked(bob), 0);
        _assertSolvent();
    }

    function test_ARequestedExitIsAtTheLastMarkWithNoProfit() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        _trade(bob, INDEX, false, 4, INDEX_BASE, 1200);
        _request(alice, INDEX);
        _request(bob, INDEX);

        // The index falls to 64,000, and the statement of day 1 marks it there.
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, INDEX, 64_000 * YEN);
        vm.warp(START + 2 * DAY);
        _attest(1);

        int256 loss = DeskMath.pnl(true, 10, INDEX_BASE, 64_000 * YEN, FX_BASE);
        assertLt(loss, 0);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, INDEX, 10, 64_000 * YEN, FX_BASE, loss);
        vm.prank(alice);
        settlement.escapeClose(INDEX);
        assertEq(vault.free(alice), 5000 * USD - uint256(-loss));

        // Bob's short shows a profit at the mark. The hatch pays none: he leaves at his entry price.
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(bob, INDEX, -4, INDEX_BASE, FX_BASE, 0);
        vm.prank(bob);
        settlement.escapeClose(INDEX);
        assertEq(vault.free(bob), 5000 * USD);
        _assertSolvent();
    }

    /// @dev A pause does not change what a requested exit costs. The far end of the band, which the first
    /// version of this rule took, cost a fully margined client the whole margin for a pause it did not
    /// cause. What keeps a key that pauses from an old mark is the statement: see the next test.
    function test_APauseDoesNotChangeThePriceOfARequestedExit() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        _trade(bob, INDEX, false, 4, INDEX_BASE, 1200);
        _request(alice, INDEX);
        _request(bob, INDEX);
        vm.prank(ops.guardian);
        limits.pause();

        // The index falls to 64,000 in the pause, and the statement of day 1 marks it there.
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, INDEX, 64_000 * YEN);
        vm.warp(START + 2 * DAY);
        _attest(1);
        assertTrue(recon.alive());

        int256 loss = DeskMath.pnl(true, 10, INDEX_BASE, 64_000 * YEN, FX_BASE);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, INDEX, 10, 64_000 * YEN, FX_BASE, loss);
        vm.prank(alice);
        settlement.escapeClose(INDEX);
        assertEq(vault.free(alice), 5000 * USD - uint256(-loss));
        assertLt(uint256(-loss), 70 * USD, "a fall of 1.5% costs her 1.5%, and not her margin of 12%");

        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(bob, INDEX, -4, INDEX_BASE, FX_BASE, 0);
        vm.prank(bob);
        settlement.escapeClose(INDEX);
        _assertSolvent();
    }

    /// @dev A requested exit is at the mark of a statement that was posted after its two days were over,
    /// and at no earlier one. Whoever asks does not know that mark when the two days end, and no key that
    /// keeps the desk from answering, by a pause or a freeze, gets an exit at a mark it saw before.
    function test_ARequestedExitWaitsForTheFirstStatementAfterItsTwoDays() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        vm.warp(START + 100);
        _request(alice, INDEX);
        vm.prank(ops.guardian);
        limits.pause();

        // Two statements, each with the index at 65,000. The second is posted 100 seconds before her two
        // days are over.
        _startDay(1);
        _startDay(2);
        vm.warp(START + 2 * DAY + 100);
        assertTrue(recon.alive());
        assertEq(recon.markOf(INDEX), INDEX_BASE);
        vm.prank(alice);
        vm.expectRevert(IDeskBook.HatchShut.selector);
        settlement.escapeClose(INDEX);

        // The index falls to 64,000 on day 2. The statement of that day is the first after her two days.
        vm.warp(START + 3 * DAY);
        _roll(3, FX, FX_BASE);
        _roll(3, INDEX, 64_000 * YEN);
        _attest(2);
        int256 loss = DeskMath.pnl(true, 10, INDEX_BASE, 64_000 * YEN, FX_BASE);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, INDEX, 10, 64_000 * YEN, FX_BASE, loss);
        vm.prank(alice);
        settlement.escapeClose(INDEX);
        _assertSolvent();
    }

    /// @dev A short asks on the first locked day. Two simulated days later, to the second, the band onchain
    /// is still yesterday's, and the stock opens beyond it.
    function test_ALockedStockLeavesAtTheWorseOfTheMarkAndTheLimitOnTheLockedSide() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, 5000);
        _trade(bob, STOCK, false, 100, STOCK_BASE, 5000);
        _setState(STOCK, State.Frozen, Lock.Down);
        _request(alice, STOCK);
        _request(bob, STOCK);

        // Day 0 closed locked at its lower limit, 2,718, and its statement says so.
        vm.warp(START + DAY);
        _attestClose(0, STOCK, STOCK_LOW, Lock.Down);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_LOW);
        assertEq(_symbolDay(STOCK).low, 2218 * YEN);

        // Day 1 closed locked at the lower limit again, 2,218. Day 2 begins with its statement, and nobody has
        // rolled the day yet.
        vm.warp(START + 2 * DAY);
        _attestClose(1, STOCK, 2218 * YEN, Lock.Down);
        (Lock locked, uint256 lockedDays) = recon.closedLockedOf(STOCK);
        assertTrue(locked == Lock.Down);
        assertEq(lockedDays, 2, "two closes at that limit in a row, by the statements of two days");
        // The far end, from the attestor's last mark by the exchange's table: after two closes at that limit,
        // four times the limit below it.
        (uint256 worst,) = LimitTable.bandExpanded(2218 * YEN, LimitTable.TickTable.Narrow, false);
        assertEq(limits.limitFrom(STOCK, 2218 * YEN, true, true), worst);
        assertLt(worst, 2218 * YEN);

        uint256 margin = _position(alice, STOCK).margin;
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, STOCK, 100, worst, FX_BASE, -int256(margin));
        vm.prank(alice);
        settlement.escapeClose(STOCK);

        // The short is on the winning side of the lock. It leaves at its entry price, with no profit.
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(bob, STOCK, -100, STOCK_BASE, FX_BASE, 0);
        vm.prank(bob);
        settlement.escapeClose(STOCK);
        _assertSolvent();
    }

    /// @dev The same with no statement at all, which is how a desk stands whose attestor never spoke. The risk
    /// signer rolled the day from a close at the lower limit and froze the stock locked there. Only a line of the
    /// attestor's statement says that a stock closed locked at a limit, and there is none: the positions leave at
    /// their mark, and without one at their entry, with nothing to convert. What lies beyond is the desk's.
    function test_ALockedStockWithoutAnyStatementLeavesAtItsEntry() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, 5000);
        _trade(bob, STOCK, false, 100, STOCK_BASE, 5000);
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_LOW);
        _setState(STOCK, State.Frozen, Lock.Down);
        vm.warp(START + 3601);
        assertFalse(recon.alive());
        assertEq(recon.markOf(STOCK), 0);
        assertTrue(_lockOf(STOCK) == Lock.None);

        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, STOCK, 100, STOCK_BASE, 1, 0);
        vm.prank(alice);
        settlement.escapeClose(STOCK);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(bob, STOCK, -100, STOCK_BASE, 1, 0);
        vm.prank(bob);
        settlement.escapeClose(STOCK);
        _assertSolvent();
    }

    function _announceAs(uint256 symbolId, uint256 close) internal {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(symbolId, close, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
    }

    /// @dev Rolls every symbol from its base, and one of them from another close.
    function _rollAllBut(uint256 day, uint256 symbolId, uint256 close) internal {
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](SYMBOLS);
        for (uint256 i = 0; i < SYMBOLS; ++i) {
            rolls[i] = DeskLimits.DayRoll(i + 1, i + 1 == symbolId ? close : _symbolDay(i + 1).base, 0);
        }
        vm.prank(ops.riskSigner);
        limits.rollDay(day, rolls);
    }

    /// @dev F-35, the third pass. The far end was taken where "a second key" said that the stock closed at the
    /// limit: the roll counted a close there, or the statement marked it at the band's limit. The roll is the
    /// risk signer's, and so is a freeze. With that key alone: a pause, a freeze "locked down", a close at the
    /// lower limit announced after the stock's close, and the next day's roll from it. The statement marks the
    /// stock where it is and says nothing of a lock. The independent review's test, as it wrote it.
    function test_F35_TheKeyThatRollsAndFreezesDoesNotSetThePriceOfTheExitItForced() public {
        // Alice is long a hundred shares at full leverage. The stock does not move for the whole test.
        _openAtFullLeverage(alice, STOCK, true, 100, STOCK_BASE);
        uint256 margin = _position(alice, STOCK).margin;
        assertEq(vault.free(alice) + margin, 5000 * USD);
        vm.startPrank(ops.riskSigner);
        limits.pause();
        limits.tightenState(STOCK, State.Frozen, Lock.Down);
        vm.stopPrank();
        _request(alice, STOCK);
        _startDay(1);
        vm.warp(START + DAY + DAY_SESSION + 10);
        _announceAs(STOCK, STOCK_LOW);
        vm.warp(START + 2 * DAY);
        _attest(1);
        _rollAllBut(2, STOCK, STOCK_LOW);
        assertEq(recon.markOf(STOCK), STOCK_BASE, "the attestor's mark is where she bought");
        assertEq(_symbolDay(STOCK).downStreak, 1, "the roll counted a close at the limit, on its own key's word");
        assertTrue(_lockOf(STOCK) == Lock.None, "the statement says nothing of a lock");

        vm.prank(alice);
        settlement.escapeClose(STOCK);
        assertEq(vault.free(alice), 5000 * USD, "the exit cost her margin although the price never moved");
    }

    /// @dev F-35, the third pass, the second way: the same key announces yesterday's close at the upper limit and
    /// rolls today from it, so that today's band ends at the stock's true price, and an honest mark is a limit
    /// price of the band. The band is not asked. The independent review's test, as it wrote it.
    function test_F35_ABandRolledByTheSameKeyDoesNotMakeAnHonestMarkALimitPrice() public {
        _openAtFullLeverage(alice, STOCK, true, 100, STOCK_BASE);
        vm.startPrank(ops.riskSigner);
        limits.pause();
        limits.tightenState(STOCK, State.Frozen, Lock.Down);
        vm.stopPrank();
        _request(alice, STOCK);
        _startDay(1);
        vm.warp(START + DAY + DAY_SESSION + 10);
        _announceAs(STOCK, STOCK_HIGH);
        vm.warp(START + 2 * DAY);
        _attest(1);
        _rollAllBut(2, STOCK, STOCK_HIGH);
        (uint256 low,) = limits.bandOf(STOCK);
        assertEq(low, STOCK_BASE, "the lower end of the band the key set is the stock's true price");
        vm.warp(START + 3 * DAY);
        _attestClose(2, STOCK, STOCK_BASE, Lock.None);
        assertTrue(limits.closedAtTheLimit(STOCK, true, STOCK_BASE), "the band says it, and the hatch does not ask");

        vm.prank(alice);
        settlement.escapeClose(STOCK);
        assertEq(vault.free(alice), 5000 * USD, "the exit cost her margin although the price never moved");
    }

    /// @dev The second key is the attestor's line. A statement that says the stock closed locked at its lower
    /// limit sends a long in it, frozen locked down, out at the far end of the band the new day can bring.
    function test_F35_TheStatementsLineTakesTheFarEnd() public {
        _openAtFullLeverage(alice, STOCK, true, 100, STOCK_BASE);
        uint256 margin = _position(alice, STOCK).margin;
        _setState(STOCK, State.Frozen, Lock.Down);
        _request(alice, STOCK);
        _startDay(1);
        vm.warp(START + 2 * DAY);
        uint256 low = _symbolDay(STOCK).low;
        _attestClose(1, STOCK, low, Lock.Down);
        assertTrue(_lockOf(STOCK) == Lock.Down);

        // One close at that limit: the usual limit below the attestor's mark, by the exchange's table.
        (uint256 farEnd,) = LimitTable.band(low, LimitTable.TickTable.Narrow);
        assertEq(limits.limitFrom(STOCK, low, true, false), farEnd);
        assertLt(farEnd, low);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, STOCK, 100, farEnd, FX_BASE, -int256(margin));
        vm.prank(alice);
        settlement.escapeClose(STOCK);
        _assertSolvent();
    }

    /// @dev A line on the other side, or a stock frozen with no lock, takes no far end: the lock of the freeze and
    /// the line of the statement are both asked, on the side the position loses.
    function test_F35_TheLineMustBeOnTheSideOfTheLock() public {
        _openAtFullLeverage(alice, STOCK, true, 100, STOCK_BASE);
        _setState(STOCK, State.Frozen, Lock.Down);
        _request(alice, STOCK);
        _startDay(1);
        vm.warp(START + 2 * DAY);
        _attestClose(1, STOCK, STOCK_BASE, Lock.Up);
        vm.prank(alice);
        settlement.escapeClose(STOCK);
        assertEq(vault.free(alice), 5000 * USD, "a line at the upper limit sends a long out at the far end");
    }

    /// @dev Every statement writes the line anew: a lock that one statement reported says nothing once the next
    /// one does not.
    function test_F35_EveryStatementWritesTheLineAnew() public {
        _openAtFullLeverage(alice, STOCK, true, 100, STOCK_BASE);
        _setState(STOCK, State.Frozen, Lock.Down);
        _request(alice, STOCK);
        vm.warp(START + DAY);
        _attestClose(0, STOCK, STOCK_BASE, Lock.Down);
        assertTrue(_lockOf(STOCK) == Lock.Down);
        _rollAll(1);
        vm.warp(START + 2 * DAY);
        _attest(1);
        assertTrue(_lockOf(STOCK) == Lock.None);
        vm.prank(alice);
        settlement.escapeClose(STOCK);
        assertEq(vault.free(alice), 5000 * USD);
    }

    /// @dev Only a stock closes locked at a limit: a statement that says so of the index is refused.
    function test_F35_OnlyAStockHasALine() public {
        vm.warp(START + DAY);
        ReconAttestor.SymbolReport[] memory reports = _reportsOf(0);
        reports[INDEX - 1].closedLocked = Lock.Down;
        uint256 capital = limits.capital();
        vm.prank(ops.attestor);
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.LockOnlyForAStock.selector, INDEX));
        recon.attest(0, capital, reports, keccak256("the statement of day 0"));
    }

    function test_TheCurrencyPairLeavesAtItsMarkAndConvertsThere() public {
        uint256 rate = _minMarginBps(FX, true, 1000, FX_BASE, FX_BASE) + 100;
        Order memory order = _order(alice, FX, true, 1000, FX_BASE, rate);
        _settle(order, _fill(settlement.hashOrder(order), FX_BASE, 1000, FX_BASE));
        _request(alice, FX);
        vm.prank(ops.guardian);
        limits.pause();

        // The pair falls to 157.00, and the statement of day 1 marks it there.
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, 1_570_000);
        vm.warp(START + 2 * DAY);
        _attest(1);

        int256 loss = DeskMath.pnl(true, 1000, FX_BASE, 1_570_000, 1_570_000);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, FX, 1000, 1_570_000, 1_570_000, loss);
        vm.prank(alice);
        settlement.escapeClose(FX);
    }

    /// @dev Asked in the desk's first second, and no statement was ever posted. When the two days are over
    /// the hatch is still shut: there is no mark that is younger than they are. One second later the
    /// heartbeat is lost, the hatch is open for everybody, and with no mark at all a position leaves at its
    /// entry price.
    function test_WithNoStatementAfterTheTwoDaysTheHatchWaitsForOneOrForTheHeartbeat() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        _request(alice, INDEX);
        vm.warp(START + 2 * DAY);
        assertTrue(recon.alive());
        vm.prank(alice);
        vm.expectRevert(IDeskBook.HatchShut.selector);
        settlement.escapeClose(INDEX);

        vm.warp(START + 2 * DAY + 1);
        assertFalse(recon.alive());
        assertEq(recon.markOf(INDEX), 0);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, INDEX, 10, INDEX_BASE, 1, 0);
        vm.prank(alice);
        settlement.escapeClose(INDEX);
        assertEq(vault.free(alice), 5000 * USD);
    }

    function test_WithoutAHeartbeatAPauseChangesNothingAboutThePrice() public {
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        vm.warp(START + DAY);
        _roll(1, FX, FX_BASE);
        _roll(1, INDEX, 64_000 * YEN);
        _attest(0);
        vm.prank(ops.guardian);
        limits.pause();
        vm.warp(START + DAY + 3601);
        assertFalse(recon.alive());

        // The operator is gone. The hatch is open for everybody whatever any key does, and its price is
        // the last mark.
        int256 loss = DeskMath.pnl(true, 10, INDEX_BASE, 64_000 * YEN, FX_BASE);
        vm.expectEmit(address(settlement));
        emit IDeskBook.EscapeClosed(alice, INDEX, 10, 64_000 * YEN, FX_BASE, loss);
        vm.prank(alice);
        settlement.escapeClose(INDEX);
    }

    // ------------------------------------------------------------------ the far end of today's band

    /// @dev The far end is the exchange's limit from a price, by the table of the stock's tick, at the usual width
    /// or four times wider on the side that loses: whatever band the risk signer rolled.
    function test_TheFarEndIsTheExchangesLimitFromTheAttestorsMark() public {
        (uint256 low, uint256 high) = LimitTable.band(STOCK_BASE, LimitTable.TickTable.Narrow);
        assertEq(limits.limitFrom(STOCK, STOCK_BASE, true, false), low);
        assertEq(limits.limitFrom(STOCK, STOCK_BASE, false, false), high);
        (uint256 wideLow,) = LimitTable.bandExpanded(STOCK_BASE, LimitTable.TickTable.Narrow, false);
        (, uint256 wideHigh) = LimitTable.bandExpanded(STOCK_BASE, LimitTable.TickTable.Narrow, true);
        assertEq(limits.limitFrom(STOCK, STOCK_BASE, true, true), wideLow);
        assertEq(limits.limitFrom(STOCK, STOCK_BASE, false, true), wideHigh);
        // A band rolled from a false close changes nothing of it.
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_HIGH);
        assertEq(limits.limitFrom(STOCK, STOCK_BASE, true, false), low);
    }

    /// @dev The roll's count and today's band, which the risk signer sets: the escape hatch no longer asks them,
    /// and they stay to be read.
    function test_TheRollAndTheBandSayWhatTheyAlwaysSaid() public {
        assertFalse(limits.closedAtTheLimit(STOCK, true, 0), "no mark");
        assertTrue(limits.closedAtTheLimit(STOCK, true, STOCK_LOW), "today's lower limit");
        assertFalse(limits.closedAtTheLimit(STOCK, true, STOCK_BASE), "inside the band");
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_LOW);
        assertTrue(limits.closedAtTheLimit(STOCK, true, STOCK_BASE), "the roll counted a close at the limit");
        assertFalse(limits.closedAtTheLimit(STOCK, false, STOCK_BASE));
    }

    /// @dev Three statements in a row of a lock at one limit count as two: two or more is all the rule asks.
    function test_TheLockedDaysCountTwoAtTheMost() public {
        vm.warp(START + DAY);
        _attestClose(0, STOCK, STOCK_LOW, Lock.Down);
        for (uint256 day = 1; day < 3; ++day) {
            _rollAll(day);
            vm.warp(START + (day + 1) * DAY);
            _attestClose(day, STOCK, STOCK_LOW, Lock.Down);
        }
        (, uint256 lockedDays) = recon.closedLockedOf(STOCK);
        assertEq(lockedDays, 2);
    }

    /// @dev A lock on the other side, or a gap between two statements, starts the count of locked days again.
    function test_TheLockedDaysCountStatementsOfConsecutiveDays() public {
        vm.warp(START + DAY);
        _attestClose(0, STOCK, STOCK_LOW, Lock.Down);
        _rollAll(1);
        vm.warp(START + 3 * DAY);
        // Day 1 has no statement: the statement of day 2 follows a gap.
        ReconAttestor.SymbolReport[] memory reports = _reportsOf(2);
        reports[STOCK - 1].mark = STOCK_LOW;
        reports[STOCK - 1].closedLocked = Lock.Down;
        uint256 capital = limits.capital();
        vm.prank(ops.attestor);
        recon.attest(2, capital, reports, keccak256("the statement of day 2"));
        (, uint256 lockedDays) = recon.closedLockedOf(STOCK);
        assertEq(lockedDays, 1, "after a gap");
        vm.warp(START + 4 * DAY);
        _attestClose(3, STOCK, STOCK_LOW, Lock.Up);
        (Lock locked, uint256 again) = recon.closedLockedOf(STOCK);
        assertTrue(locked == Lock.Up);
        assertEq(again, 1, "on the other side");
    }
}
