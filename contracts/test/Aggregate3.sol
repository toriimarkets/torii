// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

/// @title Aggregate3
/// @notice Reads several contracts in one call, on the local chain of the tests and the terminal demo.
/// @dev On Base Sepolia the services read through the Multicall3 contract that chains of this kind carry at
/// 0xcA11bde05977b3631167028862bE2a173976CA11. A local chain has none, so it is given this one at the same
/// address. It answers `aggregate3`, `getEthBalance` and `getCurrentBlockTimestamp` the same way, and it is
/// never deployed to a public chain.
contract Aggregate3 {
    struct Call3 {
        address target;
        bool allowFailure;
        bytes callData;
    }

    struct Result {
        bool success;
        bytes returnData;
    }

    error CallFailed(uint256 index);

    /// @notice Makes each call in turn and returns what each answered.
    /// @dev Reverts if a call fails that was not allowed to.
    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory results) {
        results = new Result[](calls.length);
        for (uint256 i = 0; i < calls.length; ++i) {
            Call3 calldata one = calls[i];
            // slither-disable-next-line calls-loop,low-level-calls
            (bool success, bytes memory returnData) = one.target.call(one.callData);
            if (!success && !one.allowFailure) revert CallFailed(i);
            results[i] = Result({success: success, returnData: returnData});
        }
    }

    /// @notice The test ETH an address holds.
    function getEthBalance(address account) external view returns (uint256) {
        return account.balance;
    }

    /// @notice The time of the block that the calls made with this one are answered in.
    function getCurrentBlockTimestamp() external view returns (uint256 timestamp) {
        timestamp = block.timestamp;
    }

    /// @notice The number of the block that the calls made with this one are answered in.
    function getBlockNumber() external view returns (uint256 blockNumber) {
        blockNumber = block.number;
    }
}
