// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {DeskSettlement} from "../src/DeskSettlement.sol";
import {Fill, Order} from "../src/DeskTypes.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {Testnet} from "./Testnet.sol";
import {console} from "forge-std/console.sol";

/// @notice A first run against a fresh deployment: two labelled bot accounts get test collateral, deposit
/// it with a permit, and open small positions in the index and the currency pair.
/// Only on a deployment that no services serve: an engine that finds positions onchain that its books do
/// not know opens nothing until a person has dealt with them. On a desk, the walk-through makes the first fills.
/// @dev The relayer sends every transaction. The bots, the desk and the risk kernel only sign. The bots
/// are team accounts: what they do here is no usage and is never counted as any.
///
/// Sent one transaction at a time, the fills land in consecutive blocks. The chain produces several blocks
/// a second, so some of them share a timestamp, and the per-second cap can be seen to span them.
contract Smoke is Testnet {
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    uint256 internal constant USD = 1e6;
    uint256 internal constant FX = 1;
    uint256 internal constant INDEX = 2;

    TestUSDC internal token;
    MarginVault internal vault;
    DeskLimits internal limits;
    DeskSettlement internal settlement;
    uint256 internal deskKey;
    uint256 internal riskKey;
    uint256 internal salt;

    function run() external testnetOnly {
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        token = TestUSDC(vm.parseJsonAddress(json, ".contracts.collateral"));
        vault = MarginVault(vm.parseJsonAddress(json, ".contracts.vault"));
        limits = DeskLimits(vm.parseJsonAddress(json, ".contracts.limits"));
        settlement = DeskSettlement(vm.parseJsonAddress(json, ".contracts.settlement"));
        deskKey = vm.envUint("DESK_SIGNER_PRIVATE_KEY");
        riskKey = vm.envUint("RISK_SIGNER_PRIVATE_KEY");
        uint256 firstBot = vm.envUint("BOT_1_PRIVATE_KEY");
        uint256 secondBot = vm.envUint("BOT_2_PRIVATE_KEY");
        salt = block.timestamp;

        vm.startBroadcast(vm.envUint("RELAYER_PRIVATE_KEY"));
        _onboard(firstBot);
        _onboard(secondBot);
        uint256 indexBase = limits.symbolOf(INDEX).day.base;
        uint256 fxBase = limits.symbolOf(FX).day.base;
        // Four fills, alternating between the two accounts and the two symbols. The first of each opens a
        // position that carries the least margin of 1,000 at the symbol's initial margin rate: 25 units of the
        // index at 12%, and 30,000 dollars of the pair at 4%. The second adds to it.
        _fill(firstBot, INDEX, true, 25, indexBase, fxBase, 1200);
        _fill(secondBot, FX, false, 30_000, fxBase, fxBase, 400);
        _fill(firstBot, INDEX, true, 1, indexBase, fxBase, 1200);
        _fill(secondBot, FX, false, 500, fxBase, fxBase, 400);
        vm.stopBroadcast();

        console.log("index position of the first bot:", settlement.positionOf(vm.addr(firstBot), INDEX).size);
        console.log("currency position of the second bot:", settlement.positionOf(vm.addr(secondBot), FX).size);
    }

    /// @dev The faucet once, then a deposit of everything with a permit the bot signs.
    function _onboard(uint256 botKey) private {
        address bot = vm.addr(botKey);
        if (!token.claimed(bot)) token.faucet(bot);
        uint256 amount = token.balanceOf(bot);
        if (amount == 0) return;

        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, bot, address(vault), amount, token.nonces(bot), deadline));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(botKey, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash)));
        vault.depositWithPermit(bot, amount, deadline, v, r, s);
    }

    function _fill(
        uint256 botKey,
        uint256 symbolId,
        bool isBuy,
        uint256 size,
        uint256 price,
        uint256 fxRate,
        uint256 marginBps
    ) private {
        Order memory order = Order({
            trader: vm.addr(botKey),
            symbolId: symbolId,
            isBuy: isBuy,
            size: size,
            worstPrice: price,
            marginBps: marginBps,
            reduceOnly: false,
            expiry: block.timestamp + 20,
            nonce: ++salt,
            originId: bytes32("smoke")
        });
        bytes32 orderHash = settlement.hashOrder(order);
        Fill memory fill = Fill({
            orderHash: orderHash,
            price: price,
            size: size,
            fxRate: fxRate,
            path: 4,
            hedgeRef: keccak256(abi.encode("smoke hedge", salt)),
            issuedAt: block.timestamp,
            deadline: block.timestamp + settlement.MAX_SETTLE_DELAY()
        });
        bytes32 digest = settlement.hashFill(fill);
        settlement.settle(order, _sign(botKey, orderHash), fill, _sign(deskKey, digest), _sign(riskKey, digest));
        console.log("settled a fill of notional", DeskMath.notional(size, price, fxRate));
    }

    function _sign(uint256 key, bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }
}
