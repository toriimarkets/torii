// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title LimitTable
/// @notice The daily price limits and tick sizes of the Tokyo equity market as pure functions, with the daily
/// band and the single-symbol scenario move they imply.
/// @dev Prices are JPY x 1e4. This library mirrors `packages/params`. Both are tested against the same vector
/// file, so the services and the contracts compute the same numbers.
library LimitTable {
    /// @notice The exchange's two tick size tables for stocks.
    enum TickTable {
        // The narrower ticks of large-cap index constituents.
        Narrow,
        // The ticks of other issues.
        Standard
    }

    /// @dev One yen in price units.
    uint256 internal constant YEN = 1e4;
    /// @dev No limit price is below one yen.
    uint256 internal constant MIN_PRICE = YEN;
    /// @dev An expanded limit is this many times the normal limit.
    uint256 internal constant EXPANDED_MULTIPLE = 4;
    uint256 internal constant BPS = 10_000;

    /// @notice The price is outside the table that was asked.
    error PriceOutOfTable(uint256 price);

    /// @notice The daily price limit for a base price: how far the price may move from the base in one day.
    /// @dev The exchange's whole table, to its last row: it has no upper end. Reverts under 1 yen.
    function limit(uint256 price) internal pure returns (uint256) {
        if (price >= MIN_PRICE) {
            if (price < 100 * YEN) return 30 * YEN;
            if (price < 200 * YEN) return 50 * YEN;
            if (price < 500 * YEN) return 80 * YEN;
            if (price < 700 * YEN) return 100 * YEN;
            if (price < 1000 * YEN) return 150 * YEN;
            if (price < 1500 * YEN) return 300 * YEN;
            if (price < 2000 * YEN) return 400 * YEN;
            if (price < 3000 * YEN) return 500 * YEN;
            if (price < 5000 * YEN) return 700 * YEN;
            if (price < 7000 * YEN) return 1000 * YEN;
            if (price < 10_000 * YEN) return 1500 * YEN;
            if (price < 15_000 * YEN) return 3000 * YEN;
            if (price < 20_000 * YEN) return 4000 * YEN;
            if (price < 30_000 * YEN) return 5000 * YEN;
            if (price < 50_000 * YEN) return 7000 * YEN;
            if (price < 70_000 * YEN) return 10_000 * YEN;
            if (price < 100_000 * YEN) return 15_000 * YEN;
            if (price < 150_000 * YEN) return 30_000 * YEN;
            if (price < 200_000 * YEN) return 40_000 * YEN;
            if (price < 300_000 * YEN) return 50_000 * YEN;
            if (price < 500_000 * YEN) return 70_000 * YEN;
            if (price < 700_000 * YEN) return 100_000 * YEN;
            if (price < 1_000_000 * YEN) return 150_000 * YEN;
            if (price < 1_500_000 * YEN) return 300_000 * YEN;
            if (price < 2_000_000 * YEN) return 400_000 * YEN;
            if (price < 3_000_000 * YEN) return 500_000 * YEN;
            if (price < 5_000_000 * YEN) return 700_000 * YEN;
            if (price < 7_000_000 * YEN) return 1_000_000 * YEN;
            if (price < 10_000_000 * YEN) return 1_500_000 * YEN;
            if (price < 15_000_000 * YEN) return 3_000_000 * YEN;
            if (price < 20_000_000 * YEN) return 4_000_000 * YEN;
            if (price < 30_000_000 * YEN) return 5_000_000 * YEN;
            if (price < 50_000_000 * YEN) return 7_000_000 * YEN;
            return 10_000_000 * YEN;
        }
        revert PriceOutOfTable(price);
    }

    /// @notice The tick size at a price: the step between two prices an order may carry.
    /// @dev Unlike a row of the limit table, a row here includes its upper bound. Both tables are whole:
    /// the last row of each has no upper end. Reverts for a price of zero.
    function tick(uint256 price, TickTable table) internal pure returns (uint256) {
        if (price != 0) {
            if (table == TickTable.Narrow) {
                if (price <= 1000 * YEN) return YEN / 10;
                if (price <= 3000 * YEN) return YEN / 2;
                if (price <= 10_000 * YEN) return YEN;
                if (price <= 30_000 * YEN) return 5 * YEN;
                if (price <= 100_000 * YEN) return 10 * YEN;
                if (price <= 300_000 * YEN) return 50 * YEN;
                if (price <= 1_000_000 * YEN) return 100 * YEN;
                if (price <= 3_000_000 * YEN) return 500 * YEN;
                if (price <= 10_000_000 * YEN) return 1000 * YEN;
                if (price <= 30_000_000 * YEN) return 5000 * YEN;
                return 10_000 * YEN;
            } else {
                if (price <= 3000 * YEN) return YEN;
                if (price <= 5000 * YEN) return 5 * YEN;
                if (price <= 30_000 * YEN) return 10 * YEN;
                if (price <= 50_000 * YEN) return 50 * YEN;
                if (price <= 300_000 * YEN) return 100 * YEN;
                if (price <= 500_000 * YEN) return 500 * YEN;
                if (price <= 3_000_000 * YEN) return 1000 * YEN;
                if (price <= 5_000_000 * YEN) return 5000 * YEN;
                if (price <= 30_000_000 * YEN) return 10_000 * YEN;
                if (price <= 50_000_000 * YEN) return 50_000 * YEN;
                return 100_000 * YEN;
            }
        }
        revert PriceOutOfTable(price);
    }

    /// @notice The nearest price on the grid at or above `price`.
    function ceilToTick(uint256 price, TickTable table) internal pure returns (uint256) {
        uint256 step = tick(price, table);
        uint256 over = price % step;
        return over == 0 ? price : price + step - over;
    }

    /// @notice The nearest price on the grid at or below `price`.
    function floorToTick(uint256 price, TickTable table) internal pure returns (uint256) {
        return price - (price % tick(price, table));
    }

    /// @notice The upper limit price for a base price, with the limit taken `multiple` times.
    /// @dev Limit prices sit on the tick grid. When base plus limit falls between two ticks, the exchange's
    /// limit price is the next tick up. It does not round toward the base.
    function upperLimit(uint256 base, TickTable table, uint256 multiple) internal pure returns (uint256) {
        return ceilToTick(base + multiple * limit(base), table);
    }

    /// @notice The lower limit price for a base price, with the limit taken `multiple` times.
    /// @dev It lands on the grid whenever the base is on the grid. Otherwise it rounds down, away from the
    /// base. It is never below 1 yen.
    function lowerLimit(uint256 base, TickTable table, uint256 multiple) internal pure returns (uint256) {
        uint256 move = multiple * limit(base);
        if (base < move + MIN_PRICE) return MIN_PRICE;
        return floorToTick(base - move, table);
    }

    /// @notice The daily band of a stock: the prices it may trade at, both ends included.
    function band(uint256 base, TickTable table) internal pure returns (uint256 low, uint256 high) {
        low = lowerLimit(base, table, 1);
        high = upperLimit(base, table, 1);
    }

    /// @notice The band on a day when the exchange has expanded one limit to four times its size.
    /// @param upSide True if the upper limit is the expanded one, false if the lower.
    function bandExpanded(uint256 base, TickTable table, bool upSide)
        internal
        pure
        returns (uint256 low, uint256 high)
    {
        low = lowerLimit(base, table, upSide ? 1 : EXPANDED_MULTIPLE);
        high = upperLimit(base, table, upSide ? EXPANDED_MULTIPLE : 1);
    }

    /// @notice Initial margin of a stock in basis points: the daily limit over the base, rounded up.
    function imBps(uint256 base) internal pure returns (uint256) {
        return _ceilDiv(BPS * limit(base), base);
    }

    /// @notice The single-symbol scenario move in price units: two days locked at the limit with no trades,
    /// then another one and a half limits on day 3.
    /// @dev The limit table has no upper end, so the two-day path of every base stays inside it.
    /// @return up How far the scenario takes the price above the base. This is what hurts shorts.
    /// @return down How far it takes the price below the base. This is what hurts longs.
    function singleSymbolMove(uint256 base, TickTable table) internal pure returns (uint256 up, uint256 down) {
        uint256 up2 = upperLimit(upperLimit(base, table, 1), table, 1);
        // Limits are whole yen, so one and a half limits is exact.
        up = ceilToTick(up2 + (3 * limit(up2)) / 2, table) - base;

        uint256 down2 = lowerLimit(lowerLimit(base, table, 1), table, 1);
        uint256 move = (3 * limit(down2)) / 2;
        down = base - (down2 < move + MIN_PRICE ? MIN_PRICE : floorToTick(down2 - move, table));
    }

    /// @notice The disaster scenario in price units: two days locked at the limit with no trades, then the
    /// whole four-times limit on day 3.
    /// @return up How far it takes the price above the base.
    /// @return down How far it takes the price below the base.
    function disasterMove(uint256 base, TickTable table) internal pure returns (uint256 up, uint256 down) {
        up = upperLimit(upperLimit(upperLimit(base, table, 1), table, 1), table, EXPANDED_MULTIPLE) - base;
        down = base - lowerLimit(lowerLimit(lowerLimit(base, table, 1), table, 1), table, EXPANDED_MULTIPLE);
    }

    /// @notice The same two moves in basis points of the base, each rounded up.
    function singleSymbolMoveBps(uint256 base, TickTable table) internal pure returns (uint256 upBps, uint256 downBps) {
        (uint256 up, uint256 down) = singleSymbolMove(base, table);
        upBps = _ceilDiv(up * BPS, base);
        downBps = _ceilDiv(down * BPS, base);
    }

    /// @dev `a / b` rounded up. `b` is never zero here: every caller divides by a base that `limit` accepted.
    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }
}
