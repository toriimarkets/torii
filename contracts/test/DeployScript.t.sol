// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Deploy} from "../script/Deploy.s.sol";
import {DeskDeployer} from "../script/DeskDeployer.sol";
import {Fund} from "../script/Fund.s.sol";
import {Smoke} from "../script/Smoke.s.sol";
import {Testnet} from "../script/Testnet.sol";
import {Test} from "forge-std/Test.sol";

/// @notice The deployment script itself, run against the test chain with made-up keys.
contract DeployScriptTest is Test {
    uint256 internal constant START = 1_800_000_917;
    uint256 internal deployerKey;
    address internal deployer;

    function setUp() public {
        vm.warp(START);
        (deployer, deployerKey) = makeAddrAndKey("script deployer");
        vm.setEnv("DEPLOYER_PRIVATE_KEY", vm.toString(bytes32(deployerKey)));
        vm.setEnv("ADMIN_ADDRESS", vm.toString(makeAddr("script admin")));
        _setRole("RISK_SIGNER", "script risk");
        _setRole("DESK_SIGNER", "script desk");
        _setRole("RELAYER", "script relayer");
        _setRole("BOT_1", "script bot 1");
        _setRole("BOT_2", "script bot 2");
        vm.setEnv("ATTESTOR_ADDRESS", vm.toString(makeAddr("script attestor")));
        vm.setEnv("GUARDIAN_ADDRESS", vm.toString(makeAddr("script guardian")));
    }

    /// @dev A made-up key for a role, in the two variables the scripts read.
    function _setRole(string memory role, string memory name) internal {
        (address account, uint256 key) = makeAddrAndKey(name);
        vm.setEnv(string.concat(role, "_ADDRESS"), vm.toString(account));
        vm.setEnv(string.concat(role, "_PRIVATE_KEY"), vm.toString(bytes32(key)));
    }

    function test_TheScriptDeploysFundsAndRecords() public {
        DeskDeployer.Deployment memory d = new Deploy().run();

        // Simulated day 0 opened on the last half hour before the deployment.
        assertEq(d.limits.EPOCH(), START - (START % 1800));
        assertEq(d.limits.currentDay(), 0);
        assertEq(d.limits.riskSigner(), makeAddr("script risk"));
        assertEq(d.limits.ADMIN(), address(d.timelock));
        assertTrue(d.token.hasRole(d.token.FAUCET_ROLE(), makeAddr("script relayer")));
        assertEq(d.vault.deskCapital(), 2_000_000e6);
        assertEq(d.vault.insuranceFund(), 60_000e6);
        // The deployer keeps the stated reserve and holds no role anywhere.
        assertEq(d.token.balanceOf(deployer), 940_000e6);
        assertFalse(d.token.hasRole(d.token.DEFAULT_ADMIN_ROLE(), deployer));
        assertFalse(d.timelock.hasRole(d.timelock.PROPOSER_ROLE(), deployer));
        assertEq(d.token.balanceOf(address(d.vault)), d.vault.accounted());

        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        assertEq(vm.parseJsonAddress(json, ".contracts.settlement"), address(d.settlement));
        assertEq(vm.parseJsonAddress(json, ".contracts.limits"), address(d.limits));
        assertEq(vm.parseJsonAddress(json, ".contracts.vault"), address(d.vault));
        assertEq(vm.parseJsonAddress(json, ".contracts.recon"), address(d.recon));
        assertEq(vm.parseJsonAddress(json, ".contracts.collateral"), address(d.token));
        assertEq(vm.parseJsonAddress(json, ".contracts.timelock"), address(d.timelock));
        assertEq(vm.parseJsonAddress(json, ".operators.deployer"), deployer);
        assertEq(vm.parseJsonUint(json, ".epoch"), START - (START % 1800));
        assertEq(vm.parseJsonUint(json, ".chainId"), block.chainid);
        // The commit and the name of the sources are what the command that deploys hands in.
        assertEq(vm.parseJsonString(json, ".commit"), vm.envOr("GIT_COMMIT", string("unknown")));
        assertEq(vm.parseJsonString(json, ".sources"), vm.envOr("CONTRACT_SOURCES", string("unknown")));

        // The name comes with the parameters. Clients sign under it, and the record says it.
        string memory name =
            vm.parseJsonString(vm.readFile("../packages/params/vectors/deploy.generated.json"), ".name");
        assertGt(bytes(name).length, 0);
        assertEq(vm.parseJsonString(json, ".name"), name);
        (, string memory vaultName,,,,,) = d.vault.eip712Domain();
        (, string memory settlementName,,,,,) = d.settlement.eip712Domain();
        assertEq(vaultName, name);
        assertEq(settlementName, name);
    }

    /// @dev The first run against a fresh deployment: faucet, deposit with a permit, four fills, all sent
    /// by the relayer and signed by the bots, the desk and the risk kernel.
    function test_TheSmokeScriptSettlesFillsOnAFreshDeployment() public {
        DeskDeployer.Deployment memory d = new Deploy().run();
        new Smoke().run();

        address firstBot = makeAddr("script bot 1");
        address secondBot = makeAddr("script bot 2");
        assertEq(d.settlement.positionOf(firstBot, 2).size, 26);
        assertEq(d.settlement.positionOf(secondBot, 1).size, -30_500);
        assertEq(d.settlement.clientNet(2), 26);
        assertEq(d.settlement.clientNet(1), -30_500);
        // Everything the faucet gave is in the vault, part of it as margin: 4% of 30,500 dollars, which is
        // more than the least margin a position carries.
        assertEq(d.token.balanceOf(firstBot), 0);
        assertEq(d.vault.free(firstBot) + d.vault.locked(firstBot), 5000e6);
        assertEq(d.vault.locked(secondBot), 1220e6);
        assertGe(d.vault.locked(secondBot), d.limits.terms(1).minMargin);
        assertEq(d.limits.terms(1).minMargin, 1000e6);
        assertEq(d.token.balanceOf(address(d.vault)), d.vault.accounted());

        // A second run adds to the positions and does not claim the faucet again.
        vm.warp(block.timestamp + 5);
        new Smoke().run();
        assertEq(d.settlement.positionOf(firstBot, 2).size, 52);
        assertEq(d.token.totalSupply(), 3_000_000e6 + 2 * 5000e6);
    }

    /// @dev Testnet only, in code: the scripts refuse every other chain.
    function test_RevertWhen_TheChainIsNotATestnet() public {
        Deploy deploy = new Deploy();
        Fund fund = new Fund();
        Smoke smoke = new Smoke();
        // Base mainnet, Ethereum mainnet and an arbitrary chain.
        uint256[3] memory chains = [uint256(8453), 1, 424_242];
        for (uint256 i = 0; i < chains.length; ++i) {
            vm.chainId(chains[i]);
            vm.expectRevert(abi.encodeWithSelector(Testnet.NotATestnet.selector, chains[i]));
            deploy.run();
            vm.expectRevert(abi.encodeWithSelector(Testnet.NotATestnet.selector, chains[i]));
            fund.run();
            vm.expectRevert(abi.encodeWithSelector(Testnet.NotATestnet.selector, chains[i]));
            smoke.run();
        }
    }

    /// @dev A deployment to Base Sepolia is recorded with the commit and the sources it was built from.
    /// Without them the script sends nothing: the contracts would be on the chain, and their record could
    /// not be held against the repository.
    function test_RevertWhen_BaseSepoliaIsDeployedToWithoutItsCommitAndItsSources() public {
        bool commit = bytes(vm.envOr("GIT_COMMIT", string(""))).length != 0;
        bool sources = bytes(vm.envOr("CONTRACT_SOURCES", string(""))).length != 0;
        // A shell that hands both in, as the command that deploys does, has nothing to refuse.
        if (commit && sources) vm.skip(true);
        Deploy deploy = new Deploy();
        vm.chainId(84_532);
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotNamed.selector, commit ? "CONTRACT_SOURCES" : "GIT_COMMIT"));
        deploy.run();
    }

    function test_TheFundScriptSendsTestEth() public {
        address to = makeAddr("an operator");
        vm.deal(deployer, 1 ether);
        vm.setEnv("FUND_TO", vm.toString(to));
        vm.setEnv("FUND_WEI", "30000000000000000");
        new Fund().run();
        assertEq(to.balance, 0.03 ether);
        assertEq(deployer.balance, 0.97 ether);
    }
}
