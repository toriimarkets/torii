// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";

/// @notice Base of every script that sends a transaction. It refuses any chain that is not a testnet.
abstract contract Testnet is Script {
    uint256 internal constant BASE_SEPOLIA = 84_532;
    uint256 internal constant LOCAL = 31_337;

    /// @notice This build runs on Base Sepolia and on a local chain. Nowhere else.
    error NotATestnet(uint256 chainId);

    modifier testnetOnly() {
        if (block.chainid != BASE_SEPOLIA && block.chainid != LOCAL) revert NotATestnet(block.chainid);
        _;
    }
}
