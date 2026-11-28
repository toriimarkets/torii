// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {DeskDeployer} from "../script/DeskDeployer.sol";
import {IDeskBook} from "../src/DeskBook.sol";
import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {DeskSettlement} from "../src/DeskSettlement.sol";
import {Fill, Lock, MarginAdd, Order, Session, State, Terms, Withdraw} from "../src/DeskTypes.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {ReconAttestor} from "../src/ReconAttestor.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Test} from "forge-std/Test.sol";

/// @notice The whole system as the deployment script deploys it, with the parameters of
/// `packages/params`, and helpers to sign and settle.
abstract contract DeskFixture is Test, DeskDeployer {
    uint256 internal constant USD = 1e6;
    uint256 internal constant YEN = 1e4;
    uint256 internal constant BPS = 10_000;
    /// @dev The day the simulation starts in the tests. A simulated day takes 1,800 s.
    uint256 internal constant START = 1_800_000_000;
    uint256 internal constant DAY = 1800;
    /// @dev The day session of the stock market: the first 1,080 s of a simulated day.
    uint256 internal constant DAY_SESSION = 1080;

    // The symbols, in listing order.
    uint256 internal constant FX = 1;
    uint256 internal constant INDEX = 2;
    /// @dev The first stock. Base 3,418 yen, limit 700, band 2,718 to 4,118.
    uint256 internal constant STOCK = 3;
    uint256 internal constant STOCK_2 = 4;
    uint256 internal constant SYMBOLS = 12;

    uint256 internal constant STOCK_BASE = 3418 * YEN;
    uint256 internal constant STOCK_LOW = 2718 * YEN;
    uint256 internal constant STOCK_HIGH = 4118 * YEN;
    uint256 internal constant STOCK_LIMIT = 700 * YEN;
    /// @dev USD/JPY 159.73, and the ends of its band of plus and minus 8%.
    uint256 internal constant FX_BASE = 1_597_300;
    uint256 internal constant FX_LOW = 1_469_516;
    uint256 internal constant FX_HIGH = 1_725_084;
    uint256 internal constant INDEX_BASE = 65_000 * YEN;

    bytes32 internal constant ORIGIN = keccak256("test front end");
    /// @dev What closing a hundred shares of the stock costs at the scenario price, as a side's count has
    /// it: half a percent of what they are worth there. A short's at the upper price, 5,868 yen, and a
    /// long's at the lower, 968 yen.
    /// @dev The least margin a position carries after a client's fill, as a deployment sets it.
    uint256 internal constant LEAST_MARGIN = 1000 * USD;
    uint256 internal constant LOT_CLOSING = 18_368_497;
    uint256 internal constant LOT_CLOSING_LOW = 3_030_114;

    TimelockController internal timelock;
    TestUSDC internal token;
    DeskLimits internal limits;
    MarginVault internal vault;
    ReconAttestor internal recon;
    DeskSettlement internal settlement;

    Operators internal ops;
    uint256 internal adminKey;
    uint256 internal riskKey;
    uint256 internal deskKey;
    uint256 internal attestorKey;
    uint256 internal guardianKey;

    address internal alice;
    address internal bob;
    address internal carol;
    mapping(address trader => uint256) internal keyOf;

    uint256 internal lastNonce;

    function setUp() public virtual {
        vm.warp(START);
        (ops.admin, adminKey) = makeAddrAndKey("admin");
        (ops.riskSigner, riskKey) = makeAddrAndKey("risk signer");
        (ops.deskSigner, deskKey) = makeAddrAndKey("desk signer");
        (ops.attestor, attestorKey) = makeAddrAndKey("attestor");
        (ops.guardian, guardianKey) = makeAddrAndKey("guardian");
        ops.faucetOperator = makeAddr("relayer");

        Deployment memory d = _deployDesk(address(this), "Desk", START, ops);
        (timelock, token, limits, vault, recon, settlement) =
        (d.timelock, d.token, d.limits, d.vault, d.recon, d.settlement);

        // A deployment gives every position a least margin of 1,000. The tests of the other rules use positions
        // of a hundred shares and the like, which carry less, so they run with it switched off. `Count.t.sol`
        // holds the rule itself at the deployment's figure, and the scenario tests of the services run on it.
        assertEq(limits.terms(STOCK).minMargin, LEAST_MARGIN, "the least margin of a deployment");
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.MinMargin, 0, 0);

        alice = _trader("alice", 5000 * USD);
        bob = _trader("bob", 5000 * USD);
        carol = _trader("carol", 5000 * USD);
    }

    // ------------------------------------------------------------------ people and money

    /// @dev A client with collateral in the vault. The first 5,000 comes from the faucet, the rest from
    /// the treasury reserve the deployer holds.
    function _trader(string memory name, uint256 collateral) internal returns (address trader) {
        uint256 key;
        (trader, key) = makeAddrAndKey(name);
        keyOf[trader] = key;
        vm.prank(ops.faucetOperator);
        token.faucet(trader);
        uint256 faucetAmount = token.FAUCET_AMOUNT();
        if (collateral > faucetAmount) token.transfer(trader, collateral - faucetAmount);
        vm.startPrank(trader);
        token.approve(address(vault), collateral);
        vault.deposit(collateral);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ signing

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _order(address trader, uint256 symbolId, bool isBuy, uint256 size, uint256 worstPrice, uint256 marginBps)
        internal
        returns (Order memory)
    {
        return Order({
            trader: trader,
            symbolId: symbolId,
            isBuy: isBuy,
            size: size,
            worstPrice: worstPrice,
            marginBps: marginBps,
            reduceOnly: false,
            expiry: block.timestamp + 2,
            nonce: ++lastNonce,
            originId: ORIGIN
        });
    }

    function _fill(bytes32 orderHash, uint256 price, uint256 size, uint256 fxRate) internal returns (Fill memory) {
        return Fill({
            orderHash: orderHash,
            price: price,
            size: size,
            fxRate: fxRate,
            path: 4,
            hedgeRef: keccak256(abi.encode("hedge", ++lastNonce)),
            issuedAt: block.timestamp,
            deadline: block.timestamp + 10
        });
    }

    function _fillOf(Order memory order, uint256 price, uint256 size) internal returns (Fill memory) {
        return _fill(settlement.hashOrder(order), price, size, FX_BASE);
    }

    function _deskAndRisk(Fill memory fill) internal view returns (bytes memory deskSig, bytes memory riskSig) {
        bytes32 digest = settlement.hashFill(fill);
        return (_sign(deskKey, digest), _sign(riskKey, digest));
    }

    function _settle(Order memory order, Fill memory fill) internal {
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.settle(order, _sign(keyOf[order.trader], settlement.hashOrder(order)), fill, deskSig, riskSig);
    }

    /// @dev One order, filled whole at `price` and the base FX rate.
    function _trade(address trader, uint256 symbolId, bool isBuy, uint256 size, uint256 price, uint256 marginBps)
        internal
        returns (Order memory order, Fill memory fill)
    {
        order = _order(trader, symbolId, isBuy, size, price, marginBps);
        fill = _fillOf(order, price, size);
        _settle(order, fill);
    }

    /// @dev The smallest `marginBps` with which a fresh position of this size passes the margin rule.
    function _minMarginBps(uint256 symbolId, bool isBuy, uint256 size, uint256 price, uint256 fxRate)
        internal
        view
        returns (uint256)
    {
        uint256 notional = DeskMath.notional(size, price, fxRate);
        uint256 required = settlement.requiredMargin(symbolId, isBuy, size, price, notional);
        return required == 0 ? 0 : ((required - 1) * BPS) / notional + 1;
    }

    /// @dev Opens at the smallest margin the rule allows: full leverage.
    function _openAtFullLeverage(address trader, uint256 symbolId, bool isBuy, uint256 size, uint256 price)
        internal
        returns (Order memory order, Fill memory fill)
    {
        return _trade(trader, symbolId, isBuy, size, price, _minMarginBps(symbolId, isBuy, size, price, FX_BASE));
    }

    function _forcedFill(uint8 action, address account, uint256 symbolId, uint256 price, uint256 size, uint256 fxRate)
        internal
        returns (uint256 nonce, Fill memory fill)
    {
        nonce = ++lastNonce;
        fill = _fill(settlement.hashForced(action, account, symbolId, nonce), price, size, fxRate);
    }

    // ------------------------------------------------------------------ the operator's daily work

    /// @dev Has a symbol counted from a price, as the risk kernel does when the price has moved by day. A
    /// position can be opened within a quarter of the limit of that price on its losing side.
    function _stepTo(uint256 symbolId, uint256 price) internal {
        vm.prank(ops.riskSigner);
        limits.markStep(symbolId, price);
    }

    function _position(address trader, uint256 symbolId) internal view returns (IDeskBook.Position memory) {
        return settlement.positionOf(trader, symbolId);
    }

    function _symbolDay(uint256 symbolId) internal view returns (DeskLimits.SymbolDay memory) {
        return limits.symbolOf(symbolId).day;
    }

    /// @dev Moves to the start of a simulated day and rolls every symbol with its base as the close.
    /// Nobody attests: positions cannot be opened on that day until someone does.
    function _rollAll(uint256 day) internal {
        vm.warp(START + day * DAY);
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](SYMBOLS);
        for (uint256 i = 0; i < SYMBOLS; ++i) {
            rolls[i] = DeskLimits.DayRoll(i + 1, _symbolDay(i + 1).base, 0);
        }
        vm.prank(ops.riskSigner);
        limits.rollDay(day, rolls);
    }

    /// @dev A normal morning: the day before is attested and every symbol is rolled.
    function _startDay(uint256 day) internal {
        vm.warp(START + day * DAY);
        if (recon.openThrough() < day) _attest(day - 1);
        _rollAll(day);
    }

    function _roll(uint256 day, uint256 symbolId, uint256 close) internal {
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](1);
        rolls[0] = DeskLimits.DayRoll(symbolId, close, 0);
        vm.prank(ops.riskSigner);
        limits.rollDay(day, rolls);
    }

    /// @dev A statement that matches the chain as it stands now: fully hedged, marked at each base.
    function _reports() internal view returns (ReconAttestor.SymbolReport[] memory) {
        return _reportsOf(limits.currentDay());
    }

    /// @dev A statement for `day` that matches the chain as it stood when that day ended.
    function _reportsOf(uint256 day) internal view returns (ReconAttestor.SymbolReport[] memory reports) {
        reports = new ReconAttestor.SymbolReport[](SYMBOLS);
        for (uint256 i = 0; i < SYMBOLS; ++i) {
            int256 net = settlement.clientNetAtEndOf(i + 1, day);
            reports[i] = ReconAttestor.SymbolReport({
                symbolId: i + 1,
                clientNet: net,
                hedgeNet: net,
                deskInventory: 0,
                budgetUsedLong: settlement.budgetUsed(i + 1, 0),
                budgetUsedShort: settlement.budgetUsed(i + 1, 1),
                mark: _symbolDay(i + 1).base,
                closedLocked: Lock.None
            });
        }
    }

    function _attest(uint256 day) internal {
        ReconAttestor.SymbolReport[] memory reports = _reportsOf(day);
        uint256 capital = limits.capital();
        vm.prank(ops.attestor);
        recon.attest(day, capital, reports, keccak256(abi.encode("report", day)));
    }

    /// @dev A statement for `day` that marks a stock at a price and says that it closed locked at a limit.
    function _attestClose(uint256 day, uint256 symbolId, uint256 mark, Lock locked) internal {
        ReconAttestor.SymbolReport[] memory reports = _reportsOf(day);
        reports[symbolId - 1].mark = mark;
        reports[symbolId - 1].closedLocked = locked;
        uint256 capital = limits.capital();
        vm.prank(ops.attestor);
        recon.attest(day, capital, reports, keccak256(abi.encode("report", day)));
    }

    /// @dev Runs a call on the limits contract through the timelock, as the admin would: schedule, wait
    /// for the delay, execute.
    function _throughTimelock(address target, bytes memory data) internal {
        bytes32 salt = keccak256(abi.encode(data, block.timestamp));
        uint256 delay = timelock.getMinDelay();
        vm.prank(ops.admin);
        timelock.schedule(target, 0, data, bytes32(0), salt, delay);
        vm.warp(block.timestamp + delay);
        vm.prank(ops.admin);
        timelock.execute(target, 0, data, bytes32(0), salt);
    }

    function _setState(uint256 symbolId, State state, Lock lock) internal {
        vm.prank(ops.riskSigner);
        limits.tightenState(symbolId, state, lock);
    }

    /// @dev The sum of all accounts equals the tokens the vault holds: nothing was created or lost.
    function _assertSolvent() internal view {
        assertEq(token.balanceOf(address(vault)), vault.accounted(), "vault accounts and tokens differ");
    }
}
