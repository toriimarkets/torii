// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title Meter
/// @notice A sum over the last hour, kept in twelve slots of five minutes.
/// @dev What it holds is everything that was added in the slot of this moment and in the eleven before
/// it: between 55 and 60 minutes. A limit held against it therefore bounds what passes in any 55 minutes.
///
/// A window that starts with the first entry and runs for an hour would not: whoever makes an entry an
/// hour ahead, or waits for somebody else's, puts the end of a window where he likes, and passes the limit
/// twice within a minute, once before that end and once after it.
library Meter {
    using SafeCast for uint256;

    uint256 internal constant SLOT_SECONDS = 300;
    uint256 internal constant SLOTS = 12;

    struct Slot {
        // Which five minutes the amount belongs to, counted from the Unix epoch.
        uint64 index;
        uint128 amount;
    }

    struct Sum {
        // The total of the slots that are still inside the window, as of `lastSlot`.
        uint128 total;
        uint64 lastSlot;
        Slot[12] slots;
    }

    /// @notice The sum over the window that ends now.
    function spent(Sum storage m) internal view returns (uint256 total) {
        total = m.total;
        uint256 last = m.lastSlot;
        uint256 gone = block.timestamp / SLOT_SECONDS - last;
        if (gone > SLOTS) gone = SLOTS;
        for (uint256 k = 1; k <= gone; ++k) {
            total -= m.slots[(last + k) % SLOTS].amount;
        }
    }

    /// @notice Adds an amount to the slot of this moment.
    /// @return slot The slot it went into, for `giveBack`.
    /// @return total The sum over the window, with it.
    function add(Sum storage m, uint256 amount) internal returns (uint256 slot, uint256 total) {
        slot = _advance(m);
        Slot storage s = m.slots[slot % SLOTS];
        s.index = slot.toUint64();
        s.amount += amount.toUint128();
        total = m.total + amount;
        m.total = total.toUint128();
    }

    /// @notice Takes back what was added in `slot` and was not needed, if that slot is still in the window.
    function giveBack(Sum storage m, uint256 slot, uint256 amount) internal {
        _advance(m);
        Slot storage s = m.slots[slot % SLOTS];
        if (s.index != slot) return;
        uint256 back = amount < s.amount ? amount : s.amount;
        s.amount -= back.toUint128();
        m.total -= back.toUint128();
    }

    /// @dev Drops the slots that have left the window since the last entry. Those are the places between
    /// the last slot and this one: each holds an amount of twelve slots before, or nothing.
    function _advance(Sum storage m) private returns (uint256 nowSlot) {
        nowSlot = block.timestamp / SLOT_SECONDS;
        uint256 last = m.lastSlot;
        if (nowSlot == last) return nowSlot;
        uint256 gone = nowSlot - last;
        if (gone > SLOTS) gone = SLOTS;
        uint256 total = m.total;
        for (uint256 k = 1; k <= gone; ++k) {
            Slot storage s = m.slots[(last + k) % SLOTS];
            uint256 old = s.amount;
            if (old == 0) continue;
            total -= old;
            s.amount = 0;
        }
        m.total = total.toUint128();
        m.lastSlot = nowSlot.toUint64();
    }
}
