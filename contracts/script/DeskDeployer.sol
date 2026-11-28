// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskSettlement} from "../src/DeskSettlement.sol";
import {Kind} from "../src/DeskTypes.sol";
import {LimitTable} from "../src/LimitTable.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {ReconAttestor} from "../src/ReconAttestor.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {IDeskLimits} from "../src/interfaces/IDeskLimits.sol";
import {IMarginVault} from "../src/interfaces/IMarginVault.sol";
import {IReconAttestor} from "../src/interfaces/IReconAttestor.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {CommonBase} from "forge-std/Base.sol";

/// @notice Deploys the whole system. The deployment script and the tests both use it, so the tests run
/// against what is deployed.
/// @dev The contracts point at each other with immutables. The vault and the attestor are deployed before
/// the settlement contract exists, so they are given the address it is about to get. The settlement
/// contract's constructor then checks that all of them agree, and reverts if not.
abstract contract DeskDeployer is CommonBase {
    using SafeCast for uint256;

    /// @dev Written by `packages/params` (`pnpm vectors`).
    string internal constant PARAMS_FILE = "../packages/params/vectors/deploy.generated.json";

    /// @notice The keys of a deployment. None of them is the deployer.
    struct Operators {
        // Proposes and executes on the timelock that is the contracts' admin.
        address admin;
        address riskSigner;
        address deskSigner;
        address attestor;
        address guardian;
        // Runs the faucet. It has no other authority.
        address faucetOperator;
    }

    struct Deployment {
        TimelockController timelock;
        TestUSDC token;
        DeskLimits limits;
        MarginVault vault;
        ReconAttestor recon;
        DeskSettlement settlement;
    }

    error SettlementAddressMismatch(address predicted, address actual);

    /// @notice Deploys every contract from `deployer`, which must be the account that is sending, and
    /// funds desk capital and the insurance fund from the treasury supply minted to it.
    /// @param name The EIP-712 domain name, which is the product name clients see when they sign.
    /// @param epoch Unix time at which simulated day 0 opens its morning session.
    function _deployDesk(address deployer, string memory name, uint256 epoch, Operators memory ops)
        internal
        returns (Deployment memory d)
    {
        string memory json = vm.readFile(PARAMS_FILE);
        uint256 nonce = vm.getNonce(deployer);
        // Six contracts in a row: timelock, token, limits, vault, attestor, settlement.
        address recon = vm.computeCreateAddress(deployer, nonce + 4);
        address settlement = vm.computeCreateAddress(deployer, nonce + 5);

        d.timelock = _deployTimelock(json, ops.admin);
        d.token = new TestUSDC(
            address(d.timelock), ops.faucetOperator, deployer, vm.parseJsonUint(json, ".settings.treasurySupply")
        );
        d.limits = new DeskLimits(
            address(d.timelock),
            recon,
            DeskLimits.Roles(ops.riskSigner, ops.deskSigner, ops.attestor, ops.guardian),
            _settings(json, epoch),
            _listings(json)
        );
        d.vault = new MarginVault(
            name,
            d.token,
            settlement,
            recon,
            address(d.limits),
            address(d.timelock),
            vm.parseJsonUint(json, ".settings.withdrawDelaySeconds"),
            vm.parseJsonUint(json, ".settings.hourlyOutflowCap"),
            vm.parseJsonUint(json, ".settings.creditCeiling")
        );
        d.recon = new ReconAttestor(
            settlement, address(d.limits), vm.parseJsonUint(json, ".settings.heartbeatTimeoutSeconds")
        );
        d.settlement = new DeskSettlement(
            name,
            IMarginVault(address(d.vault)),
            IReconAttestor(address(d.recon)),
            IDeskLimits(address(d.limits)),
            vm.parseJsonUint(json, ".settings.maxSettleDelaySeconds"),
            vm.parseJsonUint(json, ".settings.orderValiditySeconds")
        );
        if (address(d.settlement) != settlement) revert SettlementAddressMismatch(settlement, address(d.settlement));

        uint256 capital = vm.parseJsonUint(json, ".settings.capital");
        uint256 insuranceSeed = vm.parseJsonUint(json, ".settings.insuranceSeed");
        d.token.approve(address(d.vault), capital + insuranceSeed);
        d.vault.fundDesk(capital);
        d.vault.fundInsurance(insuranceSeed);
    }

    function _deployTimelock(string memory json, address admin) private returns (TimelockController) {
        address[] memory operators = new address[](1);
        operators[0] = admin;
        // No extra admin: the timelock's own settings can only change through the timelock.
        return
            new TimelockController(
                vm.parseJsonUint(json, ".settings.adminDelaySeconds"), operators, operators, address(0)
            );
    }

    function _settings(string memory json, uint256 epoch) private pure returns (DeskLimits.Settings memory) {
        return DeskLimits.Settings({
            epoch: epoch,
            daySeconds: vm.parseJsonUint(json, ".settings.daySeconds"),
            capital: vm.parseJsonUint(json, ".settings.capital"),
            globalNotionalCap: vm.parseJsonUint(json, ".settings.globalNotionalCap"),
            perSecondNotionalCap: vm.parseJsonUint(json, ".settings.perSecondNotionalCap"),
            maxAccountShareBps: vm.parseJsonUint(json, ".settings.maxAccountShareBps"),
            liquidationFeeBps: vm.parseJsonUint(json, ".settings.liquidationFeeBps"),
            maxInterestBps: vm.parseJsonUint(json, ".settings.maxInterestBps"),
            stockClosingBps: vm.parseJsonUint(json, ".settings.stockClosingBps"),
            rateClosingBps: vm.parseJsonUint(json, ".settings.rateClosingBps"),
            secondCapBps: vm.parseJsonUint(json, ".settings.secondCapBps"),
            sidePositions: vm.parseJsonUint(json, ".settings.sidePositions"),
            minPositionMargin: vm.parseJsonUint(json, ".settings.minPositionMargin")
        });
    }

    function _listings(string memory json) private pure returns (DeskLimits.Listing[] memory listings) {
        uint256[] memory kind = vm.parseJsonUintArray(json, ".symbols.kind");
        uint256[] memory tickTable = vm.parseJsonUintArray(json, ".symbols.tickTable");
        uint256[] memory imBps = vm.parseJsonUintArray(json, ".symbols.imBps");
        uint256[] memory bandBps = vm.parseJsonUintArray(json, ".symbols.bandBps");
        uint256[] memory scenarioBps = vm.parseJsonUintArray(json, ".symbols.scenarioBps");
        uint256[] memory mmBps = vm.parseJsonUintArray(json, ".symbols.mmBps");
        uint256[] memory budgetBps = vm.parseJsonUintArray(json, ".symbols.budgetBps");
        uint256[] memory basePx = vm.parseJsonUintArray(json, ".symbols.basePx");

        listings = new DeskLimits.Listing[](kind.length);
        for (uint256 i = 0; i < kind.length; ++i) {
            listings[i].config = DeskLimits.SymbolConfig({
                kind: Kind(kind[i]),
                tickTable: LimitTable.TickTable(tickTable[i]),
                imBps: imBps[i].toUint32(),
                bandBps: bandBps[i].toUint32(),
                scenarioBps: scenarioBps[i].toUint32(),
                mmBps: mmBps[i].toUint32(),
                budgetBps: budgetBps[i].toUint32()
            });
            listings[i].base = basePx[i];
        }
    }
}
