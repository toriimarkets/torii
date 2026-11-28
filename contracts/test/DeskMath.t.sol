// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {DeskMath} from "../src/DeskMath.sol";
import {Test} from "forge-std/Test.sol";

/// @dev Calls the library from a contract of its own, so that a revert can be caught.
contract DeskMathHarness {
    function notional(uint256 size, uint256 price, uint256 fxRate) external pure returns (uint256) {
        return DeskMath.notional(size, price, fxRate);
    }

    function share(uint256 amount, uint256 bps) external pure returns (uint256) {
        return DeskMath.share(amount, bps);
    }

    function averageEntry(bool isLong, uint256 size, uint256 entry, uint256 addSize, uint256 price)
        external
        pure
        returns (uint256)
    {
        return DeskMath.averageEntry(isLong, size, entry, addSize, price);
    }

    function adverseLoss(bool isLong, uint256 size, uint256 entry, uint256 low, uint256 high, uint256 fxRate)
        external
        pure
        returns (uint256)
    {
        return DeskMath.adverseLoss(isLong, size, entry, low, high, fxRate);
    }

    function pnl(bool isLong, uint256 size, uint256 entry, uint256 exit, uint256 fxRate)
        external
        pure
        returns (int256)
    {
        return DeskMath.pnl(isLong, size, entry, exit, fxRate);
    }

    function usage(uint256 scenarioLoss, uint256 margin) external pure returns (uint256) {
        return DeskMath.usage(scenarioLoss, margin);
    }

    function usageByRate(uint256 notional_, uint256 scenarioBps, uint256 maintenanceBps)
        external
        pure
        returns (uint256)
    {
        return DeskMath.usageByRate(notional_, scenarioBps, maintenanceBps);
    }

    function stockCount(
        bool isLong,
        uint256 size,
        uint256 entry,
        uint256 margin,
        uint256 scenarioPrice,
        uint256 closingPrice,
        uint256 fxRate,
        uint256 closingBps
    ) external pure returns (uint256) {
        return DeskMath.stockCount(isLong, size, entry, margin, scenarioPrice, closingPrice, fxRate, closingBps);
    }

    function pairLongScenarioBps(uint256 scenarioBps) external pure returns (uint256) {
        return DeskMath.pairLongScenarioBps(scenarioBps);
    }

    function percentBand(uint256 base, uint256 bandBps) external pure returns (uint256 low, uint256 high) {
        return DeskMath.percentBand(base, bandBps);
    }

    function bankruptcyPrice(bool isLong, uint256 size, uint256 entry, uint256 margin, uint256 fxRate)
        external
        pure
        returns (uint256)
    {
        return DeskMath.bankruptcyPrice(isLong, size, entry, margin, fxRate);
    }
}

contract DeskMathTest is Test {
    /// @dev Written by `packages/params`. The TypeScript tests check the same file against that package.
    string internal constant VECTORS = "../packages/params/vectors/settlement-cases.generated.json";
    uint256 internal constant USD = 1e6;
    uint256 internal constant YEN = 1e4;
    uint256 internal constant BPS = 10_000;

    DeskMathHarness internal math;
    string internal json;

    function setUp() public {
        math = new DeskMathHarness();
        json = vm.readFile(VECTORS);
    }

    function _uints(string memory key) internal view returns (uint256[] memory) {
        return vm.parseJsonUintArray(json, key);
    }

    // ---------------------------------------------------------------- shared vectors

    /// @dev The stock cases, read once.
    struct StockCases {
        uint256[] side;
        uint256[] size;
        uint256[] entry;
        uint256[] fx;
        uint256[] fxFloor;
        uint256[] low;
        uint256[] high;
        uint256[] nextLow;
        uint256[] nextHigh;
        uint256[] imBps;
        uint256[] notional;
        uint256[] required;
    }

    function _stockCases() internal view returns (StockCases memory c) {
        c.side = _uints(".stock.side");
        c.size = _uints(".stock.size");
        c.entry = _uints(".stock.entryPx");
        c.fx = _uints(".stock.fxPx");
        c.fxFloor = _uints(".stock.fxFloorPx");
        c.low = _uints(".stock.lowPx");
        c.high = _uints(".stock.highPx");
        c.nextLow = _uints(".stock.nextLowPx");
        c.nextHigh = _uints(".stock.nextHighPx");
        c.imBps = _uints(".stock.imBps");
        c.notional = _uints(".stock.notional");
        c.required = _uints(".stock.required");
    }

    function test_Vectors_StockNotionalAndMargin() public view {
        StockCases memory c = _stockCases();
        assertGt(c.side.length, 250, "the vector file lost its cases");
        uint256 withNextBand = 0;
        for (uint256 i = 0; i < c.side.length; ++i) {
            assertEq(math.notional(c.size[i], c.entry[i], c.fx[i]), c.notional[i], "notional");
            assertEq(_required(c, i), c.required[i], "required margin");
            if (c.nextHigh[i] != 0) ++withNextBand;
        }
        assertGt(withNextBand, 100, "the cases with a band announced for tomorrow are gone");
    }

    /// @dev The margin rule as the settlement contract composes it from the library.
    function _required(StockCases memory c, uint256 i) internal view returns (uint256 required) {
        bool isLong = c.side[i] == 0;
        required = math.share(c.notional[i], c.imBps[i]);
        uint256 today = math.adverseLoss(isLong, c.size[i], c.entry[i], c.low[i], c.high[i], c.fxFloor[i]);
        if (today > required) required = today;
        if (c.nextHigh[i] != 0) {
            uint256 next = math.adverseLoss(isLong, c.size[i], c.entry[i], c.nextLow[i], c.nextHigh[i], c.fxFloor[i]);
            if (next > required) required = next;
        }
    }

    function test_Vectors_StockMarginRate() public view {
        uint256[] memory notional = _uints(".stock.notional");
        uint256[] memory required = _uints(".stock.required");
        uint256[] memory minMarginBps = _uints(".stock.minMarginBps");

        for (uint256 i = 0; i < notional.length; ++i) {
            // The quoted rate is the smallest that posts the required margin.
            assertGe(math.share(notional[i], minMarginBps[i]), required[i], "the rate is enough");
            if (minMarginBps[i] != 0) {
                assertLt(math.share(notional[i], minMarginBps[i] - 1), required[i], "one less is not");
            }
        }
    }

    /// @dev A stock's usage: the loss from the entry to the scenario price on the losing side, at the
    /// fill's FX rate, beyond the margin.
    function test_Vectors_StockUsage() public view {
        StockCases memory c = _stockCases();
        uint256[] memory scenarioLow = _uints(".stock.scenarioLowPx");
        uint256[] memory scenarioHigh = _uints(".stock.scenarioHighPx");
        uint256[] memory usage = _uints(".stock.usageAtRequired");

        for (uint256 i = 0; i < c.side.length; ++i) {
            uint256 loss =
                math.adverseLoss(c.side[i] == 0, c.size[i], c.entry[i], scenarioLow[i], scenarioHigh[i], c.fx[i]);
            assertEq(math.usage(loss, c.required[i]), usage[i], "usage");
        }
    }

    /// @dev One stock case of the vectors, counted against a scenario price with the cost of closing at
    /// `closing`. The allowance is 50 basis points, the rate of the fee on a forced reduction.
    function _count(StockCases memory c, uint256 i, uint256 price, uint256 closing) internal view returns (uint256) {
        return math.stockCount(c.side[i] == 0, c.size[i], c.entry[i], c.required[i], price, closing, c.fx[i], 50);
    }

    /// @dev The count by sides: the same loss with the allowance for closing. In the single-symbol scenario
    /// it is counted at the upper price for both sides.
    function test_Vectors_StockCountWithTheAllowanceForClosing() public view {
        StockCases memory c = _stockCases();
        uint256[] memory low = _uints(".stock.scenarioLowPx");
        uint256[] memory high = _uints(".stock.scenarioHighPx");
        uint256[] memory counted = _uints(".stock.countAtRequired");
        uint256[] memory usage = _uints(".stock.usageAtRequired");

        for (uint256 i = 0; i < c.side.length; ++i) {
            uint256 single = _count(c, i, c.side[i] == 0 ? low[i] : high[i], high[i]);
            assertEq(single, counted[i], "the count");
            assertGe(single, usage[i], "the allowance made the count smaller");
        }
    }

    /// @dev In the disaster scenario the cost of closing is counted where the position loses.
    function test_Vectors_StockCountInTheDisasterScenario() public view {
        StockCases memory c = _stockCases();
        uint256[] memory low = _uints(".stock.disasterLowPx");
        uint256[] memory high = _uints(".stock.disasterHighPx");
        uint256[] memory counted = _uints(".stock.disasterCountAtRequired");

        for (uint256 i = 0; i < c.side.length; ++i) {
            uint256 price = c.side[i] == 0 ? low[i] : high[i];
            assertEq(_count(c, i, price, price), counted[i], "the count in the disaster scenario");
        }
    }

    /// @dev A fall of 8% costs a long of the pair 8.7% of its notional: its loss is paid in dollars at the
    /// rate after the fall.
    function test_ThePairsLongIsCountedAtTheRateAfterTheFall() public view {
        assertEq(math.pairLongScenarioBps(800), 870);
        assertEq(math.pairLongScenarioBps(1600), 1905);
        assertEq(math.pairLongScenarioBps(0), 0);
        // 1,000,000 dollars long: the fall from 159.73 to 146.9516 costs 86,956.52, and the count takes 87,000.
        assertGe(math.share(1_000_000 * USD, math.pairLongScenarioBps(800)), 86_956_521_740);
    }

    function test_Vectors_IndexAndCurrencyPair() public view {
        uint256[] memory size = _uints(".percent.size");
        uint256[] memory price = _uints(".percent.pricePx");
        uint256[] memory fx = _uints(".percent.fxPx");
        uint256[] memory imBps = _uints(".percent.imBps");
        uint256[] memory scenarioBps = _uints(".percent.scenarioBps");
        uint256[] memory mmBps = _uints(".percent.mmBps");
        uint256[] memory notional = _uints(".percent.notional");
        uint256[] memory required = _uints(".percent.required");
        uint256[] memory usage = _uints(".percent.usage");

        assertGt(size.length, 40, "the vector file lost its cases");
        for (uint256 i = 0; i < size.length; ++i) {
            assertEq(math.notional(size[i], price[i], fx[i]), notional[i], "notional");
            assertEq(math.share(notional[i], imBps[i]), required[i], "required margin");
            assertEq(math.usageByRate(notional[i], scenarioBps[i], mmBps[i]), usage[i], "usage");
        }
    }

    function test_Vectors_ProfitAndLoss() public view {
        uint256[] memory side = _uints(".pnl.side");
        uint256[] memory size = _uints(".pnl.size");
        uint256[] memory entry = _uints(".pnl.entryPx");
        uint256[] memory exit = _uints(".pnl.exitPx");
        uint256[] memory fx = _uints(".pnl.fxPx");
        int256[] memory pnl = vm.parseJsonIntArray(json, ".pnl.pnl");

        assertGt(side.length, 60, "the vector file lost its cases");
        for (uint256 i = 0; i < side.length; ++i) {
            assertEq(math.pnl(side[i] == 0, size[i], entry[i], exit[i], fx[i]), pnl[i], "pnl");
        }
    }

    function test_Vectors_AverageEntry() public view {
        uint256[] memory side = _uints(".average.side");
        uint256[] memory size = _uints(".average.size");
        uint256[] memory entry = _uints(".average.entryPx");
        uint256[] memory addSize = _uints(".average.addSize");
        uint256[] memory price = _uints(".average.pricePx");
        uint256[] memory average = _uints(".average.averagePx");

        for (uint256 i = 0; i < side.length; ++i) {
            assertEq(math.averageEntry(side[i] == 0, size[i], entry[i], addSize[i], price[i]), average[i], "average");
        }
    }

    function test_Vectors_BankruptcyPrice() public view {
        uint256[] memory side = _uints(".bankruptcy.side");
        uint256[] memory size = _uints(".bankruptcy.size");
        uint256[] memory entry = _uints(".bankruptcy.entryPx");
        uint256[] memory margin = _uints(".bankruptcy.margin");
        uint256[] memory fx = _uints(".bankruptcy.fxPx");
        uint256[] memory price = _uints(".bankruptcy.pricePx");

        for (uint256 i = 0; i < side.length; ++i) {
            assertEq(math.bankruptcyPrice(side[i] == 0, size[i], entry[i], margin[i], fx[i]), price[i], "bankruptcy");
        }
    }

    function test_Vectors_PercentBand() public view {
        uint256[] memory base = _uints(".percentBand.basePx");
        uint256[] memory bandBps = _uints(".percentBand.bandBps");
        uint256[] memory lowPx = _uints(".percentBand.lowPx");
        uint256[] memory highPx = _uints(".percentBand.highPx");

        for (uint256 i = 0; i < base.length; ++i) {
            (uint256 low, uint256 high) = math.percentBand(base[i], bandBps[i]);
            assertEq(low, lowPx[i], "low");
            assertEq(high, highPx[i], "high");
        }
    }

    // ---------------------------------------------------------------- examples

    function test_NotionalOfOneBoardLot() public view {
        // 100 shares at 3,418 yen with 159.73 yen to the dollar: 341,800 yen is 2,139.861015 dollars, rounded up.
        assertEq(math.notional(100, 3418 * YEN, 1_597_300), 2_139_861_016);
    }

    function test_ALossRoundsUpAndAProfitRoundsDown() public view {
        // One share, one yen, 3 yen to the dollar: a third of a dollar.
        assertEq(math.pnl(true, 1, 10 * YEN, 11 * YEN, 3 * YEN), 333_333);
        assertEq(math.pnl(true, 1, 11 * YEN, 10 * YEN, 3 * YEN), -333_334);
        assertEq(math.pnl(false, 1, 11 * YEN, 10 * YEN, 3 * YEN), 333_333);
        assertEq(math.pnl(false, 1, 10 * YEN, 11 * YEN, 3 * YEN), -333_334);
        assertEq(math.pnl(true, 7, 10 * YEN, 10 * YEN, 3 * YEN), 0);
    }

    function test_UsageOfTheIndexAndTheCurrencyPairCountsMaintenanceNotMargin() public view {
        // Ten index units: 16% scenario less 6% maintenance.
        assertEq(math.usageByRate(4_069_367_057, 1600, 600), 406_936_706);
        // 10,000 dollars of the currency pair: 8% less 2%.
        assertEq(math.usageByRate(10_000 * USD, 800, 200), 600 * USD);
        assertEq(math.usageByRate(10_000 * USD, 200, 200), 0);
        // The caps this gives a budget of 60,000: 600,000 and 1,000,000.
        assertEq(math.usageByRate(600_000 * USD, 1600, 600), 60_000 * USD);
        assertEq(math.usageByRate(1_000_000 * USD, 800, 200), 60_000 * USD);
    }

    function test_AStockCountsTheWayToItsScenarioPrice() public view {
        // 100 shares, scenario prices 968 and 5,868, at 159.73.
        uint256 low = 968 * YEN;
        uint256 high = 5868 * YEN;
        // Sold at the base: 2,450 yen to go.
        assertEq(math.adverseLoss(false, 100, 3418 * YEN, low, high, 1_597_300), 1_533_838_353);
        // Sold at the lower limit: 3,150 yen to go.
        assertEq(math.adverseLoss(false, 100, 2718 * YEN, low, high, 1_597_300), 1_972_077_882);
        assertEq(math.usage(1_972_077_882, 952_737_871), 1_019_340_011);
        // Bought at the upper limit: 3,150 yen to go the other way.
        assertEq(math.adverseLoss(true, 100, 4118 * YEN, low, high, 1_597_300), 1_972_077_882);
    }

    function test_AnEntryPastTheFarEndOfTheBandNeedsNoBandMargin() public view {
        assertEq(math.adverseLoss(true, 100, 2000 * YEN, 2718 * YEN, 4118 * YEN, 1_469_516), 0);
        assertEq(math.adverseLoss(false, 100, 5000 * YEN, 2718 * YEN, 4118 * YEN, 1_469_516), 0);
    }

    function test_BankruptcyPriceOfALongNeverGoesBelowZero() public view {
        assertEq(math.bankruptcyPrice(true, 1, 100 * YEN, 1000 * USD, 1_597_300), 0);
    }

    // ---------------------------------------------------------------- properties

    /// @dev The guarantee in one line: with the band margin posted, no price inside the band and no FX
    /// rate from the floor up can make the position lose more than its margin.
    function testFuzz_BandMarginCoversAnyPriceInTheBand(
        bool isLong,
        uint256 size,
        uint256 low,
        uint256 width,
        uint256 entryOffset,
        uint256 exitOffset,
        uint256 fxFloor,
        uint256 fxExtra
    ) public view {
        size = bound(size, 1, 1e9);
        low = bound(low, YEN, 150_000 * YEN);
        width = bound(width, 0, 60_000 * YEN);
        uint256 high = low + width;
        uint256 entry = low + bound(entryOffset, 0, width);
        uint256 exit = low + bound(exitOffset, 0, width);
        fxFloor = bound(fxFloor, 50 * YEN, 400 * YEN);
        uint256 fx = fxFloor + bound(fxExtra, 0, 100 * YEN);

        uint256 margin = math.adverseLoss(isLong, size, entry, low, high, fxFloor);
        int256 pnl = math.pnl(isLong, size, entry, exit, fx);
        assertGe(pnl, -int256(margin), "the loss is larger than the margin");
    }

    /// @dev With that margin, the bankruptcy price is at the band's far end or beyond it, at any FX rate
    /// from the floor up.
    function testFuzz_BankruptcyPriceIsOutsideTheBand(
        bool isLong,
        uint256 size,
        uint256 low,
        uint256 width,
        uint256 entryOffset,
        uint256 fxFloor,
        uint256 fxExtra
    ) public view {
        size = bound(size, 1, 1e9);
        low = bound(low, YEN, 150_000 * YEN);
        width = bound(width, 0, 60_000 * YEN);
        uint256 high = low + width;
        uint256 entry = low + bound(entryOffset, 0, width);
        fxFloor = bound(fxFloor, 50 * YEN, 400 * YEN);
        uint256 fx = fxFloor + bound(fxExtra, 0, 100 * YEN);

        uint256 margin = math.adverseLoss(isLong, size, entry, low, high, fxFloor);
        uint256 bankruptcy = math.bankruptcyPrice(isLong, size, entry, margin, fx);
        if (isLong) assertLe(bankruptcy, low, "a long would go bankrupt inside the band");
        else assertGe(bankruptcy, high, "a short would go bankrupt inside the band");
    }

    /// @dev What one side wins the other loses, and rounding never favours the position.
    function testFuzz_LongAndShortNeverBothGain(uint256 size, uint256 entry, uint256 exit, uint256 fx) public view {
        size = bound(size, 1, 1e9);
        entry = bound(entry, YEN, 300_000 * YEN);
        exit = bound(exit, YEN, 300_000 * YEN);
        fx = bound(fx, 50 * YEN, 400 * YEN);
        int256 sum = math.pnl(true, size, entry, exit, fx) + math.pnl(false, size, entry, exit, fx);
        assertLe(sum, 0);
        assertGe(sum, -1);
    }

    function testFuzz_AverageEntryLiesBetweenTheTwoPrices(
        bool isLong,
        uint256 size,
        uint256 entry,
        uint256 addSize,
        uint256 price
    ) public view {
        size = bound(size, 1, 1e9);
        addSize = bound(addSize, 1, 1e9);
        entry = bound(entry, YEN, 300_000 * YEN);
        price = bound(price, YEN, 300_000 * YEN);
        uint256 average = math.averageEntry(isLong, size, entry, addSize, price);
        assertGe(average, entry < price ? entry : price);
        assertLe(average, entry > price ? entry : price);
        // Rounding goes against the position: a long's average is never below the exact one.
        uint256 cost = size * entry + addSize * price;
        if (isLong) assertGe(average * (size + addSize), cost);
        else assertLe(average * (size + addSize), cost);
    }

    function testFuzz_MoreMarginNeverMeansMoreUsage(uint256 loss, uint256 margin, uint256 more) public view {
        loss = bound(loss, 0, 1e15);
        margin = bound(margin, 0, 1e15);
        more = bound(more, 0, 1e15);
        assertLe(math.usage(loss, margin + more), math.usage(loss, margin));
        // Usage is the scenario loss beyond the margin, and never negative.
        assertGe(math.usage(loss, margin) + margin, loss);
    }

    function testFuzz_UsageByRateIgnoresNothingButTheMargin(uint256 notional, uint256 scenarioBps, uint256 mmBps)
        public
        view
    {
        notional = bound(notional, 0, 1e15);
        scenarioBps = bound(scenarioBps, 0, 20_000);
        mmBps = bound(mmBps, 0, 20_000);
        uint256 usage = math.usageByRate(notional, scenarioBps, mmBps);
        if (scenarioBps <= mmBps) assertEq(usage, 0);
        else assertEq(usage, math.share(notional, scenarioBps - mmBps));
    }

    function testFuzz_PercentBandContainsItsBase(uint256 base, uint256 bandBps) public view {
        base = bound(base, 1, 1e12);
        bandBps = bound(bandBps, 1, BPS - 1);
        (uint256 low, uint256 high) = math.percentBand(base, bandBps);
        assertLe(low, base);
        assertGe(high, base);
        // Never narrower than asked.
        assertLe(low * BPS, base * (BPS - bandBps));
        assertGe(high * BPS, base * (BPS + bandBps));
    }
}
