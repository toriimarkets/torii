// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {DeskLimits} from "../src/DeskLimits.sol";
import {Lock} from "../src/DeskTypes.sol";
import {ReconAttestor} from "../src/ReconAttestor.sol";
import {DeskFixture} from "./DeskFixture.sol";

contract ReconAttestorTest is DeskFixture {
    uint256 internal constant LOT_MIN_BPS = 2227;
    bytes32 internal constant REPORT = keccak256("the full report, kept offchain");

    function _post(uint256 day, uint256 capital, ReconAttestor.SymbolReport[] memory reports) internal {
        vm.prank(ops.attestor);
        recon.attest(day, capital, reports, REPORT);
    }

    function test_AnAttestationRecordsTheBookAndBeats() public {
        _trade(alice, STOCK, true, 300, STOCK_BASE, LOT_MIN_BPS);
        _trade(bob, STOCK, false, 20, STOCK_BASE, LOT_MIN_BPS);
        ReconAttestor.SymbolReport[] memory reports = _reports();
        // Clients are net long 280. The desk is long 250 at its liquidity providers and short 30 itself.
        reports[STOCK - 1].hedgeNet = 250;
        reports[STOCK - 1].deskInventory = -30;
        reports[STOCK - 1].budgetUsedLong = 3_100 * USD;
        reports[STOCK - 1].budgetUsedShort = 200 * USD;
        reports[STOCK - 1].mark = 3400 * YEN;

        vm.warp(START + DAY + 7);
        vm.expectEmit(address(recon));
        emit ReconAttestor.SymbolAttested(0, STOCK, 280, 250, -30, 8928, 3_100 * USD, 200 * USD, 3400 * YEN, Lock.None);
        vm.expectEmit(address(recon));
        emit ReconAttestor.Attested(0, 2_000_000 * USD, 2_000_000 * USD, REPORT);
        _post(0, 2_000_000 * USD, reports);

        assertEq(recon.lastAttestedAt(), START + DAY + 7);
        assertEq(recon.lastDay(), 0);
        assertTrue(recon.attested());
        assertEq(recon.markOf(STOCK), 3400 * YEN);
        assertEq(recon.markOf(FX), FX_BASE);
        (bytes32 reportHash, uint64 attestedAt, uint128 capital) = recon.records(0);
        assertEq(reportHash, REPORT);
        assertEq(attestedAt, START + DAY + 7);
        assertEq(capital, 2_000_000 * USD);
    }

    function test_CoverageIsTheHedgeOverTheClientNet() public view {
        assertEq(recon.coverageBps(280, 280), 10_000);
        assertEq(recon.coverageBps(280, 250), 8928);
        assertEq(recon.coverageBps(-400, -400), 10_000);
        assertEq(recon.coverageBps(-400, -300), 7500);
        // Hedged the wrong way round shows as a negative number.
        assertEq(recon.coverageBps(100, -50), -5000);
        // With no client position there is nothing to cover.
        assertEq(recon.coverageBps(0, 0), 10_000);
        assertEq(recon.coverageBps(0, 30), 10_000);
    }

    function test_TheHeartbeatLastsTwoSimulatedDays() public {
        assertTrue(recon.alive());
        assertEq(recon.HEARTBEAT_TIMEOUT(), 2 * DAY);
        vm.warp(START + 2 * DAY);
        assertTrue(recon.alive());
        vm.warp(START + 2 * DAY + 1);
        assertFalse(recon.alive());

        _post(0, 2_000_000 * USD, _reports());
        assertTrue(recon.alive());
        vm.warp(block.timestamp + 2 * DAY + 1);
        assertFalse(recon.alive());
    }

    function test_RevertWhen_SomeoneElseAttests() public {
        ReconAttestor.SymbolReport[] memory reports = _reports();
        vm.expectRevert(ReconAttestor.OnlyAttestor.selector);
        vm.prank(ops.riskSigner);
        recon.attest(0, 2_000_000 * USD, reports, REPORT);
        vm.expectRevert(ReconAttestor.OnlyAttestor.selector);
        recon.attest(0, 2_000_000 * USD, reports, REPORT);
    }

    /// @dev A statement is for a day that is over. Posted any earlier, its marks would not be the close.
    function test_ADayIsAttestedOnlyOnceItIsOver() public {
        ReconAttestor.SymbolReport[] memory reports = _reports();
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.DayNotOver.selector, 0, 0));
        _post(0, 2_000_000 * USD, reports);
        vm.warp(START + DAY - 1);
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.DayNotOver.selector, 0, 0));
        _post(0, 2_000_000 * USD, reports);
        vm.warp(START + DAY);
        _post(0, 2_000_000 * USD, reports);
        assertEq(recon.lastDay(), 0);
    }

    function test_DaysAreAttestedInOrderAndEachOnce() public {
        ReconAttestor.SymbolReport[] memory reports = _reports();
        vm.warp(START + 3 * DAY);
        _post(1, 2_000_000 * USD, reports);
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.DayAlreadyAttested.selector, 1));
        _post(1, 2_000_000 * USD, reports);
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.DayAlreadyAttested.selector, 0));
        _post(0, 2_000_000 * USD, reports);
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.DayNotOver.selector, 3, 3));
        _post(3, 2_000_000 * USD, reports);
        // A day may be skipped.
        vm.warp(START + 6 * DAY);
        _post(5, 2_000_000 * USD, reports);
        assertEq(recon.lastDay(), 5);
    }

    /// @dev Positions can be opened on a day only if the day before has been attested, or the system
    /// was deployed that day.
    function test_ADayIsOpenForNewPositionsOnceTheDayBeforeIsAttested() public {
        assertTrue(recon.upToDate());
        assertEq(recon.openThrough(), 0);
        vm.warp(START + DAY - 1);
        assertTrue(recon.upToDate());

        vm.warp(START + DAY);
        assertFalse(recon.upToDate());
        _post(0, 2_000_000 * USD, _reports());
        assertEq(recon.openThrough(), 1);
        assertTrue(recon.upToDate());
        vm.warp(START + 2 * DAY - 1);
        assertTrue(recon.upToDate());
        vm.warp(START + 2 * DAY);
        assertFalse(recon.upToDate());

        // After a gap, the statement of the last day that is over opens the current one.
        vm.warp(START + 9 * DAY + 100);
        _post(7, 2_000_000 * USD, _reports());
        assertFalse(recon.upToDate());
        _post(8, 2_000_000 * USD, _reports());
        assertTrue(recon.upToDate());
    }

    /// @dev A statement is built from a reading of the chain and lands some blocks later. A fill in
    /// between must not keep it out: the statement of a day is held against the count as it stood when
    /// that day ended.
    function test_AStatementBuiltBeforeAFillStillLands() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);

        // The day turns. Reconciliation reads the chain and builds the statement of day 0.
        vm.warp(START + DAY);
        ReconAttestor.SymbolReport[] memory reports = _reportsOf(0);
        assertEq(reports[STOCK - 1].clientNet, 100);

        // A second later a client's reduction of one share settles. A reduction needs no statement.
        vm.warp(block.timestamp + 1);
        _trade(alice, STOCK, false, 1, STOCK_BASE, 0);
        assertEq(settlement.clientNet(STOCK), 99);

        // The statement arrives, and is taken.
        _post(0, 2_000_000 * USD, reports);
        assertTrue(recon.upToDate());
    }

    /// @dev What the contract keeps of a day's end: the count after the last fill of that day, or of the
    /// last day before it that had one.
    function test_TheClientNetOfADaysEndIsKeptForEveryDay() public {
        assertEq(settlement.clientNetAtEndOf(STOCK, 0), 0);
        _trade(alice, STOCK, true, 300, STOCK_BASE, LOT_MIN_BPS);
        _trade(alice, STOCK, false, 100, STOCK_BASE, 0);
        assertEq(settlement.clientNetAtEndOf(STOCK, 0), 200, "the day so far");

        // Day 1 and day 2 have no fill. Day 3 has two, day 5 one that closes everything.
        vm.warp(START + 3 * DAY);
        _trade(alice, STOCK, false, 100, STOCK_BASE, 0);
        _trade(alice, STOCK, false, 50, STOCK_BASE, 0);
        vm.warp(START + 5 * DAY);
        _trade(alice, STOCK, false, 50, STOCK_BASE, 0);

        int256[7] memory expected = [int256(200), 200, 200, 50, 50, 0, 0];
        for (uint256 day = 0; day < expected.length; ++day) {
            assertEq(settlement.clientNetAtEndOf(STOCK, day), expected[day]);
        }
        // Another symbol has its own days.
        assertEq(settlement.clientNetAtEndOf(INDEX, 5), 0);
        assertEq(settlement.clientNet(STOCK), 0);
    }

    /// @dev The attestor cannot post a client position that differs from the chain's own count.
    function test_RevertWhen_TheClientNetIsNotTheChains() public {
        _trade(alice, STOCK, true, 300, STOCK_BASE, LOT_MIN_BPS);
        vm.warp(START + DAY);
        ReconAttestor.SymbolReport[] memory reports = _reports();
        reports[STOCK - 1].clientNet = 299;
        reports[STOCK - 1].hedgeNet = 299;
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.ClientNetMismatch.selector, STOCK, 299, 300));
        _post(0, 2_000_000 * USD, reports);
    }

    /// @dev Hedge position minus client net position is the desk's own position. The contract checks it.
    function test_RevertWhen_TheBooksDoNotAddUp() public {
        _trade(alice, STOCK, true, 300, STOCK_BASE, LOT_MIN_BPS);
        vm.warp(START + DAY);
        ReconAttestor.SymbolReport[] memory reports = _reports();
        reports[STOCK - 1].hedgeNet = 250;
        reports[STOCK - 1].deskInventory = -49;
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.IdentityBroken.selector, STOCK));
        _post(0, 2_000_000 * USD, reports);
    }

    function test_RevertWhen_AMarkIsOutsideTheBand() public {
        vm.warp(START + DAY);
        ReconAttestor.SymbolReport[] memory reports = _reports();
        reports[STOCK - 1].mark = STOCK_HIGH + 1;
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.MarkOutsideBand.selector, STOCK));
        _post(0, 2_000_000 * USD, reports);
        reports[STOCK - 1].mark = STOCK_LOW - 1;
        vm.expectRevert(abi.encodeWithSelector(ReconAttestor.MarkOutsideBand.selector, STOCK));
        _post(0, 2_000_000 * USD, reports);
        // The ends of the band are inside.
        reports[STOCK - 1].mark = STOCK_HIGH;
        _post(0, 2_000_000 * USD, reports);
        assertEq(recon.markOf(STOCK), STOCK_HIGH);
    }

    function test_RevertWhen_TheReportDoesNotCoverEverySymbolInOrder() public {
        vm.warp(START + DAY);
        ReconAttestor.SymbolReport[] memory all = _reports();
        ReconAttestor.SymbolReport[] memory short = new ReconAttestor.SymbolReport[](SYMBOLS - 1);
        for (uint256 i = 0; i < short.length; ++i) {
            short[i] = all[i];
        }
        vm.expectRevert(ReconAttestor.WrongSymbols.selector);
        _post(0, 2_000_000 * USD, short);

        (all[3], all[4]) = (all[4], all[3]);
        vm.expectRevert(ReconAttestor.WrongSymbols.selector);
        _post(0, 2_000_000 * USD, all);
    }

    /// @dev A statement narrows the budgets the same day, by a step of 5% of the capital at the most. It
    /// brings them back no further than the desk capital the vault itself holds.
    function test_ReportedCapitalLowersTheBudgetsAndBringsThemBackAsFarAsTheVaultHolds() public {
        vm.warp(START + DAY);
        vm.expectEmit(address(limits));
        emit DeskLimits.CapitalReported(1_600_000 * USD, 2_000_000 * USD, 1_900_000 * USD);
        _post(0, 1_600_000 * USD, _reports());
        assertEq(limits.capital(), 1_900_000 * USD);
        assertEq(limits.budgetOf(STOCK), 57_000 * USD);

        // The desk has paid a client 100,000 since: the vault holds 1,900,000 of desk capital.
        vm.prank(address(settlement));
        vault.release(alice, 0, int256(100_000 * USD), 0);
        vm.warp(START + 2 * DAY);
        vm.expectEmit(address(recon));
        // What was reported, and what was applied.
        emit ReconAttestor.Attested(1, 9_000_000 * USD, 1_900_000 * USD, REPORT);
        _post(1, 9_000_000 * USD, _reports());
        assertEq(limits.capital(), 1_900_000 * USD);
        assertEq(limits.budgetOf(STOCK), 57_000 * USD);
        (,, uint128 recorded) = recon.records(1);
        assertEq(recorded, 9_000_000 * USD, "the record keeps what was reported");
    }

    function test_RevertWhen_BuiltWithAMissingAddress() public {
        vm.expectRevert(ReconAttestor.ZeroAddress.selector);
        new ReconAttestor(address(0), address(limits), 3600);
        vm.expectRevert(ReconAttestor.ZeroAddress.selector);
        new ReconAttestor(address(settlement), address(0), 3600);
    }
}
