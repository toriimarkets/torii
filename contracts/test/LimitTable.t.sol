// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {LimitTable} from "../src/LimitTable.sol";
import {Test} from "forge-std/Test.sol";

/// @dev Calls the library from a contract of its own, so that a revert can be caught.
contract LimitTableHarness {
    function limit(uint256 price) external pure returns (uint256) {
        return LimitTable.limit(price);
    }

    function tick(uint256 price, LimitTable.TickTable table) external pure returns (uint256) {
        return LimitTable.tick(price, table);
    }

    function ceilToTick(uint256 price, LimitTable.TickTable table) external pure returns (uint256) {
        return LimitTable.ceilToTick(price, table);
    }

    function floorToTick(uint256 price, LimitTable.TickTable table) external pure returns (uint256) {
        return LimitTable.floorToTick(price, table);
    }

    function band(uint256 base, LimitTable.TickTable table) external pure returns (uint256 low, uint256 high) {
        return LimitTable.band(base, table);
    }

    function bandExpanded(uint256 base, LimitTable.TickTable table, bool upSide)
        external
        pure
        returns (uint256 low, uint256 high)
    {
        return LimitTable.bandExpanded(base, table, upSide);
    }

    function imBps(uint256 base) external pure returns (uint256) {
        return LimitTable.imBps(base);
    }

    function singleSymbolMove(uint256 base, LimitTable.TickTable table)
        external
        pure
        returns (uint256 up, uint256 down)
    {
        return LimitTable.singleSymbolMove(base, table);
    }

    function singleSymbolMoveBps(uint256 base, LimitTable.TickTable table)
        external
        pure
        returns (uint256 upBps, uint256 downBps)
    {
        return LimitTable.singleSymbolMoveBps(base, table);
    }

    function disasterMove(uint256 base, LimitTable.TickTable table) external pure returns (uint256 up, uint256 down) {
        return LimitTable.disasterMove(base, table);
    }
}

/// @dev The two tables are the Tokyo Stock Exchange's, as it publishes them:
///
/// - daily price limits: https://www.jpx.co.jp/equities/trading/domestic/06.html (updated 2026-11-16);
/// - tick sizes: https://www.jpx.co.jp/english/equities/trading/domestic/07.html (updated 2026-08-06), the
///   tables for constituents of the large-cap index and for other issues.
///
/// Both pages were read on 2026-11-17, and `test_TheTablesAreTheExchangesRowByRow` writes every row out
/// again from them, apart from the vectors. From 2027-03-01 the exchange assigns tick sizes another way.
contract LimitTableTest is Test {
    /// @dev Written by `packages/params`. The TypeScript tests check the same file against that package.
    string internal constant VECTORS = "../packages/params/vectors/band-cases.generated.json";

    uint256 internal constant YEN = 1e4;
    uint256 internal constant BPS = 10_000;
    /// @dev The properties are fuzzed up to here: well above the last row of every table, which starts at
    /// 50 million yen.
    uint256 internal constant TABLE_BELOW = 200_000_000 * YEN;
    /// @dev Where the last row of the limit table begins.
    uint256 internal constant LAST_ROW_FROM = 50_000_000 * YEN;

    LimitTableHarness internal table;
    string internal json;

    function setUp() public {
        table = new LimitTableHarness();
        json = vm.readFile(VECTORS);
    }

    function _table(uint256 id) internal pure returns (LimitTable.TickTable) {
        return LimitTable.TickTable(id);
    }

    function _uints(string memory key) internal view returns (uint256[] memory) {
        return vm.parseJsonUintArray(json, key);
    }

    function _narrowOrStandard(bool narrow) internal pure returns (LimitTable.TickTable) {
        return narrow ? LimitTable.TickTable.Narrow : LimitTable.TickTable.Standard;
    }

    // ---------------------------------------------------------------- shared vectors

    function test_Vectors_NameTheTablesInEnumOrder() public view {
        string[] memory names = vm.parseJsonStringArray(json, ".tickTables");
        assertEq(names.length, 2);
        assertEq(names[uint256(LimitTable.TickTable.Narrow)], "narrow");
        assertEq(names[uint256(LimitTable.TickTable.Standard)], "standard");
    }

    function test_Vectors_LimitAndInitialMargin() public view {
        uint256[] memory base = _uints(".band.basePx");
        uint256[] memory limitPx = _uints(".band.limitPx");
        uint256[] memory imBps = _uints(".band.imBps");

        assertGt(base.length, 400, "the vector file lost its cases");
        for (uint256 i = 0; i < base.length; ++i) {
            assertEq(table.limit(base[i]), limitPx[i], "limit");
            assertEq(table.imBps(base[i]), imBps[i], "imBps");
        }
    }

    function test_Vectors_Band() public view {
        uint256[] memory base = _uints(".band.basePx");
        uint256[] memory tableId = _uints(".band.table");
        uint256[] memory lowPx = _uints(".band.lowPx");
        uint256[] memory highPx = _uints(".band.highPx");

        assertGt(base.length, 400, "the vector file lost its cases");
        for (uint256 i = 0; i < base.length; ++i) {
            (uint256 low, uint256 high) = table.band(base[i], _table(tableId[i]));
            assertEq(low, lowPx[i], "band low");
            assertEq(high, highPx[i], "band high");
        }
    }

    function test_Vectors_BandExpandedUpward() public view {
        uint256[] memory base = _uints(".band.basePx");
        uint256[] memory tableId = _uints(".band.table");
        uint256[] memory lowPx = _uints(".band.lowPx");
        uint256[] memory highExpandedPx = _uints(".band.highExpandedPx");

        for (uint256 i = 0; i < base.length; ++i) {
            (uint256 low, uint256 high) = table.bandExpanded(base[i], _table(tableId[i]), true);
            assertEq(low, lowPx[i], "the low end stays");
            assertEq(high, highExpandedPx[i], "expanded high");
        }
    }

    function test_Vectors_BandExpandedDownward() public view {
        uint256[] memory base = _uints(".band.basePx");
        uint256[] memory tableId = _uints(".band.table");
        uint256[] memory lowExpandedPx = _uints(".band.lowExpandedPx");
        uint256[] memory highPx = _uints(".band.highPx");

        for (uint256 i = 0; i < base.length; ++i) {
            (uint256 low, uint256 high) = table.bandExpanded(base[i], _table(tableId[i]), false);
            assertEq(low, lowExpandedPx[i], "expanded low");
            assertEq(high, highPx[i], "the high end stays");
        }
    }

    function test_Vectors_SingleSymbolMove() public view {
        uint256[] memory base = _uints(".scenario.basePx");
        uint256[] memory tableId = _uints(".scenario.table");
        uint256[] memory upBps = _uints(".scenario.singleUpBps");
        uint256[] memory downBps = _uints(".scenario.singleDownBps");

        assertGt(base.length, 400, "the vector file lost its cases");
        for (uint256 i = 0; i < base.length; ++i) {
            (uint256 up, uint256 down) = table.singleSymbolMoveBps(base[i], _table(tableId[i]));
            assertEq(up, upBps[i], "single-symbol move up");
            assertEq(down, downBps[i], "single-symbol move down");
        }
    }

    /// @dev The disaster scenario: two days locked at the limit, then the whole four-times limit.
    function test_Vectors_DisasterMoveInPriceUnits() public view {
        uint256[] memory base = _uints(".scenario.basePx");
        uint256[] memory tableId = _uints(".scenario.table");
        uint256[] memory upPx = _uints(".scenario.disasterUpPx");
        uint256[] memory downPx = _uints(".scenario.disasterDownPx");
        uint256[] memory singleUpPx = _uints(".scenario.singleUpPx");

        assertGt(base.length, 400, "the vector file lost its cases");
        for (uint256 i = 0; i < base.length; ++i) {
            (uint256 up, uint256 down) = table.disasterMove(base[i], _table(tableId[i]));
            assertEq(up, upPx[i], "disaster move up");
            assertEq(down, downPx[i], "disaster move down");
            // Four limits on the third day are more than one and a half.
            assertGe(up, singleUpPx[i], "the disaster is smaller than the single-symbol scenario");
        }
    }

    function test_Vectors_SingleSymbolMoveInPriceUnits() public view {
        uint256[] memory base = _uints(".scenario.basePx");
        uint256[] memory tableId = _uints(".scenario.table");
        uint256[] memory upPx = _uints(".scenario.singleUpPx");
        uint256[] memory downPx = _uints(".scenario.singleDownPx");

        assertGt(base.length, 400, "the vector file lost its cases");
        for (uint256 i = 0; i < base.length; ++i) {
            (uint256 up, uint256 down) = table.singleSymbolMove(base[i], _table(tableId[i]));
            assertEq(up, upPx[i], "single-symbol move up");
            assertEq(down, downPx[i], "single-symbol move down");
            // The contracts take the larger of the two for both sides. It is the upward one.
            assertGe(up, down, "the upward move is not the larger");
        }
    }

    /// @dev Budgets are in collateral at the fill's FX rate. If the yen strengthens to the FX floor, a
    /// long's scenario loss costs its down move divided by (1 - FX band). The long side is charged the
    /// larger up move instead, and that covers it as long as this line holds. Listing a stock, or a
    /// wider FX band, that breaks it needs a decision.
    function test_Vectors_TheUpMoveCoversTheDownMoveAtTheFxFloor() public view {
        string memory deploy = vm.readFile("../packages/params/vectors/deploy.generated.json");
        uint256 fxBandBps = vm.parseJsonUintArray(deploy, ".symbols.bandBps")[0];
        assertEq(fxBandBps, 800);
        uint256[] memory stockBase = vm.parseJsonUintArray(deploy, ".symbols.basePx");
        uint256[] memory kind = vm.parseJsonUintArray(deploy, ".symbols.kind");

        // Every listed stock at its base.
        uint256 stocks = 0;
        for (uint256 i = 0; i < kind.length; ++i) {
            if (kind[i] != 1) continue;
            (uint256 up, uint256 down) = table.singleSymbolMove(stockBase[i], LimitTable.TickTable.Narrow);
            assertLe(down * BPS, up * (BPS - fxBandBps), "a listed stock breaks the line");
            ++stocks;
        }
        assertEq(stocks, 10);

        // And every base in the vector file, so that a day roll does not break it either.
        uint256[] memory base = _uints(".scenario.basePx");
        uint256[] memory upPx = _uints(".scenario.singleUpPx");
        uint256[] memory downPx = _uints(".scenario.singleDownPx");
        for (uint256 i = 0; i < base.length; ++i) {
            // Below the table's last row the limit grows with the price, and so the upward path is the longer.
            if (base[i] >= LAST_ROW_FROM) continue;
            assertLe(downPx[i] * BPS, upPx[i] * (BPS - fxBandBps), "a base breaks the line");
        }
    }

    /// @dev From 50 million yen the limit is the same at every price, so from a little above that the two
    /// moves are equal and the line of the test above does not hold: at the FX floor a long would cost up
    /// to 8.7% more than the long side is charged. No listed stock is within a factor of five thousand of
    /// such a price. One that came near would need a decision first, as the test above says of any listing.
    function test_InTheLastRowTheTwoMovesAreEqual() public view {
        (uint256 up, uint256 down) = table.singleSymbolMove(100_000_000 * YEN, LimitTable.TickTable.Narrow);
        // Two limit days of 10 million each, and one and a half limits more.
        assertEq(up, 35_000_000 * YEN);
        assertEq(down, 35_000_000 * YEN);
    }

    /// A stock that closes at its upper limit day after day walks up the whole table. At every base on the
    /// way its band and its two-day path are there: the table has no row from which a roll would fail.
    function test_EveryBaseOnTheWayUpTheTableHasABandAndAScenario() public view {
        for (uint256 t = 0; t < 2; ++t) {
            LimitTable.TickTable ticks = _table(t);
            uint256 base = 3418 * YEN;
            uint256 limitDays;
            while (base < 80_000_000 * YEN) {
                (, uint256 high) = table.band(base, ticks);
                (uint256 up, uint256 down) = table.singleSymbolMove(base, ticks);
                assertGt(up, high - base);
                assertGt(down, 0);
                base = high;
                ++limitDays;
            }
            assertGt(limitDays, 40, "the walk ended early");
        }
    }

    function test_Vectors_TickSizes() public view {
        uint256[] memory price = _uints(".tick.pricePx");
        uint256[] memory tableId = _uints(".tick.table");
        uint256[] memory tickPx = _uints(".tick.tickPx");

        assertGt(price.length, 20, "the vector file lost its cases");
        for (uint256 i = 0; i < price.length; ++i) {
            assertEq(table.tick(price[i], _table(tableId[i])), tickPx[i], "tick");
        }
    }

    function test_Vectors_LimitRevertsOutsideTheTable() public {
        uint256[] memory base = _uints(".outOfTable.basePx");

        assertGt(base.length, 0);
        for (uint256 i = 0; i < base.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(LimitTable.PriceOutOfTable.selector, base[i]));
            table.limit(base[i]);
            vm.expectRevert(abi.encodeWithSelector(LimitTable.PriceOutOfTable.selector, base[i]));
            table.band(base[i], LimitTable.TickTable.Narrow);
            vm.expectRevert(abi.encodeWithSelector(LimitTable.PriceOutOfTable.selector, base[i]));
            table.imBps(base[i]);
        }
    }

    // ---------------------------------------------------------------- published examples

    function test_UpperLimit_RoundsUpToTheNextTick() public view {
        // Two expanded limits on the standard table, where the tick is 10 yen.
        (, uint256 high) = table.bandExpanded(4685 * YEN, LimitTable.TickTable.Standard, true);
        assertEq(high, 7490 * YEN);
        (, high) = table.bandExpanded(3775 * YEN, LimitTable.TickTable.Standard, true);
        assertEq(high, 6580 * YEN);
        // Two normal limits on the narrow table: a 5 yen tick above 10,000 and a 1 yen tick above 3,000.
        (, high) = table.band(9251 * YEN, LimitTable.TickTable.Narrow);
        assertEq(high, 10_755 * YEN);
        (, high) = table.band(2648 * YEN + YEN / 2, LimitTable.TickTable.Narrow);
        assertEq(high, 3149 * YEN);
    }

    function test_LowerLimit_IsNeverBelowOneYen() public view {
        (uint256 low, uint256 high) = table.band(20 * YEN, LimitTable.TickTable.Narrow);
        assertEq(low, YEN);
        assertEq(high, 50 * YEN);
        (low,) = table.bandExpanded(100 * YEN, LimitTable.TickTable.Narrow, false);
        assertEq(low, YEN);
    }

    function test_Tick_RevertsAtZeroAndHasNoUpperEnd() public {
        vm.expectRevert(abi.encodeWithSelector(LimitTable.PriceOutOfTable.selector, 0));
        table.tick(0, LimitTable.TickTable.Narrow);
        vm.expectRevert(abi.encodeWithSelector(LimitTable.PriceOutOfTable.selector, 0));
        table.tick(0, LimitTable.TickTable.Standard);
        assertEq(table.tick(300_000 * YEN, LimitTable.TickTable.Narrow), 50 * YEN);
        assertEq(table.tick(300_000 * YEN, LimitTable.TickTable.Standard), 100 * YEN);
        // Above the 300,000 yen at which the tables once stopped, to the last row of each.
        assertEq(table.tick(300_000 * YEN + 1, LimitTable.TickTable.Narrow), 100 * YEN);
        assertEq(table.tick(300_000 * YEN + 1, LimitTable.TickTable.Standard), 500 * YEN);
        assertEq(table.tick(30_000_000 * YEN + 1, LimitTable.TickTable.Narrow), 10_000 * YEN);
        assertEq(table.tick(50_000_000 * YEN + 1, LimitTable.TickTable.Standard), 100_000 * YEN);
        assertEq(table.tick(type(uint64).max, LimitTable.TickTable.Narrow), 10_000 * YEN);
    }

    /// @dev Every row of the three tables, written out from the exchange's two pages: see the top of this
    /// contract. A row of the limit table ends below its upper price. A row of a tick table includes it.
    function test_TheTablesAreTheExchangesRowByRow() public view {
        uint256[2][33] memory limits = [
            [uint256(100), 30],
            [uint256(200), 50],
            [uint256(500), 80],
            [uint256(700), 100],
            [uint256(1000), 150],
            [uint256(1500), 300],
            [uint256(2000), 400],
            [uint256(3000), 500],
            [uint256(5000), 700],
            [uint256(7000), 1000],
            [uint256(10_000), 1500],
            [uint256(15_000), 3000],
            [uint256(20_000), 4000],
            [uint256(30_000), 5000],
            [uint256(50_000), 7000],
            [uint256(70_000), 10_000],
            [uint256(100_000), 15_000],
            [uint256(150_000), 30_000],
            [uint256(200_000), 40_000],
            [uint256(300_000), 50_000],
            [uint256(500_000), 70_000],
            [uint256(700_000), 100_000],
            [uint256(1_000_000), 150_000],
            [uint256(1_500_000), 300_000],
            [uint256(2_000_000), 400_000],
            [uint256(3_000_000), 500_000],
            [uint256(5_000_000), 700_000],
            [uint256(7_000_000), 1_000_000],
            [uint256(10_000_000), 1_500_000],
            [uint256(15_000_000), 3_000_000],
            [uint256(20_000_000), 4_000_000],
            [uint256(30_000_000), 5_000_000],
            [uint256(50_000_000), 7_000_000]
        ];
        uint256 from = 1;
        for (uint256 i = 0; i < limits.length; ++i) {
            assertEq(table.limit(from * YEN), limits[i][1] * YEN, "the first price of a row");
            assertEq(table.limit(limits[i][0] * YEN - 1), limits[i][1] * YEN, "the last price of a row");
            from = limits[i][0];
        }
        // "50,000,000 yen or more: 10,000,000 yen".
        assertEq(table.limit(50_000_000 * YEN), 10_000_000 * YEN);

        // Ticks in tenths of a yen. Constituents of the large-cap index, then other issues.
        uint256[2][10] memory narrow = [
            [uint256(1000), 1],
            [uint256(3000), 5],
            [uint256(10_000), 10],
            [uint256(30_000), 50],
            [uint256(100_000), 100],
            [uint256(300_000), 500],
            [uint256(1_000_000), 1000],
            [uint256(3_000_000), 5000],
            [uint256(10_000_000), 10_000],
            [uint256(30_000_000), 50_000]
        ];
        uint256[2][10] memory standard = [
            [uint256(3000), 10],
            [uint256(5000), 50],
            [uint256(30_000), 100],
            [uint256(50_000), 500],
            [uint256(300_000), 1000],
            [uint256(500_000), 5000],
            [uint256(3_000_000), 10_000],
            [uint256(5_000_000), 50_000],
            [uint256(30_000_000), 100_000],
            [uint256(50_000_000), 500_000]
        ];
        _ticksAre(narrow, LimitTable.TickTable.Narrow, 100_000);
        _ticksAre(standard, LimitTable.TickTable.Standard, 1_000_000);
    }

    /// @param overLast The tick above the last price of the table's last bounded row, in tenths of a yen.
    function _ticksAre(uint256[2][10] memory rows, LimitTable.TickTable ticks, uint256 overLast) internal view {
        uint256 tenth = YEN / 10;
        for (uint256 i = 0; i < rows.length; ++i) {
            assertEq(table.tick(rows[i][0] * YEN, ticks), rows[i][1] * tenth, "the last price of a row");
            if (i > 0) assertEq(table.tick(rows[i - 1][0] * YEN + 1, ticks), rows[i][1] * tenth, "the first");
        }
        assertEq(table.tick(1, ticks), rows[0][1] * tenth);
        assertEq(table.tick(rows[rows.length - 1][0] * YEN + 1, ticks), overLast * tenth, "over the last row");
    }

    function test_Limit_HasNoUpperEnd() public view {
        assertEq(table.limit(150_000 * YEN - 1), 30_000 * YEN);
        assertEq(table.limit(150_000 * YEN), 40_000 * YEN);
        assertEq(table.limit(50_000_000 * YEN - 1), 7_000_000 * YEN);
        assertEq(table.limit(50_000_000 * YEN), 10_000_000 * YEN);
        assertEq(table.limit(type(uint64).max), 10_000_000 * YEN);
    }

    // ---------------------------------------------------------------- properties

    function testFuzz_Limit_NeverFallsAsTheBaseRises(uint256 a, uint256 b) public view {
        a = bound(a, YEN, TABLE_BELOW - 1);
        b = bound(b, a, TABLE_BELOW - 1);
        assertLe(table.limit(a), table.limit(b));
    }

    function testFuzz_Band_SitsOnTheGridAndIsNeverNarrowerThanTheLimit(uint256 base, bool narrow) public view {
        base = bound(base, YEN, TABLE_BELOW - 1);
        LimitTable.TickTable t = _narrowOrStandard(narrow);
        uint256 limitPx = table.limit(base);
        (uint256 low, uint256 high) = table.band(base, t);

        // The upper limit is the first grid price at or above base plus limit.
        assertEq(high % table.tick(high, t), 0, "high is on the grid");
        assertGe(high, base + limitPx);
        assertLt(high - (base + limitPx), table.tick(high, t));

        // The lower limit is the first grid price at or below base minus limit, and at least 1 yen.
        assertEq(low % table.tick(low, t), 0, "low is on the grid");
        assertGe(low, YEN);
        if (base >= limitPx + YEN) {
            assertLe(low, base - limitPx);
            assertLt((base - limitPx) - low, table.tick(base - limitPx, t));
        } else {
            assertEq(low, YEN);
        }
    }

    function testFuzz_BandExpanded_MovesOneSideOnly(uint256 base, bool narrow, bool upSide) public view {
        base = bound(base, YEN, TABLE_BELOW - 1);
        LimitTable.TickTable t = _narrowOrStandard(narrow);
        (uint256 low, uint256 high) = table.band(base, t);
        (uint256 lowExpanded, uint256 highExpanded) = table.bandExpanded(base, t, upSide);

        if (upSide) {
            assertEq(lowExpanded, low);
            assertGe(highExpanded, base + 4 * table.limit(base));
        } else {
            assertEq(highExpanded, high);
            assertLe(lowExpanded, low);
        }
    }

    function testFuzz_ImBps_IsTheLimitOverTheBaseRoundedUp(uint256 base) public view {
        base = bound(base, YEN, TABLE_BELOW - 1);
        uint256 im = table.imBps(base);
        assertGe(im * base, table.limit(base) * BPS);
        assertLt((im - 1) * base, table.limit(base) * BPS);
    }

    function testFuzz_SingleSymbolMove_GoesBeyondFullLeverageMargin(uint256 base, bool narrow) public view {
        // From 100 yen, where the 1 yen floor no longer shapes the down move, to far above the table's last row.
        base = bound(base, 100 * YEN, TABLE_BELOW - 1);
        LimitTable.TickTable t = _narrowOrStandard(narrow);
        (uint256 low, uint256 high) = table.band(base, t);
        (uint256 upBps, uint256 downBps) = table.singleSymbolMoveBps(base, t);

        // A short at full leverage posts the distance to the upper limit, a long the distance to the lower.
        assertGt(upBps * base, (high - base) * BPS);
        assertGt(downBps * base, (base - low) * BPS);
    }
}
