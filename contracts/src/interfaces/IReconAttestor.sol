// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Lock} from "../DeskTypes.sol";

/// @notice What the other contracts read from the reconciliation attestor.
interface IReconAttestor {
    function SETTLEMENT() external view returns (address);

    function LIMITS() external view returns (address);

    /// @notice Whether the statement of the day before today is in. Nothing new can be opened until it is.
    function upToDate() external view returns (bool);

    /// @notice Whether the last attestation is recent enough to keep the escape hatch shut.
    function alive() external view returns (bool);

    /// @notice When the last statement was posted. Before the first one: when the contract was deployed.
    function lastAttestedAt() external view returns (uint256);

    /// @notice The mark of a symbol in the last attestation that carried one, or zero.
    function markOf(uint256 symbolId) external view returns (uint256);

    /// @notice Whether the last attestation says that a stock closed locked at its upper or its lower limit, and
    /// on how many days in a row the attestations of consecutive days said so of that limit: one, or two for two
    /// or more. `Lock.None` and nothing if it does not, and before any attestation.
    function closedLockedOf(uint256 symbolId) external view returns (Lock locked, uint256 lockedDays);
}
