// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title DeskMath
/// @notice The arithmetic of margin, budget usage and profit and loss, as pure functions.
/// @dev Prices are JPY x 1e4, sizes are whole units, collateral has six decimals, an FX rate is USD/JPY x 1e4.
/// Every rounding goes against the position: notional, margin, loss and usage round up, profit rounds down.
/// `packages/params` holds the same functions in TypeScript. Both are tested against one vector file.
library DeskMath {
    uint256 internal constant BPS = 10_000;
    /// @dev One whole unit of collateral.
    uint256 internal constant USD = 1e6;

    /// @notice A JPY amount in price units as collateral, rounded up.
    function toUsdUp(uint256 jpy, uint256 fxRate) internal pure returns (uint256) {
        return Math.ceilDiv(jpy * USD, fxRate);
    }

    /// @notice A JPY amount in price units as collateral, rounded down.
    function toUsdDown(uint256 jpy, uint256 fxRate) internal pure returns (uint256) {
        return (jpy * USD) / fxRate;
    }

    /// @notice The value of `size` units at `price`, in collateral.
    function notional(uint256 size, uint256 price, uint256 fxRate) internal pure returns (uint256) {
        return toUsdUp(size * price, fxRate);
    }

    /// @notice `bps` basis points of an amount, rounded up.
    function share(uint256 amount, uint256 bps) internal pure returns (uint256) {
        return Math.ceilDiv(amount * bps, BPS);
    }

    /// @notice The entry price of a position after `addSize` units join it at `price`.
    /// @dev The size-weighted average, rounded against the position: up for a long, down for a short.
    function averageEntry(bool isLong, uint256 size, uint256 entry, uint256 addSize, uint256 price)
        internal
        pure
        returns (uint256)
    {
        uint256 cost = size * entry + addSize * price;
        uint256 total = size + addSize;
        return isLong ? Math.ceilDiv(cost, total) : cost / total;
    }

    /// @notice What a position loses if the price goes from its entry to the end of a range on its losing
    /// side: the low end for a long, the high end for a short. In collateral, rounded up. Zero if the entry
    /// is already at that end or beyond it.
    /// @dev Two rules use it. The margin rule takes the day's band as the range and the lowest FX rate the
    /// loss could be converted at, so the margin covers the loss at any rate from there up. Budget usage
    /// takes the scenario prices as the range and the FX rate of the fill.
    function adverseLoss(bool isLong, uint256 size, uint256 entry, uint256 low, uint256 high, uint256 fxRate)
        internal
        pure
        returns (uint256)
    {
        uint256 distance;
        if (isLong) distance = entry > low ? entry - low : 0;
        else distance = high > entry ? high - entry : 0;
        return toUsdUp(size * distance, fxRate);
    }

    /// @notice Profit (positive) or loss (negative) of closing `size` units at `exit`, in collateral.
    function pnl(bool isLong, uint256 size, uint256 entry, uint256 exit, uint256 fxRate)
        internal
        pure
        returns (int256)
    {
        bool gain = isLong ? exit >= entry : entry >= exit;
        uint256 move = exit >= entry ? exit - entry : entry - exit;
        return
            gain ? SafeCast.toInt256(toUsdDown(size * move, fxRate)) : -SafeCast.toInt256(toUsdUp(size * move, fxRate));
    }

    /// @notice Budget usage of a stock position: what the scenario would cost beyond its margin.
    /// @param scenarioLoss The position's loss from its entry to the scenario price on its losing side.
    function usage(uint256 scenarioLoss, uint256 margin) internal pure returns (uint256) {
        return scenarioLoss > margin ? scenarioLoss - margin : 0;
    }

    /// @notice Budget usage of a position in the index or the currency pair: its notional times the
    /// scenario move less the maintenance rate.
    /// @dev The margin posted does not enter. A position may lose down to maintenance before the desk may
    /// reduce it, so only the maintenance margin can be counted on when the scenario comes.
    /// @notice What a stock position counts against a budget: the loss from its entry price to the scenario
    /// price on its losing side, and the allowance for closing it there, beyond its margin.
    /// @dev The allowance is `closingBps` basis points of what the shares are worth at `closingPrice`: a
    /// position that the desk must buy or sell back is not closed at the scenario price but a spread, some
    /// ticks and a commission beyond it.
    /// @param scenarioPrice The scenario price on the side where the position loses: the lower one for a
    /// long, the upper one for a short.
    function stockCount(
        bool isLong,
        uint256 size,
        uint256 entry,
        uint256 margin,
        uint256 scenarioPrice,
        uint256 closingPrice,
        uint256 fxRate,
        uint256 closingBps
    ) internal pure returns (uint256) {
        uint256 loss = adverseLoss(isLong, size, entry, scenarioPrice, scenarioPrice, fxRate)
            + share(notional(size, closingPrice, fxRate), closingBps);
        return loss > margin ? loss - margin : 0;
    }

    /// @notice The scenario rate of a long in the currency pair, in basis points, rounded up.
    /// @dev A fall of the rate by `s` is paid in dollars at the rate after the fall, so it costs a long
    /// `s / (1 - s)` of its notional and not `s`. A short's loss converts at the higher rate after a rise and
    /// stays below `s`.
    function pairLongScenarioBps(uint256 scenarioBps) internal pure returns (uint256) {
        return Math.ceilDiv(scenarioBps * BPS, BPS - scenarioBps);
    }

    function usageByRate(uint256 notional_, uint256 scenarioBps, uint256 maintenanceBps)
        internal
        pure
        returns (uint256)
    {
        return scenarioBps > maintenanceBps ? share(notional_, scenarioBps - maintenanceBps) : 0;
    }

    /// @notice A band of plus and minus `bandBps` around a base. Both ends round away from the base.
    function percentBand(uint256 base, uint256 bandBps) internal pure returns (uint256 low, uint256 high) {
        low = (base * (BPS - bandBps)) / BPS;
        high = Math.ceilDiv(base * (BPS + bandBps), BPS);
    }

    /// @notice The price at which a position's margin is used up, if its loss is converted at `fxRate`.
    /// @dev Rounded toward the entry price. Zero if a long's margin covers a fall to nothing.
    function bankruptcyPrice(bool isLong, uint256 size, uint256 entry, uint256 margin, uint256 fxRate)
        internal
        pure
        returns (uint256)
    {
        uint256 perUnit = (margin * fxRate) / (size * USD);
        if (isLong) return entry > perUnit ? entry - perUnit : 0;
        return entry + perUnit;
    }
}
