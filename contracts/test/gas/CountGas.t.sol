// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../../src/DeskBook.sol";
import {DeskLimits} from "../../src/DeskLimits.sol";
import {DeskFixture} from "../DeskFixture.sol";
import {Vm} from "forge-std/Vm.sol";

/// @notice What one count of a stock's side costs in gas, and how many positions a side may hold for it.
///
/// One count is one transaction: a count that needs several can be kept from finishing, and while it is
/// not finished nothing opens on the side and nobody on it is reduced for the budget. So a side holds no
/// more positions than one transaction can count with 30% of its gas to spare.
contract CountGasTest is DeskFixture {
    /// @dev The gas one transaction may use on Base, 2^24, and the share of it a count may take.
    uint256 internal constant TRANSACTION_GAS = 16_777_216;
    uint256 internal constant SHARE_BPS = 7000;

    function test_Gas_OneCountOfAFullSideLeavesThirtyPercentOfATransaction() public {
        uint256 places = limits.terms(STOCK).sidePositions;
        // The least margin does not change what a count costs: small positions, so that a full side fits
        // into the budget of the test.
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.MinMargin, 0, 0);
        address[] memory shorts = new address[](places);
        for (uint256 i = 0; i < places; ++i) {
            shorts[i] = _trader(string.concat("short ", vm.toString(i)), 5000 * USD);
            vm.warp(block.timestamp + 1);
            _trade(shorts[i], STOCK, false, 5, STOCK_BASE, 3000);
        }
        assertEq(_positionsOnTheShortSide(), places, "the side is full");

        // Tomorrow's base is announced: every short has to be counted again. Fifty of them first.
        _announce(3500 * YEN);
        uint256 few = _count(shorts, 50);
        // Then another base, and the whole side in one transaction.
        _announce(3550 * YEN);
        uint256 all = _count(shorts, places);
        assertEq(_countedOnTheShortSide(), places, "one call counted the whole side");

        uint256 each = (all - few) / (places - 50);
        uint256 before = few - 50 * each;
        uint256 allowed = (TRANSACTION_GAS * SHARE_BPS) / BPS;
        emit log_named_uint("gas for one count of a full side", all);
        emit log_named_uint("gas for one position", each);
        emit log_named_uint("gas for a count before its first position", before);
        emit log_named_uint("positions that 70% of a transaction can count", (allowed - before) / each);
        emit log_named_uint("places on a side", places);

        assertLe(all, allowed, "one count of a full side takes more than 70% of a transaction");
        // The number of places is what was measured, less a margin of a twentieth at most: a side with far
        // fewer places than a count can take is closed to clients for nothing.
        assertGe(places * 21, ((allowed - before) / each) * 20, "a side has far fewer places than a count can take");
    }

    function _announce(uint256 close) internal {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(STOCK, close, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
    }

    function _positionsOnTheShortSide() internal view returns (uint256) {
        (IDeskBook.Side memory side,) = settlement.sideOf(STOCK, false);
        return side.positions;
    }

    function _countedOnTheShortSide() internal view returns (uint256) {
        (IDeskBook.Side memory side, bool complete) = settlement.sideOf(STOCK, false);
        return complete ? side.counted : 0;
    }

    /// @dev Has the first `count` of the accounts counted, and returns the gas the call used.
    function _count(address[] memory accounts, uint256 count) internal returns (uint256) {
        address[] memory some = new address[](count);
        for (uint256 i = 0; i < count; ++i) {
            some[i] = accounts[i];
        }
        settlement.recount(STOCK, false, some);
        Vm.Gas memory gas = vm.lastCallGas();
        return gas.gasTotalUsed;
    }
}
