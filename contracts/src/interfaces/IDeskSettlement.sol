// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice What the attestor reads from the settlement contract.
import {IMarginVault} from "./IMarginVault.sol";

interface IDeskSettlement {
    /// @notice The vault that holds the collateral.
    function VAULT() external view returns (IMarginVault);

    /// @notice The sum of all client positions in a symbol, in units. Positive is net long.
    function clientNet(uint256 symbolId) external view returns (int256);

    /// @notice That sum as it stood when a simulated day ended: after the last fill of that day, or of
    /// the last day before it that had one. For a day that is not over it is the sum so far.
    function clientNetAtEndOf(uint256 symbolId, uint256 day) external view returns (int256);
}
