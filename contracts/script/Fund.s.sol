// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Testnet} from "./Testnet.sol";
import {console} from "forge-std/console.sol";

/// @notice Sends test ETH from the deployer to another operator key, so that it can pay for gas.
/// @dev Set `FUND_TO` to the address and `FUND_WEI` to the amount. The deployer's key comes from the
/// environment and is never printed.
contract Fund is Testnet {
    error TransferFailed();

    function run() external testnetOnly {
        address to = vm.envAddress("FUND_TO");
        uint256 amount = vm.envUint("FUND_WEI");

        vm.startBroadcast(vm.envUint("DEPLOYER_PRIVATE_KEY"));
        (bool sent,) = payable(to).call{value: amount}("");
        vm.stopBroadcast();
        if (!sent) revert TransferFailed();

        // Forge runs the script before it sends anything: this says what is to be sent, not that it was.
        console.log("%s wei to %s. Forge's last line says whether it was sent.", amount, to);
    }
}
