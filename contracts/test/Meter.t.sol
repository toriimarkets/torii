// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Meter} from "../src/Meter.sol";
import {Test} from "forge-std/Test.sol";

contract MeterHarness {
    using Meter for Meter.Sum;

    Meter.Sum internal _sum;

    function add(uint256 amount) external returns (uint256 slot, uint256 total) {
        return _sum.add(amount);
    }

    function giveBack(uint256 slot, uint256 amount) external {
        _sum.giveBack(slot, amount);
    }

    function spent() external view returns (uint256) {
        return _sum.spent();
    }
}

/// @notice The sum over the last hour that the vault's two bounds on profit are held against.
contract MeterTest is Test {
    uint256 internal constant START = 1_800_000_000;
    MeterHarness internal meter;

    function setUp() public {
        vm.warp(START);
        meter = new MeterHarness();
    }

    function test_AnAmountCountsForItsSlotAndTheElevenAfterIt() public {
        // The last second of a slot of five minutes.
        vm.warp(START + 299);
        meter.add(70);
        vm.warp(START + 300);
        meter.add(30);
        assertEq(meter.spent(), 100);

        // 55 minutes after the first amount it still counts.
        vm.warp(START + 299 + 55 * 60);
        assertEq(meter.spent(), 100);
        // When its slot is twelve slots back, it does not. The second amount goes one slot later.
        vm.warp(START + 3600);
        assertEq(meter.spent(), 30);
        vm.warp(START + 3900);
        assertEq(meter.spent(), 0);
    }

    function test_WhatLeftTheWindowIsDroppedWhenTheNextAmountComes() public {
        meter.add(40);
        vm.warp(START + 1800);
        meter.add(10);
        vm.warp(START + 3600);
        (, uint256 total) = meter.add(5);
        assertEq(total, 15, "the first amount is gone, the second still counts");
        assertEq(meter.spent(), 15);

        // After a long silence everything is gone.
        vm.warp(START + 30 days);
        assertEq(meter.spent(), 0);
        (, total) = meter.add(1);
        assertEq(total, 1);
    }

    function test_WhatWasNotNeededIsGivenBackWhileItsSlotIsInTheWindow() public {
        (uint256 slot,) = meter.add(100);
        meter.add(50);
        meter.giveBack(slot, 60);
        assertEq(meter.spent(), 90);
        // No more than the slot holds.
        meter.giveBack(slot, 1000);
        assertEq(meter.spent(), 0);

        // An hour later the place of that slot belongs to another one: nothing is given back from it.
        (slot,) = meter.add(100);
        vm.warp(START + 3600);
        meter.add(7);
        meter.giveBack(slot, 100);
        assertEq(meter.spent(), 7);
    }

    /// @dev Whatever is added and whenever, the sum is what was added in the slot of this moment and in
    /// the eleven before it.
    function testFuzz_TheSumIsWhatTheLastTwelveSlotsHold(uint256 seed) public {
        uint256[] memory at = new uint256[](40);
        uint256[] memory amount = new uint256[](40);
        uint256 time = START;
        for (uint256 i = 0; i < 40; ++i) {
            seed = uint256(keccak256(abi.encode(seed)));
            time += seed % 900;
            vm.warp(time);
            at[i] = time / 300;
            amount[i] = (seed >> 32) % 1_000_000;
            meter.add(amount[i]);

            uint256 expected = 0;
            for (uint256 j = 0; j <= i; ++j) {
                if (at[j] + 12 > time / 300) expected += amount[j];
            }
            assertEq(meter.spent(), expected);
        }
    }
}
