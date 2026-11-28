// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {DeskLimits} from "../src/DeskLimits.sol";
import {Lock, State} from "../src/DeskTypes.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {DeskFixture} from "./DeskFixture.sol";

/// @notice One key must not hold a client's collateral or position while statements keep coming.
/// @dev The independent review's tests of F-07, as it wrote them. Before the fix a pause, a cap of nothing
/// and a freeze each held a client for as long as one key liked, and the escape hatch stayed shut because
/// the heartbeat was alive. The test of the frozen symbol has the one step the fix adds: the client asks
/// the desk to close.
contract HeldCollateralTest is DeskFixture {
    /// @dev A long in the index that is closed 1,000 yen higher: a profit of about 6.26 a unit.
    function _profit(address trader, uint256 units) internal {
        _trade(trader, INDEX, true, units, INDEX_BASE, 1200);
        _trade(trader, INDEX, false, units, INDEX_BASE + 1000 * YEN, 0);
    }

    /// @dev F-38. An account had one held amount and one clock. Profit that a withdrawal was refused while an
    /// older, smaller amount was held got no clock of its own: it waited for the older amount's two simulated
    /// days and then needed a refusal and two days of its own. Each refusal has a clock of its own now (F-51).
    /// The independent review's test, as it wrote it.
    function test_F38_ProfitRefusedLaterIsFreeTwoSimulatedDaysAfterItsOwnRefusal() public {
        // The risk signer's key lowers the hourly allowance to nothing: one key holds all profit.
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);

        // Alice has a small profit, asks for everything, and is refused the profit: its clock starts.
        _profit(alice, 1);
        uint256 small = vault.free(alice) - 5000 * USD;
        assertGt(small, 0);
        vm.prank(alice);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        vault.executeWithdraw(alice);
        (uint128 heldAmount,) = vault.held(alice);
        assertEq(heldAmount, small);

        // Her own 5,000 were paid. A minute later she deposits them again, makes a larger profit, asks again
        // and is refused again.
        vm.warp(block.timestamp + 60);
        vm.startPrank(alice);
        token.approve(address(vault), 5000 * USD);
        vault.deposit(5000 * USD);
        vm.stopPrank();
        _profit(alice, 20);
        uint256 all = vault.free(alice);
        assertGt(all, 5000 * USD + 20 * small);
        vm.prank(alice);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        vault.executeWithdraw(alice);
        uint256 refusedAt = block.timestamp;

        // Statements keep coming, so the hatch for everybody stays shut.
        _startDay(1);
        _startDay(2);
        // Two simulated days after the second refusal, everything that was refused then is hers to take.
        vm.warp(refusedAt + 2 * DAY);
        assertTrue(recon.alive());
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(vault.free(alice), 0, "two simulated days after its refusal the larger profit is still held");
    }

    /// @dev F-51. With F-38's first fix a later refusal of more was held on the older amount's clock: an account
    /// that was refused a few dollars once, and left that request standing, took out through the hatch whatever
    /// a later pause refused it, in the minute of the refusal. Each refusal has a clock of its own now. The
    /// independent review's test, as it wrote it, with the two parts looked at.
    function test_F51_ProfitRefusedInAPauseIsHeldFromItsOwnRefusal() public {
        // An earlier pause, for whatever reason. Alice has a profit of six dollars, asks for everything, is
        // paid her own 5,000 and refused the profit. Its clock starts. She leaves the request standing.
        _profit(alice, 1);
        uint256 small = vault.free(alice) - 5000 * USD;
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(alice);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        vault.executeWithdraw(alice);
        (uint128 heldAmount, uint64 since) = vault.held(alice);
        assertEq(heldAmount, small);
        _throughTimelock(address(limits), abi.encodeCall(DeskLimits.unpause, ()));

        // More than two simulated days later she trades again and has a profit twenty times as large.
        _startDay(1);
        _startDay(2);
        vm.warp(START + 2 * DAY + 300);
        assertGt(block.timestamp, uint256(since) + 2 * DAY);
        _depositAgain(alice);
        _profit(alice, 20);

        // One key pauses: all profit is to stay for two simulated days, or until the timelock's hold.
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(alice);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        vault.executeWithdraw(alice);
        uint256 refusedNow = vault.free(alice) - small;
        assertGt(refusedNow, 19 * small);
        assertTrue(recon.alive());
        MarginVault.Held[4] memory parts = vault.holdsOf(alice);
        assertEq(parts[0].amount, small, "the old part");
        assertEq(parts[0].since, since, "on its own clock");
        assertEq(parts[1].amount, refusedNow, "the new part");
        assertEq(parts[1].since, block.timestamp, "from this refusal");

        // Only the six dollars of long ago are due.
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(vault.free(alice), refusedNow, "profit refused a minute ago left through the hatch in the pause");

        // Two simulated days after this refusal the rest is hers to take.
        vm.warp(uint256(parts[1].since) + 2 * DAY);
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(vault.free(alice), 0);
    }

    /// @dev Executed again, a request is refused as much or less: no clock moves, so nobody who executes it
    /// starts one again.
    function test_F51_ARequestExecutedAgainKeepsTheClock() public {
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        _profit(alice, 20);
        vm.prank(alice);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        vault.executeWithdraw(alice);
        (uint128 first, uint64 since) = vault.held(alice);
        assertGt(first, 0);
        // An hour later anybody executes it again: as much is refused, and the clock stands.
        vm.warp(block.timestamp + 3600);
        vm.prank(bob);
        vault.executeWithdraw(alice);
        (uint128 again, uint64 still) = vault.held(alice);
        assertEq(again, first);
        assertEq(still, since);
    }

    /// @dev Alice deposits her 5,000 again, which the last withdrawal paid her.
    function _depositAgain(address trader) internal {
        vm.startPrank(trader);
        token.approve(address(vault), 5000 * USD);
        vault.deposit(5000 * USD);
        vm.stopPrank();
    }

    /// @dev One more refusal: a new profit, a new request for everything, and its execution, with the hour's
    /// allowance at nothing.
    function _refusedAgain(address trader, uint256 units) internal returns (uint256 refused) {
        _depositAgain(trader);
        _profit(trader, units);
        vm.prank(trader);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        (uint128 before,) = vault.held(trader);
        vault.executeWithdraw(trader);
        (uint128 heldNow,) = vault.held(trader);
        refused = heldNow - before;
    }

    /// @dev What the ordinary way pays of held profit comes off its oldest part, and the clocks stay.
    function test_F51_WhatIsPaidComesOffTheOldestPart() public {
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        _profit(alice, 1);
        vm.prank(alice);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        vault.executeWithdraw(alice);
        vm.warp(block.timestamp + 600);
        _refusedAgain(alice, 2);
        MarginVault.Held[4] memory before = vault.holdsOf(alice);
        assertGt(before[1].amount, 0);

        // The timelock gives the hour's allowance back, and somebody executes: a part is paid, the oldest first.
        _throughTimelock(address(vault), abi.encodeCall(MarginVault.setHourlyOutflowCap, (before[0].amount + 1)));
        vault.executeWithdraw(alice);
        MarginVault.Held[4] memory parts = vault.holdsOf(alice);
        assertEq(parts[0].since, before[1].since, "the older part was paid, and the newer is the oldest now");
        assertLe(parts[0].amount, before[1].amount);
        (uint128 asked,) = vault.withdrawals(alice);
        (uint128 heldNow,) = vault.held(alice);
        assertEq(heldNow, asked, "the parts together are what is still asked");
    }

    /// @dev When the places are full, nothing new goes on an old clock: as many small refusals as there are
    /// places, made long ago, and then a large one. The two oldest are due and become one; the large one has a
    /// place of its own and waits its two simulated days.
    function test_F51_WhenThePlacesAreFullNothingNewGoesOnAnOldClock() public {
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        _profit(alice, 1);
        vm.prank(alice);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        vault.executeWithdraw(alice);
        for (uint256 i = 1; i < vault.HOLD_PLACES(); ++i) {
            vm.warp(block.timestamp + 30);
            _refusedAgain(alice, 1);
        }
        MarginVault.Held[4] memory small = vault.holdsOf(alice);
        assertGt(small[3].amount, 0, "every place is taken");

        // Long after, a large refusal.
        _startDay(1);
        _startDay(2);
        _startDay(3);
        uint256 large = _refusedAgain(alice, 20);
        MarginVault.Held[4] memory parts = vault.holdsOf(alice);
        assertEq(parts[0].amount, small[0].amount + small[1].amount, "the two oldest became one");
        assertEq(parts[0].since, small[1].since, "on the later of their clocks, which is due too");
        assertEq(parts[3].amount, large, "the large one has a place of its own");
        assertEq(parts[3].since, block.timestamp);

        // The hatch pays the small ones, which are due, and not the large one.
        uint256 before = vault.free(alice);
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(vault.free(alice), large, "a part refused a minute ago left through the hatch");
        assertLt(vault.free(alice), before);
    }

    /// @dev Where every place runs, what is more waits, asked and not held, until a place is free: no clock that
    /// runs moves, and nothing new goes on an old clock.
    function test_F51_WhenNoPlaceIsFreeWhatIsMoreWaits() public {
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        _profit(alice, 1);
        vm.prank(alice);
        vault.requestWithdraw(type(uint128).max);
        vm.warp(block.timestamp + 61);
        vault.executeWithdraw(alice);
        uint256 places = vault.HOLD_PLACES();
        for (uint256 i = 1; i < places; ++i) {
            vm.warp(block.timestamp + 30);
            _refusedAgain(alice, 1);
        }
        MarginVault.Held[4] memory before = vault.holdsOf(alice);
        vm.warp(block.timestamp + 30);
        uint256 more = _refusedAgain(alice, 5);
        assertEq(more, 0, "nothing was held of the fifth refusal");
        MarginVault.Held[4] memory parts = vault.holdsOf(alice);
        for (uint256 i = 0; i < places; ++i) {
            assertEq(parts[i].since, before[i].since, "a clock moved");
            assertEq(parts[i].amount, before[i].amount);
        }
        (uint128 asked,) = vault.withdrawals(alice);
        (uint128 heldNow,) = vault.held(alice);
        assertGt(asked, heldNow, "it is asked, and not held");

        // Two simulated days after the first, it is paid through the hatch; the next execution holds what waited,
        // from that moment. Statements keep coming, so the hatch is open for what is due alone.
        _startDay(1);
        _startDay(2);
        vm.warp(uint256(before[0].since) + 2 * DAY);
        assertTrue(recon.alive());
        vm.prank(alice);
        vault.escapeWithdraw();
        vault.executeWithdraw(alice);
        parts = vault.holdsOf(alice);
        assertEq(parts[places - 1].since, block.timestamp, "what waited is held from now");
        (asked,) = vault.withdrawals(alice);
        (heldNow,) = vault.held(alice);
        assertEq(heldNow, asked);
    }

    /// @dev Tries every way out that a client has: the ordinary withdrawal and the escape withdrawal.
    function _leaves(address trader) internal returns (bool) {
        try vault.executeWithdraw(trader) {
            return token.balanceOf(trader) != 0;
        } catch {}
        vm.prank(trader);
        try vault.escapeWithdraw() {
            return true;
        } catch {}
        return false;
    }

    function _threeDaysOfStatements() internal {
        for (uint256 day = 1; day <= 3; ++day) {
            vm.warp(START + day * DAY);
            _attest(day - 1);
        }
    }

    /// The guardian pauses once. Reconciliation runs on. Alice has no position.
    function test_Pause_AClientWithNoPositionGetsFreeCollateralBackWithinThreeDays() public {
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(alice);
        vault.requestWithdraw(1000 * USD);

        _threeDaysOfStatements();

        assertTrue(_leaves(alice), "a pause held free collateral for three simulated days");
        assertEq(token.balanceOf(alice), 1000 * USD);
    }

    /// The timelock unpauses every day, and the holder of the guardian's key pauses again at once.
    function test_Pause_PausingAgainAfterEachUnpauseDoesNotHoldFreeCollateral() public {
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(alice);
        vault.requestWithdraw(1000 * USD);

        bool out = false;
        for (uint256 day = 1; day <= 3 && !out; ++day) {
            vm.warp(START + day * DAY);
            _attest(day - 1);
            _throughTimelock(address(limits), abi.encodeCall(DeskLimits.unpause, ()));
            // The same second: the key that paused is still the guardian's.
            vm.prank(ops.guardian);
            limits.pause();
            out = _leaves(alice);
        }
        assertTrue(out, "the guardian's key alone held free collateral through three unpauses");
    }

    /// The risk signer's key lowers the hourly cap to nothing. Nothing is paused.
    function test_Pause_ACapOfNothingDoesNotHoldFreeCollateral() public {
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        vm.prank(alice);
        vault.requestWithdraw(1000 * USD);

        _threeDaysOfStatements();

        assertTrue(_leaves(alice), "a cap of nothing held free collateral for three simulated days");
    }

    function closeLong(address trader, uint256 size, uint256 price) external {
        _trade(trader, STOCK, false, size, price, 0);
    }

    /// The guardian's key freezes a stock that is not at a limit. Bob is long. He asks the desk to close,
    /// nobody answers, and the price is free to move against him.
    function test_Freeze_AClientCanCloseAPositionInAFrozenSymbolWithinThreeDays() public {
        _openAtFullLeverage(bob, STOCK, true, 100, STOCK_BASE);
        vm.prank(ops.guardian);
        limits.tightenState(STOCK, State.Frozen, Lock.None);
        vm.prank(bob);
        settlement.requestClose(STOCK);

        for (uint256 day = 1; day <= 3; ++day) {
            _startDay(day);
        }

        try this.closeLong(bob, 100, STOCK_BASE) {} catch {}
        if (_position(bob, STOCK).size != 0) {
            vm.prank(bob);
            try settlement.escapeClose(STOCK) {} catch {}
        }
        assertEq(_position(bob, STOCK).size, 0, "a freeze by one key held a position for three simulated days");
    }
}
