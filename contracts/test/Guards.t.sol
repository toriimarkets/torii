// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../src/DeskBook.sol";
import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {DeskSettlement} from "../src/DeskSettlement.sol";
import {Fill, Lock, Order, State, Terms} from "../src/DeskTypes.sol";
import {DeskFixture} from "./DeskFixture.sol";

/// @notice The guards a fill passes besides its six checks: state, session, fresh bands, heartbeat,
/// budgets, caps and the pause.
contract GuardsTest is DeskFixture {
    uint256 internal constant LOT_MIN_BPS = 2227;

    function _expectRevertOnOpen(
        address trader,
        uint256 symbolId,
        bool isBuy,
        uint256 size,
        uint256 price,
        bytes memory err
    ) internal {
        Order memory order = _order(trader, symbolId, isBuy, size, price, 5000);
        Fill memory fill = _fillOf(order, price, size);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[trader], settlement.hashOrder(order));
        vm.expectRevert(err);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    // ------------------------------------------------------------------ symbol state

    function test_CloseOnlyLetsPositionsShrinkAndNothingGrow() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _setState(STOCK, State.CloseOnly, Lock.None);

        _expectRevertOnOpen(bob, STOCK, true, 10, STOCK_BASE, abi.encodeWithSelector(IDeskBook.SymbolNotOpen.selector));
        // An increase is an opening too.
        _expectRevertOnOpen(
            alice, STOCK, true, 10, STOCK_BASE, abi.encodeWithSelector(IDeskBook.SymbolNotOpen.selector)
        );

        _trade(alice, STOCK, false, 60, STOCK_BASE, 0);
        assertEq(_position(alice, STOCK).size, 40);
        // Other symbols are untouched.
        _trade(bob, STOCK_2, true, 10, 4353 * YEN, 5000);
    }

    function test_FrozenLetsNoClientFillThrough() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _setState(STOCK, State.Frozen, Lock.None);

        _expectRevertOnOpen(bob, STOCK, true, 10, STOCK_BASE, abi.encodeWithSelector(IDeskBook.SymbolNotOpen.selector));

        Order memory close = _order(alice, STOCK, false, 100, STOCK_BASE, 0);
        Fill memory fill = _fillOf(close, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(close));
        vm.expectRevert(IDeskBook.SymbolFrozen.selector);
        settlement.settle(close, clientSig, fill, deskSig, riskSig);
    }

    // ------------------------------------------------------------------ the session

    /// @dev Single stocks are close-only at night. The contract knows the time; nobody has to switch it.
    function test_AStockOpensOnlyInTheDaySession() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);

        vm.warp(START + DAY_SESSION - 1);
        _trade(bob, STOCK, true, 10, STOCK_BASE, 5000);

        vm.warp(START + DAY_SESSION);
        _expectRevertOnOpen(
            carol, STOCK, true, 10, STOCK_BASE, abi.encodeWithSelector(IDeskBook.OutsideDaySession.selector)
        );
        _expectRevertOnOpen(
            carol, STOCK, false, 10, STOCK_BASE, abi.encodeWithSelector(IDeskBook.OutsideDaySession.selector)
        );

        // Closing works all night.
        _trade(alice, STOCK, false, 30, STOCK_BASE, 0);
        vm.warp(START + DAY - 1);
        _trade(alice, STOCK, false, 70, STOCK_BASE, 0);
        assertEq(_position(alice, STOCK).size, 0);
    }

    function test_TheIndexAndTheCurrencyPairOpenAtNight() public {
        vm.warp(START + DAY_SESSION + 300);
        _trade(alice, INDEX, true, 5, INDEX_BASE, 1200);
        _trade(bob, FX, false, 1000, FX_BASE, 400);
        assertEq(_position(alice, INDEX).size, 5);
        assertEq(_position(bob, FX).size, -1000);
    }

    // ------------------------------------------------------------------ fresh bands

    /// @dev If nobody rolls the day, nothing new can be opened on yesterday's band. Fail closed.
    function test_AStaleBandLetsPositionsShrinkAndNothingGrow() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        vm.warp(START + DAY);
        _attest(0);

        _expectRevertOnOpen(bob, STOCK, true, 10, STOCK_BASE, abi.encodeWithSelector(IDeskBook.BandNotCurrent.selector));
        _expectRevertOnOpen(bob, INDEX, true, 1, INDEX_BASE, abi.encodeWithSelector(IDeskBook.BandNotCurrent.selector));

        // The last band still bounds a closing price.
        _trade(alice, STOCK, false, 50, STOCK_BASE, 0);
        assertEq(_position(alice, STOCK).size, 50);
    }

    function test_AStockNeedsTheCurrencyPairsBandToBeCurrentToo() public {
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, STOCK, STOCK_BASE);
        // The stock's band is today's. The FX band, which converts its margin, is not.
        _expectRevertOnOpen(bob, STOCK, true, 10, STOCK_BASE, abi.encodeWithSelector(IDeskBook.BandNotCurrent.selector));
        _roll(1, FX, FX_BASE);
        _trade(bob, STOCK, true, 10, STOCK_BASE, 5000);
    }

    // ------------------------------------------------------------------ the daily statement

    /// @dev A position can be opened on a day only if the day before has been attested. One missed
    /// statement stops everything new at the next day's start, long before the escape hatch opens.
    function test_NothingOpensOnADayUntilTheDayBeforeIsAttested() public {
        _trade(alice, INDEX, true, 5, INDEX_BASE, 1200);

        // Day 1: the bands are rolled, the statement of day 0 is not in yet.
        _rollAll(1);
        assertFalse(recon.upToDate());
        assertTrue(recon.alive(), "the escape hatch is still shut");
        _expectRevertOnOpen(bob, INDEX, true, 1, INDEX_BASE, abi.encodeWithSelector(IDeskBook.AttestationLate.selector));
        // An increase is an opening too. Reducing is not.
        _expectRevertOnOpen(
            alice, INDEX, true, 1, INDEX_BASE, abi.encodeWithSelector(IDeskBook.AttestationLate.selector)
        );
        _trade(alice, INDEX, false, 2, INDEX_BASE, 0);

        // The statement arrives: the day is open for new positions.
        _attest(0);
        assertTrue(recon.upToDate());
        _trade(bob, INDEX, true, 1, INDEX_BASE, 1200);

        // It stays open to the end of the day, and shuts when the next one starts unattested.
        vm.warp(START + 2 * DAY - 1);
        _trade(bob, INDEX, true, 1, INDEX_BASE, 1200);
        _rollAll(2);
        _expectRevertOnOpen(bob, INDEX, true, 1, INDEX_BASE, abi.encodeWithSelector(IDeskBook.AttestationLate.selector));
    }

    /// @dev The two timings side by side: new positions stop at the first day boundary after the last
    /// statement, and the escape hatch opens two simulated days after it.
    function test_OpeningStopsAWholeDayBeforeTheEscapeHatchOpens() public {
        // The statement of day 0 is posted five seconds into day 1. After that, silence.
        _rollAll(1);
        vm.warp(START + DAY + 5);
        _attest(0);
        _trade(alice, INDEX, true, 5, INDEX_BASE, 1200);

        // New positions stop when day 2 starts: 1,795 s after the last statement.
        _rollAll(2);
        assertFalse(recon.upToDate());
        assertTrue(recon.alive());
        // The hatch opens 3,600 s after the last statement: 1,805 s later, a whole simulated day.
        vm.warp(START + DAY + 5 + 3600);
        assertTrue(recon.alive());
        vm.warp(START + DAY + 5 + 3601);
        assertFalse(recon.alive());
    }

    // ------------------------------------------------------------------ the loss budget

    /// @dev One account may use a fifth of a symbol's budget. A position is held to it a quarter of the limit
    /// beyond its side's scenario price, the furthest the side's count lags the price before a fill there is
    /// refused: a position that fits its share today fits it after a step of the price too.
    function test_RevertWhen_OneAccountWouldUseMoreThanItsShareOfABudget() public {
        address whale = _trader("whale", 100_000 * USD);
        Terms memory t = limits.terms(STOCK);
        // The scenario from the far end of the day's band: from the upper limit, 4,118, up to 7,018.
        (uint256 far,) = limits.scenarioFrom(STOCK, t.high, false);
        assertEq(t.high, 4118 * YEN);
        assertEq(far, 7018 * YEN);
        // The most shares that full leverage carries within one account's share of 12,000 there.
        uint256 fits = 600;
        while (_useAt(fits + 1, far) <= 12_000 * USD) {
            ++fits;
        }
        uint256 usage = _useAt(fits + 1, far);
        Order memory order = _order(whale, STOCK, false, fits + 1, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, fits + 1);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[whale], settlement.hashOrder(order));
        vm.expectRevert(abi.encodeWithSelector(IDeskBook.AccountShareExceeded.selector, 12_000 * USD, usage));
        settlement.settle(order, clientSig, fill, deskSig, riskSig);

        // That many fit, and then not one share more. At the side's own price they use far less than the share.
        _trade(whale, STOCK, false, fits, STOCK_BASE, LOT_MIN_BPS);
        assertLt(_position(whale, STOCK).usage, 8000 * USD);
        Order memory more = _order(whale, STOCK, false, 1, STOCK_BASE, LOT_MIN_BPS);
        fill = _fillOf(more, STOCK_BASE, 1);
        (deskSig, riskSig) = _deskAndRisk(fill);
        clientSig = _sign(keyOf[whale], settlement.hashOrder(more));
        vm.expectPartialRevert(IDeskBook.AccountShareExceeded.selector);
        settlement.settle(more, clientSig, fill, deskSig, riskSig);
    }

    /// @dev What a short of `size` shares at the base and at full leverage uses at `price`.
    function _useAt(uint256 size, uint256 price) internal pure returns (uint256) {
        uint256 margin = DeskMath.share(DeskMath.notional(size, STOCK_BASE, FX_BASE), LOT_MIN_BPS);
        return DeskMath.stockCount(false, size, STOCK_BASE, margin, price, price, FX_BASE, 50);
    }

    /// @dev The budget-full drill on the contract: five accounts fill a side's budget. A sixth order at
    /// full leverage is refused. The same order with more margin is accepted, because margin that covers
    /// the scenario uses no budget. Five accounts fill it only if one may use more than a fifth a quarter of
    /// the limit out, so here one may use all of it.
    function test_AFullBudgetRefusesLeverageAndAcceptsMargin() public {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.AccountShare, 0, BPS);
        for (uint256 i = 0; i < 5; ++i) {
            address bot = _trader(string.concat("bot ", vm.toString(i)), 100_000 * USD);
            _trade(bot, STOCK, false, 1115, STOCK_BASE, LOT_MIN_BPS);
        }
        uint256 used = settlement.budgetUsed(STOCK, 1);
        uint256 budget = limits.budgetOf(STOCK);
        assertEq(budget, 60_000 * USD);
        assertGt(used, 59_900 * USD);
        assertLe(used, budget);

        address late = _trader("late", 100_000 * USD);
        Order memory order = _order(late, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[late], settlement.hashOrder(order));
        vm.expectRevert(
            abi.encodeWithSelector(IDeskBook.BudgetFull.selector, budget, used + 1_057_291_304 + LOT_CLOSING)
        );
        settlement.settle(order, clientSig, fill, deskSig, riskSig);

        // With 72.55% margin the position covers the whole way to the scenario price and the cost of closing
        // there, and uses no budget.
        _trade(late, STOCK, false, 100, STOCK_BASE, 7255);
        assertEq(_position(late, STOCK).usage, 0);
        assertEq(settlement.budgetUsed(STOCK, 1), used);

        // The long side has a budget of its own.
        _trade(late, STOCK_2, true, 10, 4353 * YEN, 3000);
        assertEq(settlement.budgetUsed(STOCK, 0), 0);
    }

    /// @dev The index and the currency pair count the scenario move less the maintenance rate, whatever
    /// margin is posted. That makes their caps 600,000 and 1,000,000 a side.
    function test_TheIndexAndTheCurrencyPairUseBudgetByRate() public {
        address whale = _trader("whale", 400_000 * USD);
        // The share of one account is 12,000 of budget: about 118,800 of index notional at 10.1%, which is
        // the scenario move of 16% and 0.1% for closing, less the maintenance rate of 6%.
        _trade(whale, INDEX, true, 100, INDEX_BASE, 1200);
        uint256 notional = _position(whale, INDEX).notional;
        assertEq(settlement.budgetUsed(INDEX, 0), DeskMath.share(notional, 1010));

        // Twice the margin, the same usage: a position may lose down to maintenance before anyone may
        // reduce it, so the margin above it cannot be counted on. The side's use is a straight line in its
        // size, whoever holds it and with whatever margin.
        _trade(bob, INDEX, true, 10, INDEX_BASE, 2400);
        _trade(carol, INDEX, true, 10, INDEX_BASE, 1200);
        uint256 used = settlement.budgetUsed(INDEX, 0);
        assertEq(used, DeskMath.share(DeskMath.notional(120, INDEX_BASE, FX_BASE), 1010));
        assertEq(settlement.sideSize(INDEX, 0), 120);

        // Adding margin frees no budget either.
        vm.prank(bob);
        settlement.addMargin(INDEX, 500 * USD);
        assertEq(settlement.budgetUsed(INDEX, 0), used);

        // The currency pair, a short: 8% and 0.1% for closing, less 2% maintenance.
        _trade(alice, FX, false, 10_000, FX_BASE, 400);
        assertEq(settlement.budgetUsed(FX, 1), 610 * USD);
        // A long: its loss is paid in dollars at the rate after the fall, 8.7% and not 8%.
        _trade(bob, FX, true, 10_000, FX_BASE, 400);
        assertEq(settlement.budgetUsed(FX, 0), 680 * USD);
    }

    function test_TheIndexSideFillsAtSixHundredThousandOfNotional() public {
        // Five accounts, each at its share of 12,000: 291 units are 118,419 of notional.
        uint256 total = 0;
        for (uint256 i = 0; i < 5; ++i) {
            address bot = _trader(string.concat("bot ", vm.toString(i)), 100_000 * USD);
            vm.warp(block.timestamp + 1);
            _trade(bot, INDEX, true, 291, INDEX_BASE, 1200);
            total += _position(bot, INDEX).notional;
        }
        // Just under 594,060 of notional uses just under the 60,000 budget at 10.1%.
        assertGt(total, 592_000 * USD);
        assertLt(total, 594_060 * USD);
        assertGt(settlement.budgetUsed(INDEX, 0), 59_800 * USD);
        assertLe(settlement.budgetUsed(INDEX, 0), 60_000 * USD);

        address late = _trader("late", 100_000 * USD);
        vm.warp(block.timestamp + 1);
        Order memory order = _order(late, INDEX, true, 10, INDEX_BASE, 1200);
        Fill memory fill = _fillOf(order, INDEX_BASE, 10);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[late], settlement.hashOrder(order));
        vm.expectPartialRevert(IDeskBook.BudgetFull.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    function test_ClosingGivesTheBudgetBack() public {
        // One account may use the whole budget: held against the far end of the day's band, a fifth of it would
        // refuse these 1,000 shares.
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.AccountShare, 0, BPS);
        address whale = _trader("whale", 100_000 * USD);
        _trade(whale, STOCK, false, 1000, STOCK_BASE, LOT_MIN_BPS);
        uint256 used = settlement.budgetUsed(STOCK, 1);
        assertGt(used, 10_000 * USD);

        // What is left of the position is counted anew: three quarters, to within the rounding.
        _trade(whale, STOCK, true, 250, STOCK_BASE, 0);
        assertEq(settlement.budgetUsed(STOCK, 1), _position(whale, STOCK).usage);
        assertApproxEqAbs(settlement.budgetUsed(STOCK, 1), used - (used * 250) / 1000, 2);
        _trade(whale, STOCK, true, 750, STOCK_BASE, 0);
        assertEq(settlement.budgetUsed(STOCK, 1), 0);
        assertEq(settlement.openNotional(), 0);
    }

    /// @dev Less capital means smaller budgets the same day. Open positions stay; nothing new fits.
    function test_AFallInCapitalShrinksTheBudgetAtOnce() public {
        address whale = _trader("whale", 100_000 * USD);
        _trade(whale, STOCK, false, 500, STOCK_BASE, LOT_MIN_BPS);
        uint256 used = settlement.budgetUsed(STOCK, 1);

        // Capital falls to a twentieth: the symbol's budget is 3,000 and the position already uses more.
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.Capital, 0, 100_000 * USD);
        assertGt(used, limits.budgetOf(STOCK));

        Order memory order = _order(bob, STOCK, false, 10, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 10);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[bob], settlement.hashOrder(order));
        vm.expectPartialRevert(IDeskBook.BudgetFull.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);

        // The position that is there can still be closed.
        _trade(whale, STOCK, true, 500, STOCK_BASE, 0);
        assertEq(settlement.budgetUsed(STOCK, 1), 0);
    }

    // ------------------------------------------------------------------ the caps

    function test_RevertWhen_OpenNotionalWouldPassTheGlobalCap() public {
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.GlobalNotional, 0, 5000 * USD);

        // Ten index units are 4,069 dollars of notional.
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        _expectRevertOnOpen(
            bob, INDEX, true, 3, INDEX_BASE, abi.encodeWithSelector(IDeskBook.GlobalCapExceeded.selector)
        );
        _trade(bob, INDEX, true, 2, INDEX_BASE, 1200);

        // Closing makes room.
        _trade(alice, INDEX, false, 10, INDEX_BASE, 0);
        _trade(bob, INDEX, true, 3, INDEX_BASE, 1200);
    }

    /// @dev The chain produces several blocks in one second, and they share one timestamp. The cap is
    /// per second, so those blocks share one allowance.
    function test_ThePerSecondCapSpansTheBlocksOfOneSecond() public {
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.PerSecondNotional, 0, 10_000 * USD);

        // Five blocks, one timestamp. Ten index units are 4,069 dollars of notional.
        uint256 firstBlock = block.number;
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        vm.roll(firstBlock + 1);
        _trade(bob, INDEX, true, 10, INDEX_BASE, 1200);
        assertEq(settlement.secondNotional(), 2 * 4_069_367_057);
        assertEq(settlement.secondStamp(), block.timestamp);

        vm.roll(firstBlock + 2);
        _expectRevertOnOpen(
            carol, INDEX, true, 10, INDEX_BASE, abi.encodeWithSelector(IDeskBook.PerSecondCapExceeded.selector)
        );
        vm.roll(firstBlock + 4);
        // A closing fill counts as well.
        Order memory close = _order(alice, INDEX, false, 10, INDEX_BASE, 0);
        Fill memory fill = _fillOf(close, INDEX_BASE, 10);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(close));
        vm.expectRevert(IDeskBook.PerSecondCapExceeded.selector);
        settlement.settle(close, clientSig, fill, deskSig, riskSig);

        // The next second has a fresh allowance, in whatever block it starts.
        vm.roll(firstBlock + 5);
        vm.warp(block.timestamp + 1);
        _trade(carol, INDEX, true, 10, INDEX_BASE, 1200);
        assertEq(settlement.secondNotional(), 4_069_367_057);
    }

    // ------------------------------------------------------------------ the pause

    function test_APauseStopsEverySettlement() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        vm.prank(ops.guardian);
        limits.pause();

        _expectRevertOnOpen(bob, STOCK, true, 10, STOCK_BASE, abi.encodeWithSelector(IDeskBook.IsPaused.selector));

        Order memory close = _order(alice, STOCK, false, 100, STOCK_BASE, 0);
        Fill memory fill = _fillOf(close, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(close));
        vm.expectRevert(IDeskBook.IsPaused.selector);
        settlement.settle(close, clientSig, fill, deskSig, riskSig);

        // Margin can still be added: a position that could not be topped up in a pause would be reduced
        // after it.
        uint256 marginBefore = _position(alice, STOCK).margin;
        vm.prank(alice);
        settlement.addMargin(STOCK, 1 * USD);
        assertEq(_position(alice, STOCK).margin, marginBefore + 1 * USD);

        (uint256 nonce, Fill memory forced) =
            _forcedFill(settlement.FORCE_REDUCE(), alice, STOCK, STOCK_BASE, 10, FX_BASE);
        (deskSig, riskSig) = _deskAndRisk(forced);
        vm.expectRevert(IDeskBook.IsPaused.selector);
        settlement.forceReduce(alice, STOCK, nonce, forced, deskSig, riskSig);
        vm.expectRevert(IDeskBook.IsPaused.selector);
        settlement.takeOver(alice, STOCK, nonce, forced, deskSig, riskSig);
        vm.expectRevert(IDeskBook.IsPaused.selector);
        settlement.settleTakeover(STOCK, true, nonce, forced, deskSig, riskSig);
        vm.expectRevert(IDeskBook.IsPaused.selector);
        settlement.chargeInterest(0, new IDeskBook.InterestItem[](0), deskSig, riskSig);

        vm.prank(address(timelock));
        limits.unpause();
        (deskSig, riskSig) = _deskAndRisk(fill);
        settlement.settle(close, clientSig, fill, deskSig, riskSig);
        assertEq(_position(alice, STOCK).size, 0);
    }
}
