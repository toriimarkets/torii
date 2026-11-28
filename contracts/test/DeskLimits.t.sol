// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {DeskLimits} from "../src/DeskLimits.sol";
import {Kind, Lock, State, Terms} from "../src/DeskTypes.sol";
import {LimitTable} from "../src/LimitTable.sol";
import {ReconAttestor} from "../src/ReconAttestor.sol";
import {DeskFixture} from "./DeskFixture.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

contract DeskLimitsTest is DeskFixture {
    string internal constant VECTORS = "../packages/params/vectors/settlement-cases.generated.json";

    function _percentConfig() internal pure returns (DeskLimits.SymbolConfig memory) {
        return DeskLimits.SymbolConfig({
            kind: Kind.Percent,
            tickTable: LimitTable.TickTable.Narrow,
            imBps: 400,
            bandBps: 800,
            scenarioBps: 800,
            mmBps: 200,
            budgetBps: 300
        });
    }

    function _stockConfig() internal pure returns (DeskLimits.SymbolConfig memory) {
        return DeskLimits.SymbolConfig({
            kind: Kind.Stock,
            tickTable: LimitTable.TickTable.Narrow,
            imBps: 0,
            bandBps: 0,
            scenarioBps: 0,
            mmBps: 0,
            budgetBps: 300
        });
    }

    function _roles() internal view returns (DeskLimits.Roles memory) {
        return DeskLimits.Roles(ops.riskSigner, ops.deskSigner, ops.attestor, ops.guardian);
    }

    function _settings() internal pure returns (DeskLimits.Settings memory settings) {
        settings.epoch = START;
        settings.daySeconds = DAY;
        settings.capital = 1_000_000 * USD;
        settings.maxAccountShareBps = 2000;
    }

    function _one(DeskLimits.SymbolConfig memory config, uint256 base)
        internal
        pure
        returns (DeskLimits.Listing[] memory listings)
    {
        listings = new DeskLimits.Listing[](1);
        listings[0] = DeskLimits.Listing(config, base);
    }

    // ------------------------------------------------------------------ construction

    function test_RevertWhen_BuiltWithAnEpochInTheFutureOrADayWithoutLength() public {
        DeskLimits.Listing[] memory listings = _one(_percentConfig(), FX_BASE);
        DeskLimits.Settings memory settings = _settings();
        settings.epoch = START + 1;
        vm.expectRevert(DeskLimits.BadSettings.selector);
        new DeskLimits(address(1), address(2), _roles(), settings, listings);

        settings = _settings();
        settings.daySeconds = 0;
        vm.expectRevert(DeskLimits.BadSettings.selector);
        new DeskLimits(address(1), address(2), _roles(), settings, listings);
    }

    function test_RevertWhen_BuiltWithAShareOrAFeeAboveTheWhole() public {
        DeskLimits.Listing[] memory listings = _one(_percentConfig(), FX_BASE);
        DeskLimits.Settings memory settings = _settings();
        settings.maxAccountShareBps = BPS + 1;
        vm.expectRevert(DeskLimits.BadSettings.selector);
        new DeskLimits(address(1), address(2), _roles(), settings, listings);

        settings = _settings();
        settings.liquidationFeeBps = BPS + 1;
        vm.expectRevert(DeskLimits.BadSettings.selector);
        new DeskLimits(address(1), address(2), _roles(), settings, listings);
    }

    function test_RevertWhen_BuiltWithASecondCapOrACostOfClosingAboveTheWhole() public {
        DeskLimits.Listing[] memory listings = _one(_percentConfig(), FX_BASE);
        DeskLimits.Settings memory settings = _settings();
        settings.secondCapBps = BPS + 1;
        vm.expectRevert(DeskLimits.BadSettings.selector);
        new DeskLimits(address(1), address(2), _roles(), settings, listings);

        settings = _settings();
        settings.stockClosingBps = BPS + 1;
        vm.expectRevert(DeskLimits.BadSettings.selector);
        new DeskLimits(address(1), address(2), _roles(), settings, listings);
    }

    function test_RevertWhen_BuiltWithoutAnAdminOrAnAttestor() public {
        DeskLimits.Listing[] memory listings = _one(_percentConfig(), FX_BASE);
        vm.expectRevert(DeskLimits.ZeroAddress.selector);
        new DeskLimits(address(0), address(2), _roles(), _settings(), listings);
        vm.expectRevert(DeskLimits.ZeroAddress.selector);
        new DeskLimits(address(1), address(0), _roles(), _settings(), listings);
    }

    function test_RevertWhen_TheFirstSymbolIsNotTheCurrencyPair() public {
        vm.expectRevert(DeskLimits.BadSettings.selector);
        new DeskLimits(address(1), address(2), _roles(), _settings(), _one(_stockConfig(), STOCK_BASE));
        vm.expectRevert(DeskLimits.BadSettings.selector);
        new DeskLimits(address(1), address(2), _roles(), _settings(), new DeskLimits.Listing[](0));
    }

    function test_RevertWhen_TwoRolesShareAKeyOrOneIsMissing() public {
        DeskLimits.Listing[] memory listings = _one(_percentConfig(), FX_BASE);
        // One key could then settle a fill alone.
        DeskLimits.Roles memory roles = _roles();
        roles.deskSigner = roles.riskSigner;
        vm.expectRevert(DeskLimits.BadRoles.selector);
        new DeskLimits(address(1), address(2), roles, _settings(), listings);

        for (uint256 missing = 0; missing < 4; ++missing) {
            roles = _roles();
            if (missing == 0) roles.riskSigner = address(0);
            if (missing == 1) roles.deskSigner = address(0);
            if (missing == 2) roles.attestor = address(0);
            if (missing == 3) roles.guardian = address(0);
            vm.expectRevert(DeskLimits.BadRoles.selector);
            new DeskLimits(address(1), address(2), roles, _settings(), listings);
        }
    }

    function test_RevertWhen_ASymbolConfigMakesNoSense() public {
        DeskLimits.SymbolConfig memory config = _percentConfig();
        config.kind = Kind.None;
        _expectBadConfig(config);

        config = _percentConfig();
        config.budgetBps = uint32(BPS + 1);
        _expectBadConfig(config);

        config = _percentConfig();
        config.mmBps = uint32(BPS);
        _expectBadConfig(config);

        config = _percentConfig();
        config.bandBps = 0;
        _expectBadConfig(config);

        config = _percentConfig();
        config.bandBps = uint32(BPS);
        _expectBadConfig(config);

        config = _percentConfig();
        config.imBps = 0;
        _expectBadConfig(config);
    }

    function _expectBadConfig(DeskLimits.SymbolConfig memory config) internal {
        vm.expectRevert(DeskLimits.BadConfig.selector);
        vm.prank(address(timelock));
        limits.listSymbol(config, FX_BASE);
    }

    // ------------------------------------------------------------------ the simulated day

    /// @dev The contract's view of the simulated day against the phase table of `packages/params`.
    function test_Vectors_DayAndDaySession() public {
        string memory json = vm.readFile(VECTORS);
        uint256[] memory daySeconds = vm.parseJsonUintArray(json, ".session.daySeconds");
        uint256[] memory offset = vm.parseJsonUintArray(json, ".session.secondsSinceEpoch");
        uint256[] memory day = vm.parseJsonUintArray(json, ".session.day");
        uint256[] memory daySession = vm.parseJsonUintArray(json, ".session.daySession");
        assertGt(daySeconds.length, 80, "the vector file lost its cases");

        DeskLimits clock;
        uint256 built = 0;
        for (uint256 i = 0; i < daySeconds.length; ++i) {
            if (daySeconds[i] != built) {
                built = daySeconds[i];
                DeskLimits.Settings memory settings = _settings();
                settings.daySeconds = built;
                vm.warp(START);
                clock = new DeskLimits(address(1), address(2), _roles(), settings, _one(_percentConfig(), FX_BASE));
            }
            vm.warp(START + offset[i]);
            assertEq(clock.currentDay(), day[i], "day");
            assertEq(clock.inDaySession(), daySession[i] == 1, "day session");
        }
    }

    function test_TheDaySessionIsTheFirstThreeFifthsOfADay() public {
        assertTrue(limits.inDaySession());
        vm.warp(START + DAY_SESSION - 1);
        assertTrue(limits.inDaySession());
        vm.warp(START + DAY_SESSION);
        assertFalse(limits.inDaySession());
        vm.warp(START + DAY - 1);
        assertFalse(limits.inDaySession());
        assertEq(limits.currentDay(), 0);
        vm.warp(START + DAY);
        assertTrue(limits.inDaySession());
        assertEq(limits.currentDay(), 1);
    }

    // ------------------------------------------------------------------ the daily roll

    function test_RollSetsTheBandFromTheClose() public {
        vm.warp(START + DAY);
        vm.expectEmit(address(limits));
        // Base 3,500: limit 700, band 2,800 to 4,200, margin 20%. Two locked days up and one and a half
        // limits more end at 5,950, which is 2,450 from the base.
        emit DeskLimits.BandSet(STOCK, 1, 3500 * YEN, 2800 * YEN, 4200 * YEN, 2000, 2450 * YEN);
        _roll(1, STOCK, 3500 * YEN);

        DeskLimits.SymbolDay memory day = _symbolDay(STOCK);
        assertEq(day.day, 1);
        assertEq(day.base, 3500 * YEN);
        assertEq(day.low, 2800 * YEN);
        assertEq(day.high, 4200 * YEN);
        assertEq(day.imBps, 2000);
        assertEq(day.scenarioMove, 2450 * YEN);
        assertEq(day.upStreak, 0);
        assertEq(day.downStreak, 0);
        // The scenario prices of the day are the base plus and minus that move.
        assertEq(limits.terms(STOCK).scenarioLow, 1050 * YEN);
        assertEq(limits.terms(STOCK).scenarioHigh, 5950 * YEN);
    }

    function test_RollOfThePercentKindKeepsItsConfiguredRates() public {
        vm.warp(START + DAY);
        _roll(1, INDEX, 66_000 * YEN);
        DeskLimits.SymbolDay memory day = _symbolDay(INDEX);
        assertEq(day.low, 55_440 * YEN);
        assertEq(day.high, 76_560 * YEN);
        assertEq(day.imBps, 1200);
        // 16% of 66,000.
        assertEq(day.scenarioMove, 10_560 * YEN);
    }

    function test_RevertWhen_SomeoneElseRolls() public {
        vm.warp(START + DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_BASE, 0);
        vm.expectRevert(DeskLimits.OnlyRiskSigner.selector);
        vm.prank(ops.deskSigner);
        limits.rollDay(1, rolls);
    }

    function test_RevertWhen_RollingADayThatHasNotStarted() public {
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_BASE, 0);
        vm.warp(START + DAY - 1);
        vm.expectRevert(DeskLimits.DayNotStarted.selector);
        vm.prank(ops.riskSigner);
        limits.rollDay(1, rolls);
    }

    function test_RevertWhen_RollingADayTwiceOrGoingBack() public {
        vm.warp(START + 2 * DAY);
        _roll(2, STOCK, STOCK_BASE);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_BASE, 0);
        vm.startPrank(ops.riskSigner);
        vm.expectRevert(DeskLimits.DayAlreadyRolled.selector);
        limits.rollDay(2, rolls);
        vm.expectRevert(DeskLimits.DayAlreadyRolled.selector);
        limits.rollDay(1, rolls);
        vm.stopPrank();
    }

    /// @dev A band moves by at most one limit a day, whoever holds the risk signer's key.
    function test_RevertWhen_TheCloseIsOutsideTheBandItClosedIn() public {
        vm.warp(START + DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        vm.startPrank(ops.riskSigner);
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_HIGH + 1, 0);
        vm.expectRevert(DeskLimits.CloseOutsideBand.selector);
        limits.rollDay(1, rolls);
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_LOW - 1, 0);
        vm.expectRevert(DeskLimits.CloseOutsideBand.selector);
        limits.rollDay(1, rolls);
        rolls[0] = DeskLimits.DayRoll(99, STOCK_BASE, 0);
        vm.expectRevert(abi.encodeWithSelector(DeskLimits.UnknownSymbol.selector, 99));
        limits.rollDay(1, rolls);
        vm.stopPrank();
    }

    function test_AnExDividendDayLowersTheBaseBelowTheClose() public {
        vm.warp(START + DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        // The stock closed at its upper limit, 4,118. The exchange takes 80 off for the dividend.
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_HIGH, 80 * YEN);
        vm.prank(ops.riskSigner);
        limits.rollDay(1, rolls);

        DeskLimits.SymbolDay memory day = _symbolDay(STOCK);
        assertEq(day.base, 4038 * YEN);
        assertEq(day.low, 3338 * YEN);
        assertEq(day.high, 4738 * YEN);
        // The close was at the limit, whatever the base is.
        assertEq(day.upStreak, 1);
    }

    /// A stock that closes at its upper limit day after day is rolled every day, however high it gets. The
    /// limit table once ended at 150,000 yen, and a scenario needs the limits two rows above the base: from
    /// a close of 100,000 yen the roll reverted, and with it the roll of every symbol in the same call.
    function test_AStockIsRolledAllTheWayUpTheLimitTable() public {
        uint256 day = 0;
        while (_symbolDay(STOCK).base < 2_000_000 * YEN) {
            ++day;
            vm.warp(START + day * DAY);
            // The currency pair in the same call, as the kernel sends it.
            DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](2);
            rolls[0] = DeskLimits.DayRoll(FX, FX_BASE, 0);
            rolls[1] = DeskLimits.DayRoll(STOCK, _symbolDay(STOCK).high, 0);
            vm.prank(ops.riskSigner);
            limits.rollDay(day, rolls);
            assertEq(_symbolDay(STOCK).day, day);
            assertEq(_symbolDay(FX).day, day);
        }
        // From 3,418 yen: past 100,000 yen after 19 closes at the limit, and on from there.
        assertGt(day, 30);
        DeskLimits.SymbolDay memory stock = _symbolDay(STOCK);
        assertGt(stock.scenarioMove, stock.high - stock.base);
        // The timelock can set a base up there as well.
        vm.prank(address(timelock));
        limits.resetBand(STOCK, 120_000 * YEN);
        assertEq(_symbolDay(STOCK).high, 150_000 * YEN);
    }

    /// The amount is the risk signer's word. It cannot take the base out of the band the stock closed in:
    /// a band moves by at most one limit a day, on an ex-dividend day too.
    /// @dev The independent review's test of the first fix of F-09, which stopped the base at the lower end
    /// of the band the stock closed in. After a close at the lower limit the desk's band was then higher
    /// than the exchange's by the dividend: what traded below it could not be closed, and a long margined
    /// to the desk's band was short of the market's limit by the dividend a share.
    function test_TheBandOfAnExDividendDayIsTheExchangesBand() public {
        vm.warp(START + DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        // The stock closed at its lower limit, 2,718, and a tenth of that goes ex-dividend.
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_LOW, STOCK_LOW / 10);
        vm.prank(ops.riskSigner);
        limits.rollDay(1, rolls);

        uint256 exchangeBase = STOCK_LOW - STOCK_LOW / 10;
        (uint256 exchangeLow, uint256 exchangeHigh) = LimitTable.band(exchangeBase, LimitTable.TickTable.Narrow);
        DeskLimits.SymbolDay memory day = _symbolDay(STOCK);
        assertEq(day.base, exchangeBase, "the base is the exchange's: the close less the dividend");
        assertEq(day.low, exchangeLow);
        assertEq(day.high, exchangeHigh);
        // One limit, and the dividend: no more.
        assertEq(STOCK_BASE - day.base, STOCK_LIMIT + STOCK_LOW / 10);
        assertEq(day.downStreak, 1);
    }

    /// The margin rule tests a position against the band announced for tomorrow. On the eve of an
    /// ex-dividend day the announcement carries the amount, so the band it announces is the band the
    /// roll then sets.
    function test_TheBandOfAnExDividendRollIsTheBandThatWasAnnounced() public {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(STOCK, 3300 * YEN, 80 * YEN);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
        DeskLimits.SymbolDay memory eve = _symbolDay(STOCK);
        // From a base of 3,220, not from the close of 3,300.
        assertEq(eve.nextLow, 2520 * YEN);
        assertEq(eve.nextHigh, 3920 * YEN);

        vm.warp(START + DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        rolls[0] = DeskLimits.DayRoll(STOCK, 3300 * YEN, 80 * YEN);
        vm.prank(ops.riskSigner);
        limits.rollDay(1, rolls);
        DeskLimits.SymbolDay memory day = _symbolDay(STOCK);
        assertEq(day.base, 3220 * YEN);
        assertEq(day.low, eve.nextLow);
        assertEq(day.high, eve.nextHigh);
    }

    /// The same at the lower limit. The announcement that carries the amount announces the band the roll
    /// then sets, and that band lies the dividend below the band of the close alone.
    function test_AtTheLowerLimitTheRollSetsTheBandThatWasAnnouncedWithTheAmount() public {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(STOCK, STOCK_LOW, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
        uint256 ofTheCloseAlone = _symbolDay(STOCK).nextLow;
        items[0] = DeskLimits.NextBand(STOCK, STOCK_LOW, STOCK_LOW / 20);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
        uint256 announced = _symbolDay(STOCK).nextLow;
        assertLt(announced, ofTheCloseAlone);

        vm.warp(START + DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_LOW, STOCK_LOW / 20);
        vm.prank(ops.riskSigner);
        limits.rollDay(1, rolls);
        assertEq(_symbolDay(STOCK).low, announced, "the roll set another band than the one announced");
    }

    function test_RevertWhen_AnAnnouncementNamesAnAmountThatIsNotPlausible() public {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        vm.startPrank(ops.riskSigner);
        // More than a tenth of the close.
        items[0] = DeskLimits.NextBand(STOCK, STOCK_BASE, 342 * YEN);
        vm.expectRevert(DeskLimits.BadExDividend.selector);
        limits.announceNextBand(items);
        // The index pays no dividend.
        items[0] = DeskLimits.NextBand(INDEX, INDEX_BASE, 1);
        vm.expectRevert(DeskLimits.BadExDividend.selector);
        limits.announceNextBand(items);
        vm.stopPrank();
    }

    function test_RevertWhen_TheExDividendAdjustmentIsNotPlausible() public {
        vm.warp(START + DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        vm.startPrank(ops.riskSigner);
        // More than a tenth of the close.
        rolls[0] = DeskLimits.DayRoll(STOCK, STOCK_BASE, 342 * YEN);
        vm.expectRevert(DeskLimits.BadExDividend.selector);
        limits.rollDay(1, rolls);
        // The index pays no dividend.
        rolls[0] = DeskLimits.DayRoll(INDEX, INDEX_BASE, 1);
        vm.expectRevert(DeskLimits.BadExDividend.selector);
        limits.rollDay(1, rolls);
        // Exactly a tenth is allowed.
        rolls[0] = DeskLimits.DayRoll(STOCK, 3410 * YEN, 341 * YEN);
        limits.rollDay(1, rolls);
        vm.stopPrank();
        assertEq(_symbolDay(STOCK).base, 3069 * YEN);
    }

    function test_AStreakCountsConsecutiveClosesAtTheSameLimit() public {
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_HIGH);
        assertEq(_symbolDay(STOCK).upStreak, 1);

        vm.warp(START + 2 * DAY);
        _roll(2, STOCK, _symbolDay(STOCK).high);
        assertEq(_symbolDay(STOCK).upStreak, 2);
        assertEq(_symbolDay(STOCK).downStreak, 0);

        // A close away from the limit ends it.
        vm.warp(START + 3 * DAY);
        _roll(3, STOCK, _symbolDay(STOCK).base);
        assertEq(_symbolDay(STOCK).upStreak, 0);

        vm.warp(START + 4 * DAY);
        _roll(4, STOCK, _symbolDay(STOCK).low);
        assertEq(_symbolDay(STOCK).downStreak, 1);
        assertEq(_symbolDay(STOCK).upStreak, 0);
    }

    function test_ASkippedDayBreaksAStreak() public {
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_HIGH);
        // Nobody rolled day 2. Day 3 closes at the limit of the last band, but the days are not consecutive.
        vm.warp(START + 3 * DAY);
        _roll(3, STOCK, _symbolDay(STOCK).high);
        assertEq(_symbolDay(STOCK).upStreak, 1);
    }

    function test_ASkippedDayBreaksAStreakAtTheLowerLimitToo() public {
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_LOW);
        assertEq(_symbolDay(STOCK).downStreak, 1);
        vm.warp(START + 3 * DAY);
        _roll(3, STOCK, _symbolDay(STOCK).low);
        assertEq(_symbolDay(STOCK).downStreak, 1);
    }

    /// @dev A stock that falls by its limit every day ends at one yen, where the lower limit stays. The
    /// streak counter stops at its largest value instead of overflowing, so the roll never gets stuck.
    function test_AStreakStopsCountingAtItsLargestValue() public {
        for (uint256 day = 1; day <= 300; ++day) {
            vm.warp(START + day * DAY);
            _roll(day, STOCK, _symbolDay(STOCK).low);
        }
        DeskLimits.SymbolDay memory last = _symbolDay(STOCK);
        assertEq(last.base, 1 * YEN);
        assertEq(last.low, 1 * YEN);
        assertEq(last.high, 31 * YEN);
        assertEq(last.downStreak, 255);
        assertEq(last.upStreak, 0);
        // At one yen the scenario move is far larger than the base: the lower scenario price is zero.
        assertGt(last.scenarioMove, last.base);
        assertEq(limits.terms(STOCK).scenarioLow, 0);
        assertEq(limits.terms(STOCK).scenarioHigh, uint256(last.base) + last.scenarioMove);
    }

    function test_MissedDaysAreRolledOneAfterAnother() public {
        vm.warp(START + 5 * DAY);
        _roll(1, STOCK, STOCK_HIGH);
        _roll(2, STOCK, _symbolDay(STOCK).high);
        _roll(5, STOCK, _symbolDay(STOCK).base);
        assertEq(_symbolDay(STOCK).day, 5);
        // Day 1 closed at 4,118 and day 2 at 4,818, where the stock stayed.
        assertEq(_symbolDay(STOCK).base, 4818 * YEN);
    }

    function testFuzz_ARollGivesABandThatHoldsItsBase(uint256 closeOffset) public {
        uint256 close = STOCK_LOW + bound(closeOffset, 0, STOCK_HIGH - STOCK_LOW);
        vm.warp(START + DAY);
        _roll(1, STOCK, close);
        DeskLimits.SymbolDay memory day = _symbolDay(STOCK);
        assertEq(day.base, close);
        assertLt(day.low, close);
        assertGt(day.high, close);
        assertEq(day.imBps, (BPS * LimitTable.limit(close) + close - 1) / close);
    }

    // ------------------------------------------------------------------ tomorrow's band

    function test_AnnounceNextBandStoresTomorrowsBand() public {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](2);
        // The stock is heading for a close at 2,900: tomorrow's band would be 2,400 to 3,400.
        items[0] = DeskLimits.NextBand(STOCK, 2900 * YEN, 0);
        // The yen is heading for 150: tomorrow's FX band would start at 138.
        items[1] = DeskLimits.NextBand(FX, 150 * YEN, 0);
        vm.expectEmit(address(limits));
        emit DeskLimits.NextBandAnnounced(STOCK, 0, 2900 * YEN, 2400 * YEN, 3400 * YEN);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);

        Terms memory t = limits.terms(STOCK);
        assertEq(t.nextLow, 2400 * YEN);
        assertEq(t.nextHigh, 3400 * YEN);
        assertEq(t.low, STOCK_LOW);
        // The FX floor is the lower of today's and tomorrow's low.
        assertEq(t.fxFloor, 138 * YEN);
        assertEq(t.fxLow, FX_LOW);
    }

    function test_AHigherFxBandTomorrowDoesNotRaiseTheFloor() public {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(FX, 170 * YEN, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
        assertEq(limits.terms(STOCK).fxFloor, FX_LOW);
    }

    function test_ARollClearsTheAnnouncedBand() public {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(STOCK, 2900 * YEN, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
        vm.warp(START + DAY);
        _roll(1, STOCK, 2900 * YEN);
        Terms memory t = limits.terms(STOCK);
        assertEq(t.nextHigh, 0);
        assertEq(t.nextLow, 0);
        assertEq(t.low, 2400 * YEN);
    }

    function test_RevertWhen_AnnouncingOnAStaleBandOrFromAPriceOutsideIt() public {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(STOCK, STOCK_HIGH + 1, 0);
        vm.startPrank(ops.riskSigner);
        vm.expectRevert(DeskLimits.CloseOutsideBand.selector);
        limits.announceNextBand(items);
        items[0] = DeskLimits.NextBand(STOCK, STOCK_LOW - 1, 0);
        vm.expectRevert(DeskLimits.CloseOutsideBand.selector);
        limits.announceNextBand(items);

        vm.warp(START + DAY);
        items[0] = DeskLimits.NextBand(STOCK, STOCK_BASE, 0);
        vm.expectRevert(DeskLimits.BandNotCurrent.selector);
        limits.announceNextBand(items);
        vm.stopPrank();

        vm.expectRevert(DeskLimits.OnlyRiskSigner.selector);
        vm.prank(ops.guardian);
        limits.announceNextBand(items);
    }

    // ------------------------------------------------------------------ the expanded limit

    function _lockUpTwoDays() internal {
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_HIGH);
        vm.warp(START + 2 * DAY);
        _roll(2, STOCK, _symbolDay(STOCK).high);
    }

    function test_TwoDaysAtTheUpperLimitWidenItFourTimesOnTheThird() public {
        _lockUpTwoDays();
        // Day 1 closed at 4,118 and day 2 at 4,818. Base 4,818, limit 700: up to 7,618 today.
        vm.expectEmit(address(limits));
        emit DeskLimits.BandSet(STOCK, 2, 4818 * YEN, 4118 * YEN, 7618 * YEN, 1453, 3200 * YEN);
        vm.prank(ops.riskSigner);
        limits.setExpandedLimit(STOCK, true);
        DeskLimits.SymbolDay memory day = _symbolDay(STOCK);
        assertEq(day.low, 4118 * YEN);
        assertEq(day.high, 7618 * YEN);
    }

    function test_TwoDaysAtTheLowerLimitWidenThatSide() public {
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_LOW);
        vm.warp(START + 2 * DAY);
        _roll(2, STOCK, _symbolDay(STOCK).low);
        // 2,718 then 2,218. Base 2,218, limit 500: down to 218 today.
        vm.prank(ops.riskSigner);
        limits.setExpandedLimit(STOCK, false);
        DeskLimits.SymbolDay memory day = _symbolDay(STOCK);
        assertEq(day.low, 218 * YEN);
        assertEq(day.high, 2718 * YEN);
    }

    function test_TheWideLimitStaysWhileTheStockKeepsClosingAtIt() public {
        _lockUpTwoDays();
        vm.prank(ops.riskSigner);
        limits.setExpandedLimit(STOCK, true);
        vm.warp(START + 3 * DAY);
        _roll(3, STOCK, 7618 * YEN);
        assertEq(_symbolDay(STOCK).upStreak, 3);
        vm.prank(ops.riskSigner);
        limits.setExpandedLimit(STOCK, true);
        // Base 7,618, limit 1,500: four limits up is 13,618, which rounds up to the 5 yen tick.
        assertEq(_symbolDay(STOCK).high, 13_620 * YEN);
    }

    function test_RevertWhen_TheLimitIsWidenedWithoutTwoLimitDays() public {
        vm.startPrank(ops.riskSigner);
        vm.expectRevert(DeskLimits.NoTwoLimitDays.selector);
        limits.setExpandedLimit(STOCK, true);
        vm.stopPrank();

        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_HIGH);
        vm.startPrank(ops.riskSigner);
        vm.expectRevert(DeskLimits.NoTwoLimitDays.selector);
        limits.setExpandedLimit(STOCK, true);
        vm.stopPrank();

        vm.warp(START + 2 * DAY);
        _roll(2, STOCK, _symbolDay(STOCK).high);
        vm.startPrank(ops.riskSigner);
        // Two days up do not widen the lower side.
        vm.expectRevert(DeskLimits.NoTwoLimitDays.selector);
        limits.setExpandedLimit(STOCK, false);
        vm.expectRevert(DeskLimits.NotAStock.selector);
        limits.setExpandedLimit(INDEX, true);
        vm.stopPrank();

        vm.expectRevert(DeskLimits.OnlyRiskSigner.selector);
        vm.prank(ops.guardian);
        limits.setExpandedLimit(STOCK, true);

        // The next day the band is stale until someone rolls it.
        vm.warp(START + 3 * DAY);
        vm.expectRevert(DeskLimits.BandNotCurrent.selector);
        vm.prank(ops.riskSigner);
        limits.setExpandedLimit(STOCK, true);
    }

    // ------------------------------------------------------------------ tightening and loosening

    function test_TheRiskSignerAndTheGuardianTightenAState() public {
        vm.expectEmit(address(limits));
        emit DeskLimits.StateChanged(STOCK, State.CloseOnly, Lock.None);
        vm.prank(ops.riskSigner);
        limits.tightenState(STOCK, State.CloseOnly, Lock.None);

        vm.prank(ops.guardian);
        limits.tightenState(STOCK, State.Frozen, Lock.Up);
        Terms memory t = limits.terms(STOCK);
        assertEq(uint8(t.state), uint8(State.Frozen));
        assertEq(uint8(t.lock), uint8(Lock.Up));

        // The lock of a frozen stock can still be corrected.
        vm.prank(ops.riskSigner);
        limits.tightenState(STOCK, State.Frozen, Lock.Down);
        assertEq(uint8(limits.terms(STOCK).lock), uint8(Lock.Down));
    }

    /// @dev Automation may only tighten.
    function test_RevertWhen_AutomationLoosensAState() public {
        _setState(STOCK, State.Frozen, Lock.None);
        vm.startPrank(ops.riskSigner);
        vm.expectRevert(DeskLimits.NotTighter.selector);
        limits.tightenState(STOCK, State.CloseOnly, Lock.None);
        vm.expectRevert(DeskLimits.NotTighter.selector);
        limits.tightenState(STOCK, State.Open, Lock.None);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.setState(STOCK, State.Open, Lock.None);
        vm.stopPrank();

        vm.expectRevert(DeskLimits.OnlyRiskSignerOrGuardian.selector);
        vm.prank(ops.deskSigner);
        limits.tightenState(STOCK, State.Frozen, Lock.None);
    }

    /// @dev Loosening needs a human and a delay: the admin key schedules, waits, and executes.
    function test_LooseningAStateGoesThroughTheTimelock() public {
        _setState(STOCK, State.Frozen, Lock.Up);
        bytes memory call = abi.encodeCall(limits.setState, (STOCK, State.Open, Lock.None));

        // Not even the admin key can do it directly, or without waiting.
        vm.prank(ops.admin);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.setState(STOCK, State.Open, Lock.None);

        vm.startPrank(ops.admin);
        timelock.schedule(address(limits), 0, call, bytes32(0), bytes32(0), 120);
        vm.warp(block.timestamp + 119);
        bytes32 id = timelock.hashOperation(address(limits), 0, call, bytes32(0), bytes32(0));
        vm.expectRevert(
            abi.encodeWithSelector(
                TimelockController.TimelockUnexpectedOperationState.selector,
                id,
                bytes32(1 << uint8(TimelockController.OperationState.Ready))
            )
        );
        timelock.execute(address(limits), 0, call, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 1);
        timelock.execute(address(limits), 0, call, bytes32(0), bytes32(0));
        vm.stopPrank();

        assertEq(uint8(limits.terms(STOCK).state), uint8(State.Open));
        assertEq(uint8(limits.terms(STOCK).lock), uint8(Lock.None));
    }

    function test_RevertWhen_ALockIsSetOnSomethingThatIsNotAFrozenStock() public {
        vm.startPrank(ops.riskSigner);
        vm.expectRevert(DeskLimits.LockNeedsFrozenStock.selector);
        limits.tightenState(STOCK, State.CloseOnly, Lock.Up);
        vm.expectRevert(DeskLimits.LockNeedsFrozenStock.selector);
        limits.tightenState(INDEX, State.Frozen, Lock.Down);
        vm.expectRevert(abi.encodeWithSelector(DeskLimits.UnknownSymbol.selector, 0));
        limits.tightenState(0, State.Frozen, Lock.None);
        vm.stopPrank();
    }

    function test_TheRiskSignerLowersEveryLimit() public {
        vm.startPrank(ops.riskSigner);
        vm.expectEmit(address(limits));
        emit DeskLimits.LimitTightened(DeskLimits.Limit.Capital, 0, 2_000_000 * USD, 1_500_000 * USD);
        limits.tightenLimit(DeskLimits.Limit.Capital, 0, 1_500_000 * USD);
        limits.tightenLimit(DeskLimits.Limit.GlobalNotional, 0, 1_000_000 * USD);
        limits.tightenLimit(DeskLimits.Limit.PerSecondNotional, 0, 10_000 * USD);
        limits.tightenLimit(DeskLimits.Limit.AccountShare, 0, 1000);
        limits.tightenLimit(DeskLimits.Limit.MaxInterest, 0, 5);
        limits.tightenLimit(DeskLimits.Limit.SymbolBudget, STOCK, 150);
        vm.stopPrank();

        assertEq(limits.capital(), 1_500_000 * USD);
        assertEq(limits.globalNotionalCap(), 1_000_000 * USD);
        assertEq(limits.perSecondNotionalCap(), 10_000 * USD);
        assertEq(limits.maxAccountShareBps(), 1000);
        assertEq(limits.maxInterestBps(), 5);
        // Half the share of a smaller capital, and a tenth of that per account.
        assertEq(limits.budgetOf(STOCK), 22_500 * USD);
        assertEq(limits.terms(STOCK).accountBudget, 2250 * USD);
        assertEq(limits.budgetOf(STOCK_2), 45_000 * USD);
    }

    function test_RevertWhen_AutomationRaisesALimit() public {
        vm.startPrank(ops.riskSigner);
        for (uint256 i = 0; i <= uint256(DeskLimits.Limit.SymbolBudget); ++i) {
            DeskLimits.Limit limit = DeskLimits.Limit(i);
            uint256 current = _limit(limit);
            vm.expectRevert(DeskLimits.NotTighter.selector);
            limits.tightenLimit(limit, STOCK, current + 1);
            // Setting a limit to what it is changes nothing and is allowed.
            limits.tightenLimit(limit, STOCK, current);
            vm.expectRevert(DeskLimits.OnlyAdmin.selector);
            limits.setLimit(limit, STOCK, current + 1);
        }
        vm.stopPrank();

        vm.expectRevert(DeskLimits.OnlyRiskSigner.selector);
        vm.prank(ops.guardian);
        limits.tightenLimit(DeskLimits.Limit.Capital, 0, 1);
    }

    function _limit(DeskLimits.Limit limit) internal view returns (uint256) {
        if (limit == DeskLimits.Limit.Capital) return limits.capital();
        if (limit == DeskLimits.Limit.GlobalNotional) return limits.globalNotionalCap();
        if (limit == DeskLimits.Limit.PerSecondNotional) return limits.perSecondNotionalCap();
        if (limit == DeskLimits.Limit.AccountShare) return limits.maxAccountShareBps();
        if (limit == DeskLimits.Limit.MaxInterest) return limits.maxInterestBps();
        return limits.symbolOf(STOCK).config.budgetBps;
    }

    function test_TheAdminRaisesALimitThroughTheTimelock() public {
        _throughTimelock(
            address(limits), abi.encodeCall(limits.setLimit, (DeskLimits.Limit.GlobalNotional, 0, 9_000_000 * USD))
        );
        assertEq(limits.globalNotionalCap(), 9_000_000 * USD);

        vm.startPrank(address(timelock));
        vm.expectEmit(address(limits));
        emit DeskLimits.LimitSet(DeskLimits.Limit.SymbolBudget, STOCK, 300, 500);
        limits.setLimit(DeskLimits.Limit.SymbolBudget, STOCK, 500);
        vm.expectRevert(DeskLimits.BadSettings.selector);
        limits.setLimit(DeskLimits.Limit.SymbolBudget, STOCK, BPS + 1);
        vm.expectRevert(DeskLimits.BadSettings.selector);
        limits.setLimit(DeskLimits.Limit.AccountShare, 0, BPS + 1);
        vm.expectRevert(abi.encodeWithSelector(DeskLimits.UnknownSymbol.selector, 77));
        limits.setLimit(DeskLimits.Limit.SymbolBudget, 77, 100);
        vm.stopPrank();
        assertEq(limits.budgetOf(STOCK), 100_000 * USD);
    }

    function test_PauseIsInstantAndUnpauseIsTheAdmins() public {
        vm.expectRevert(DeskLimits.OnlyRiskSignerOrGuardian.selector);
        vm.prank(ops.attestor);
        limits.pause();

        vm.expectEmit(address(limits));
        emit DeskLimits.Paused(ops.guardian);
        vm.prank(ops.guardian);
        limits.pause();
        assertTrue(limits.paused());
        assertTrue(limits.terms(STOCK).paused);

        vm.prank(ops.guardian);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.unpause();
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.unpause();

        vm.prank(address(timelock));
        limits.unpause();
        assertFalse(limits.paused());

        // The risk signer can pause as well.
        vm.prank(ops.riskSigner);
        limits.pause();
        assertTrue(limits.paused());
    }

    // ------------------------------------------------------------------ what positions are counted against

    function _announceOne(uint256 symbolId, uint256 close) internal {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(symbolId, close, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
    }

    function test_AStockIsCountedAgainstTheScenarioFromItsBase() public view {
        DeskLimits.Count memory count = limits.countOf(STOCK);
        assertEq(count.base, STOCK_BASE);
        assertEq(count.close, STOCK_BASE);
        // One clock numbers the counts of all symbols. The twelve listings took 1 to 12.
        assertEq(count.number, STOCK);
        assertEq(count.sinceLong, STOCK);
        assertEq(count.sinceShort, STOCK);
        assertEq(limits.countClock(), 12);
        // 3,418: two days locked up and one and a half limits more end at 5,868, which is 2,450 away.
        assertEq(count.move, 2450 * YEN);
        (uint256 up, uint256 down) = LimitTable.disasterMove(STOCK_BASE, LimitTable.TickTable.Narrow);
        assertEq(count.disasterHigh, STOCK_BASE + up);
        assertEq(count.disasterLow, STOCK_BASE - down);

        Terms memory t = limits.terms(STOCK);
        assertEq(t.countBase, STOCK_BASE);
        assertEq(t.countLow, 968 * YEN);
        assertEq(t.countHigh, 5868 * YEN);
        assertEq(t.countNumber, STOCK);
        assertEq(t.closingBps, 50);
        assertEq(t.fxCount, FX_BASE);
        assertEq(t.quarterLimit, STOCK_LIMIT / 4);
        // Half the disaster budget for each side of a stock: 15% of capital.
        assertEq(t.secondBudget, 300_000 * USD);

        // The scenario from the base itself is the count's.
        (uint256 single, uint256 disaster) = limits.scenarioFrom(STOCK, STOCK_BASE, true);
        assertEq(single, t.countLow);
        assertEq(disaster, t.disasterLow);
        (single, disaster) = limits.scenarioFrom(STOCK, STOCK_BASE, false);
        assertEq(single, t.countHigh);
        assertEq(disaster, t.disasterHigh);
    }

    /// @dev A new base starts a count of each side whose own scenario prices it makes worse, and of no
    /// other.
    function test_AnAnnouncementStartsACountOfTheSideItIsWorseFor() public {
        // 3,500: the scenario still ends below 5,000 yen on its second day, so it is as wide as before,
        // 2,450 yen. The shorts' price rises to 5,950 and the longs' to 1,050.
        vm.expectEmit(address(limits));
        emit DeskLimits.CountStarted(STOCK, 13, 3500 * YEN, 3500 * YEN, false, true);
        _announceOne(STOCK, 3500 * YEN);
        DeskLimits.Count memory count = limits.countOf(STOCK);
        assertEq(count.base, 3500 * YEN);
        assertEq(count.number, 13);
        assertEq(count.sinceShort, 13, "the shorts' prices rose: they are counted again");
        assertEq(count.sinceLong, STOCK, "the longs keep their count");

        // The same base again is no new count.
        _announceOne(STOCK, 3500 * YEN);
        assertEq(limits.countOf(STOCK).number, 13);

        // A lower base: the longs.
        _announceOne(STOCK, 3300 * YEN);
        count = limits.countOf(STOCK);
        assertEq(count.number, 14);
        assertEq(count.sinceLong, 14);
        assertEq(count.sinceShort, 13);
        assertEq(limits.terms(STOCK).countHigh, uint256(count.base) + count.move);
    }

    /// @dev The exchange's limits step with the price, and long and short share one scenario move, the
    /// larger. From 3,600 the second day of the scenario ends at 5,000, where the limit is 1,000 and no
    /// longer 700: the move is 2,900. The base rose by 182 and the longs' scenario price fell from 968 to
    /// 700. A rule that counted only the side the base moved against would leave them counted for less.
    function test_ABaseThatRisesPastAStepOfTheLimitsHasBothSidesCountedAgain() public {
        (uint256 low,) = limits.scenarioFrom(STOCK, 3600 * YEN, true);
        (uint256 high,) = limits.scenarioFrom(STOCK, 3600 * YEN, false);
        assertEq(low, 700 * YEN);
        assertEq(high, 6500 * YEN);

        vm.expectEmit(address(limits));
        emit DeskLimits.CountStarted(STOCK, 13, 3600 * YEN, 3600 * YEN, true, true);
        _announceOne(STOCK, 3600 * YEN);
        Terms memory t = limits.terms(STOCK);
        assertEq(t.countLow, 700 * YEN);
        assertEq(t.countHigh, 6500 * YEN);
        assertEq(t.sinceLong, 13);
        assertEq(t.sinceShort, 13);

        // Back below the step, the shorts' prices are better than they were: they keep figures that are more
        // than a new count would give them. So is the longs' price in the single-symbol scenario, but in
        // the disaster scenario it fell with the base, from 400 to 300: the longs are counted again.
        uint256 disasterLow = t.disasterLow;
        _announceOne(STOCK, 3500 * YEN);
        t = limits.terms(STOCK);
        assertEq(t.countNumber, 14);
        assertEq(t.countLow, 1050 * YEN);
        assertEq(t.countHigh, 5950 * YEN);
        assertEq(disasterLow, 400 * YEN);
        assertEq(t.disasterLow, 300 * YEN);
        assertEq(t.sinceLong, 14);
        assertEq(t.sinceShort, 13);
    }

    /// @dev A loss in yen is counted in dollars at the pair's rate. A lower rate makes every stock's
    /// figures too small at once, on both sides: all of them are due.
    function test_AFallOfThePairsRateHasEveryStockCountedAgain() public {
        assertEq(limits.fxSince(), 0);
        assertEq(limits.terms(STOCK).fxCount, FX_BASE);

        // By day the rate never rises.
        vm.startPrank(ops.riskSigner);
        limits.markStep(FX, FX_BASE + 20_000);
        assertEq(limits.terms(STOCK).fxCount, FX_BASE);
        assertEq(limits.countClock(), 12);

        vm.expectEmit(address(limits));
        emit DeskLimits.ReferenceSet(FX, FX_BASE - 20_000);
        limits.markStep(FX, FX_BASE - 20_000);
        vm.stopPrank();
        assertEq(limits.fxSince(), 13);
        Terms memory t = limits.terms(STOCK);
        assertEq(t.fxCount, FX_BASE - 20_000);
        assertEq(t.countNumber, 13);
        assertEq(t.sinceLong, 13);
        assertEq(t.sinceShort, 13);
        assertEq(limits.terms(STOCK_2).sinceShort, 13);
        // The index's notional is taken at that rate too: a new number for it as well.
        assertEq(limits.terms(INDEX).countNumber, 13);
        assertEq(limits.terms(INDEX).fxCount, FX_BASE - 20_000);

        // Tomorrow's base, once announced and lower, is the rate from then on.
        _announceOne(FX, FX_BASE - 50_000);
        assertEq(limits.terms(STOCK).fxCount, FX_BASE - 50_000);
        assertEq(limits.fxSince(), 14);
        // A stock's own count goes on from the same clock.
        _announceOne(STOCK, 3500 * YEN);
        t = limits.terms(STOCK);
        assertEq(t.countNumber, 15);
        assertEq(t.sinceShort, 15);
        assertEq(t.sinceLong, 14);

        // The roll sets the rate to the new day's base. A higher rate makes every figure too large, which
        // nobody has to count again.
        vm.warp(START + DAY);
        _roll(1, FX, FX_BASE + 10_000);
        assertEq(limits.terms(STOCK).fxCount, FX_BASE + 10_000);
        assertEq(limits.fxSince(), 14);
    }

    function test_TheRiskSignerHasASideCountedFromThePriceOfTheMoment() public {
        vm.expectRevert(DeskLimits.OnlyRiskSigner.selector);
        limits.markStep(STOCK, 3500 * YEN);

        vm.startPrank(ops.riskSigner);
        vm.expectRevert(DeskLimits.CloseOutsideBand.selector);
        limits.markStep(STOCK, STOCK_HIGH + YEN);
        limits.markStep(STOCK, 3500 * YEN);
        vm.stopPrank();
        DeskLimits.Count memory count = limits.countOf(STOCK);
        assertEq(count.base, 3500 * YEN);
        assertEq(count.close, 3500 * YEN);
        assertEq(count.sinceShort, 13);
        // The band is the day's and does not move with a step.
        assertEq(_symbolDay(STOCK).base, STOCK_BASE);

        // Not on a day that nobody rolled.
        vm.warp(START + DAY);
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.BandNotCurrent.selector);
        limits.markStep(STOCK, 3500 * YEN);
    }

    /// @dev The index's use of its budget is a straight line in the size, so only the price its notional is
    /// taken at is kept. By day it only goes up.
    function test_TheIndexKeepsThePriceItsNotionalIsTakenAt() public {
        assertEq(limits.terms(INDEX).countBase, INDEX_BASE);
        assertEq(limits.terms(INDEX).closingBps, 10);
        vm.startPrank(ops.riskSigner);
        vm.expectEmit(address(limits));
        emit DeskLimits.ReferenceSet(INDEX, 66_000 * YEN);
        limits.markStep(INDEX, 66_000 * YEN);
        limits.markStep(INDEX, 64_000 * YEN);
        vm.stopPrank();
        assertEq(limits.terms(INDEX).countBase, 66_000 * YEN);
        // The lower price is the one a reduction for the budget trades near, all the same.
        assertEq(limits.terms(INDEX).countClose, 64_000 * YEN);
        // A quarter of one side of the band, which is 16% of the base.
        assertEq(limits.terms(INDEX).quarterLimit, (INDEX_BASE * 4) / 100);
        _announceOne(INDEX, 65_500 * YEN);
        assertEq(limits.terms(INDEX).countBase, 66_000 * YEN);

        // The roll sets it to the new day's base, wherever that is.
        vm.warp(START + DAY);
        _roll(1, INDEX, 64_000 * YEN);
        assertEq(limits.terms(INDEX).countBase, 64_000 * YEN);
    }

    /// @dev The positions were counted, and reduced, against the base announced after the close. A day
    /// that began from another base would begin on a scenario that nobody counted.
    function test_RevertWhen_AStockIsRolledFromAnotherBaseThanTheOneAnnouncedAfterTheClose() public {
        // Before the close the announcement is provisional: the roll is free.
        _announceOne(STOCK, 3300 * YEN);
        assertFalse(_symbolDay(STOCK).nextIsFinal);
        // After the close, at three fifths of the day, it is the close.
        vm.warp(START + DAY_SESSION + 1);
        _announceOne(STOCK, 3350 * YEN);
        assertTrue(_symbolDay(STOCK).nextIsFinal);
        assertEq(_symbolDay(STOCK).nextBase, 3350 * YEN);

        vm.warp(START + DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        rolls[0] = DeskLimits.DayRoll(STOCK, 3351 * YEN, 0);
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.RollNotAsAnnounced.selector);
        limits.rollDay(1, rolls);

        uint256 number = limits.countOf(STOCK).number;
        _roll(1, STOCK, 3350 * YEN);
        assertEq(_symbolDay(STOCK).base, 3350 * YEN);
        assertEq(limits.countOf(STOCK).number, number, "the day starts on the scenario that was counted");

        // Another base is the admin's.
        vm.prank(address(timelock));
        limits.resetBand(STOCK, 3351 * YEN);
        assertEq(limits.countOf(STOCK).base, 3351 * YEN);
    }

    function test_AStocksLimitThatIsFourTimesAsWideIsToldInItsTerms() public {
        vm.warp(START + DAY);
        _roll(1, STOCK, STOCK_LOW);
        assertFalse(limits.terms(STOCK).wideDown);
        vm.warp(START + 2 * DAY);
        _roll(2, STOCK, _symbolDay(STOCK).low);
        assertTrue(limits.terms(STOCK).wideDown);
        assertFalse(limits.terms(STOCK).wideUp);
    }

    function test_TheLeastMarginAndThePositionsOfASide() public {
        (,,, uint32 sidePositions, uint96 minMargin) = limits.countRules();
        assertEq(limits.terms(STOCK).sidePositions, sidePositions);
        assertEq(limits.terms(STOCK).minMargin, minMargin);

        // The timelock sets both. The risk signer only tightens: a higher least margin, fewer positions.
        vm.startPrank(address(timelock));
        limits.setLimit(DeskLimits.Limit.MinMargin, 0, 1000 * USD);
        limits.setLimit(DeskLimits.Limit.SidePositions, 0, 600);
        vm.stopPrank();
        vm.startPrank(ops.riskSigner);
        vm.expectRevert(DeskLimits.NotTighter.selector);
        limits.tightenLimit(DeskLimits.Limit.MinMargin, 0, 999 * USD);
        limits.tightenLimit(DeskLimits.Limit.MinMargin, 0, 1500 * USD);
        vm.expectRevert(DeskLimits.NotTighter.selector);
        limits.tightenLimit(DeskLimits.Limit.SidePositions, 0, 601);
        limits.tightenLimit(DeskLimits.Limit.SidePositions, 0, 500);
        vm.stopPrank();
        assertEq(limits.terms(STOCK).minMargin, 1500 * USD);
        assertEq(limits.terms(STOCK).sidePositions, 500);
    }

    // ------------------------------------------------------------------ reported capital

    /// @dev A statement is one key's word, and a lower capital puts sides over their budgets: it lowers the
    /// figure by a step of 5% of what it finds at the most. A real loss does not wait for statements: the risk
    /// kernel lowers the figure itself.
    function test_ReportedCapitalFallsAStepAtATimeAndComesBackNoFurtherThanTheVaultHolds() public {
        assertEq(limits.CAPITAL_STEP_BPS(), 500);
        vm.startPrank(address(recon));
        // A statement that reports 1,700,000 takes the figure down a step, to 1,900,000.
        vm.expectEmit(address(limits));
        emit DeskLimits.CapitalReported(1_700_000 * USD, 2_000_000 * USD, 1_900_000 * USD);
        assertEq(limits.reportCapital(1_700_000 * USD, 2_000_000 * USD), 1_900_000 * USD);
        assertEq(limits.budgetOf(STOCK), 57_000 * USD);
        // The next one a step further: 5% of 1,900,000. A report inside the step applies whole.
        assertEq(limits.reportCapital(1_700_000 * USD, 2_000_000 * USD), 1_805_000 * USD);
        assertEq(limits.reportCapital(1_750_000 * USD, 2_000_000 * USD), 1_750_000 * USD);
        assertEq(limits.budgetOf(STOCK), 52_500 * USD);

        // A higher report brings it back up as far as the vault holds desk capital, and no further.
        vm.expectEmit(address(limits));
        emit DeskLimits.CapitalReported(5_000_000 * USD, 1_750_000 * USD, 1_900_000 * USD);
        assertEq(limits.reportCapital(5_000_000 * USD, 1_900_000 * USD), 1_900_000 * USD);
        assertEq(limits.budgetOf(STOCK), 57_000 * USD);
        // A vault that holds less than the capital stands at does not lower it: only a report does.
        assertEq(limits.reportCapital(5_000_000 * USD, 1_000_000 * USD), 1_900_000 * USD);
        // And never above the figure the admin last set, whatever the vault holds.
        assertEq(limits.reportCapital(type(uint256).max, type(uint256).max), 2_000_000 * USD);
        assertEq(limits.capital(), 2_000_000 * USD);

        // A report of nothing takes the figure down one step and no more: one key does not empty the budgets.
        assertEq(limits.reportCapital(0, 2_000_000 * USD), 1_900_000 * USD);
        assertEq(limits.budgetOf(STOCK), 57_000 * USD);
        vm.stopPrank();
    }

    function test_TheAdminsFigureIsAsFarAsAStatementBringsCapitalBack() public {
        assertEq(limits.capitalCeiling(), 2_000_000 * USD);
        // The risk signer lowers the capital. The admin's figure stays where it was.
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.Capital, 0, 1_700_000 * USD);
        assertEq(limits.capitalCeiling(), 2_000_000 * USD);
        // It cannot raise it again, and nobody but the timelock sets it.
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.NotTighter.selector);
        limits.tightenLimit(DeskLimits.Limit.Capital, 0, 2_000_000 * USD);
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.setLimit(DeskLimits.Limit.Capital, 0, 2_000_000 * USD);

        // The timelock lowers its own figure: a statement then brings the capital back no further than that.
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.Capital, 0, 1_800_000 * USD);
        assertEq(limits.capital(), 1_800_000 * USD);
        assertEq(limits.capitalCeiling(), 1_800_000 * USD);
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.Capital, 0, 1_000_000 * USD);
        vm.prank(address(recon));
        assertEq(limits.reportCapital(9_000_000 * USD, 9_000_000 * USD), 1_800_000 * USD);
        assertEq(limits.budgetOf(STOCK), 54_000 * USD);
    }

    /// One false statement, and a real day of them: 48 simulated days. The attestor's key alone raises
    /// no budget.
    function test_AStatementWithAFalseCapitalRaisesNoBudget() public {
        uint256 capital = limits.capital();
        uint256 budget = limits.budgetOf(STOCK);
        for (uint256 day = 0; day < 48; ++day) {
            vm.warp(START + (day + 1) * DAY);
            ReconAttestor.SymbolReport[] memory reports = _reports();
            vm.prank(ops.attestor);
            recon.attest(day, type(uint128).max, reports, keccak256(abi.encode("report", day)));
            assertEq(limits.capital(), capital);
        }
        assertEq(limits.budgetOf(STOCK), budget);
    }

    function test_RevertWhen_SomeoneElseReportsCapital() public {
        vm.expectRevert(DeskLimits.OnlyAttestorContract.selector);
        vm.prank(ops.attestor);
        limits.reportCapital(1, 1);
    }

    // ------------------------------------------------------------------ what only the admin does

    function test_TheAdminReplacesTheKeys() public {
        DeskLimits.Roles memory roles =
            DeskLimits.Roles(makeAddr("risk 2"), makeAddr("desk 2"), makeAddr("attestor 2"), makeAddr("guardian 2"));
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.setRoles(roles);

        vm.expectEmit(address(limits));
        emit DeskLimits.RolesSet(roles.riskSigner, roles.deskSigner, roles.attestor, roles.guardian);
        vm.prank(address(timelock));
        limits.setRoles(roles);
        assertEq(limits.riskSigner(), roles.riskSigner);
        assertEq(limits.deskSigner(), roles.deskSigner);
        assertEq(limits.attestor(), roles.attestor);
        assertEq(limits.guardian(), roles.guardian);

        roles.deskSigner = roles.riskSigner;
        vm.prank(address(timelock));
        vm.expectRevert(DeskLimits.BadRoles.selector);
        limits.setRoles(roles);
    }

    function test_TheAdminSetsTheLiquidationFee() public {
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.setLiquidationFee(10);

        vm.startPrank(address(timelock));
        vm.expectEmit(address(limits));
        emit DeskLimits.LiquidationFeeSet(50, 10);
        limits.setLiquidationFee(10);
        vm.expectRevert(DeskLimits.BadSettings.selector);
        limits.setLiquidationFee(BPS + 1);
        vm.stopPrank();
        assertEq(limits.liquidationFeeBps(), 10);
    }

    function test_TheAdminListsASymbolAndChangesItsParameters() public {
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.listSymbol(_stockConfig(), 1000 * YEN);

        vm.startPrank(address(timelock));
        uint256 id = limits.listSymbol(_stockConfig(), 1000 * YEN);
        assertEq(id, SYMBOLS + 1);
        assertEq(limits.symbolCount(), SYMBOLS + 1);
        (uint256 low, uint256 high) = limits.bandOf(id);
        assertEq(low, 700 * YEN);
        assertEq(high, 1300 * YEN);

        DeskLimits.SymbolConfig memory config = _stockConfig();
        config.budgetBps = 100;
        config.tickTable = LimitTable.TickTable.Standard;
        vm.expectEmit(address(limits));
        emit DeskLimits.SymbolConfigSet(id, config);
        limits.setSymbolConfig(id, config);
        assertEq(limits.symbolOf(id).config.budgetBps, 100);

        // A stock stays a stock.
        vm.expectRevert(DeskLimits.BadConfig.selector);
        limits.setSymbolConfig(id, _percentConfig());
        config.mmBps = uint32(BPS);
        vm.expectRevert(DeskLimits.BadConfig.selector);
        limits.setSymbolConfig(id, config);
        vm.stopPrank();

        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.setSymbolConfig(id, _stockConfig());
    }

    function test_TheAdminCanResetABand() public {
        _lockUpTwoDays();
        vm.prank(ops.riskSigner);
        vm.expectRevert(DeskLimits.OnlyAdmin.selector);
        limits.resetBand(STOCK, STOCK_BASE);

        vm.prank(address(timelock));
        limits.resetBand(STOCK, STOCK_BASE);
        DeskLimits.SymbolDay memory day = _symbolDay(STOCK);
        assertEq(day.day, 2);
        assertEq(day.low, STOCK_LOW);
        assertEq(day.high, STOCK_HIGH);
        assertEq(day.upStreak, 0);
    }

    function test_RevertWhen_AskingTheTermsOfAnUnknownSymbol() public {
        vm.expectRevert(abi.encodeWithSelector(DeskLimits.UnknownSymbol.selector, 13));
        limits.terms(13);
        vm.expectRevert(abi.encodeWithSelector(DeskLimits.UnknownSymbol.selector, 0));
        limits.terms(0);
    }
}
