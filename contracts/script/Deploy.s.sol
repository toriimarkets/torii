// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {DeskDeployer} from "./DeskDeployer.sol";
import {Testnet} from "./Testnet.sol";
import {console} from "forge-std/console.sol";

/// @notice Deploys the system to Base Sepolia or to a local chain and records the addresses.
/// @dev Keys and addresses come from the environment and are never printed:
///   DEPLOYER_PRIVATE_KEY   sends every transaction and receives the treasury supply
///   ADMIN_ADDRESS          proposes and executes on the timelock
///   RISK_SIGNER_ADDRESS, DESK_SIGNER_ADDRESS, ATTESTOR_ADDRESS, GUARDIAN_ADDRESS
///   RELAYER_ADDRESS        runs the faucet
/// Recorded with the addresses, and both must be handed in on Base Sepolia, as `pnpm deploy:sepolia` does:
///   GIT_COMMIT             the commit the contracts are built from
///   CONTRACT_SOURCES       one value for everything under `src`, from `scripts/contract-sources.mjs`
/// Optional:
///   SIM_EPOCH_UNIX         when simulated day 0 opened (default: the start of the current simulated day)
contract Deploy is Testnet, DeskDeployer {
    /// @notice A deployment to Base Sepolia is recorded with the commit and the sources it was built from.
    error NotNamed(string variable);

    function run() external testnetOnly returns (Deployment memory d) {
        // Asked before anything is sent: a record that names neither could not be held against the
        // repository, and the contracts would be on the chain by then.
        if (block.chainid == BASE_SEPOLIA) {
            if (bytes(vm.envOr("GIT_COMMIT", string(""))).length == 0) revert NotNamed("GIT_COMMIT");
            if (bytes(vm.envOr("CONTRACT_SOURCES", string(""))).length == 0) revert NotNamed("CONTRACT_SOURCES");
        }
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerKey);
        Operators memory ops = Operators({
            admin: vm.envAddress("ADMIN_ADDRESS"),
            riskSigner: vm.envAddress("RISK_SIGNER_ADDRESS"),
            deskSigner: vm.envAddress("DESK_SIGNER_ADDRESS"),
            attestor: vm.envAddress("ATTESTOR_ADDRESS"),
            guardian: vm.envAddress("GUARDIAN_ADDRESS"),
            faucetOperator: vm.envAddress("RELAYER_ADDRESS")
        });
        // The name comes with the other parameters: it is the EIP-712 domain name clients see when they sign.
        string memory params = vm.readFile(PARAMS_FILE);
        string memory name = vm.parseJsonString(params, ".name");
        uint256 daySeconds = vm.parseJsonUint(params, ".settings.daySeconds");
        // By default simulated days line up with the clock: with 1,800 s days, on the hour and the half hour.
        uint256 epoch = vm.envOr("SIM_EPOCH_UNIX", block.timestamp - (block.timestamp % daySeconds));

        vm.startBroadcast(deployerKey);
        d = _deployDesk(deployer, name, epoch, ops);
        vm.stopBroadcast();

        _record(d, deployer, ops, name, epoch);
    }

    function _record(Deployment memory d, address deployer, Operators memory ops, string memory name, uint256 epoch)
        private
    {
        string memory contracts = "contracts";
        vm.serializeAddress(contracts, "timelock", address(d.timelock));
        // Named for what it is. A key called "token" next to a long value reads as a secret to scanners.
        vm.serializeAddress(contracts, "collateral", address(d.token));
        vm.serializeAddress(contracts, "limits", address(d.limits));
        vm.serializeAddress(contracts, "vault", address(d.vault));
        vm.serializeAddress(contracts, "recon", address(d.recon));
        string memory contractsJson = vm.serializeAddress(contracts, "settlement", address(d.settlement));

        string memory operators = "operators";
        vm.serializeAddress(operators, "deployer", deployer);
        vm.serializeAddress(operators, "admin", ops.admin);
        vm.serializeAddress(operators, "riskSigner", ops.riskSigner);
        vm.serializeAddress(operators, "deskSigner", ops.deskSigner);
        vm.serializeAddress(operators, "attestor", ops.attestor);
        vm.serializeAddress(operators, "guardian", ops.guardian);
        string memory operatorsJson = vm.serializeAddress(operators, "faucetOperator", ops.faucetOperator);

        string memory root = "deployment";
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeString(root, "name", name);
        vm.serializeUint(root, "epoch", epoch);
        vm.serializeUint(root, "daySeconds", d.limits.DAY_SECONDS());
        vm.serializeUint(root, "deployedAtBlock", block.number);
        vm.serializeString(root, "commit", vm.envOr("GIT_COMMIT", string("unknown")));
        // One value for everything under `src`, as `scripts/contract-sources.mjs` works it out. A test
        // holds the repository's sources against it from then on.
        vm.serializeString(root, "sources", vm.envOr("CONTRACT_SOURCES", string("unknown")));
        vm.serializeString(root, "contracts", contractsJson);
        string memory json = vm.serializeString(root, "operators", operatorsJson);

        // A fresh clone has no such directory yet.
        vm.createDir("deployments", true);
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);
        // Forge runs the script before it sends anything, so this is written whether or not anything lands.
        console.log("The record is in %s. Forge's last line says whether its contracts were deployed.", path);
    }
}
