// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../../src/DeskBook.sol";
import {DeskLimits} from "../../src/DeskLimits.sol";
import {DeskMath} from "../../src/DeskMath.sol";
import {DeskSettlement} from "../../src/DeskSettlement.sol";
import {Fill, Kind, Lock, Order, OrderLock, State, Terms} from "../../src/DeskTypes.sol";
import {MarginVault} from "../../src/MarginVault.sol";
import {ReconAttestor} from "../../src/ReconAttestor.sol";
import {TestUSDC} from "../../src/TestUSDC.sol";
import {Test} from "forge-std/Test.sol";

/// @notice Plays clients, the desk, the risk kernel, the attestor and an attacker in random order.
/// @dev Every action either does something the contracts should accept, and then checks what must hold
/// right after it, or does something they must refuse, and raises a flag if it went through. The
/// invariant test asserts that no flag was ever raised.
contract DeskHandler is Test {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant DAY = 1800;
    uint256 internal constant SYMBOLS = 12;

    DeskSettlement public immutable SETTLEMENT;
    DeskLimits public immutable LIMITS;
    MarginVault public immutable VAULT;
    ReconAttestor public immutable RECON;
    TestUSDC public immutable TOKEN;
    address internal immutable TIMELOCK;
    address internal immutable RISK;
    address internal immutable ATTESTOR;
    uint256 internal immutable RISK_KEY;
    uint256 internal immutable DESK_KEY;

    address[] public traders;
    mapping(address trader => uint256) internal keyOf;
    /// @dev The symbols the handler trades: the currency pair, the index and two stocks.
    uint256[4] internal traded = [uint256(1), 2, 3, 4];
    uint256 internal lastNonce;
    uint256 internal lastAttestedDay;
    bool internal attestedOnce;
    /// @dev A stock that is to close at a limit at the next roll: 1 for the upper limit, 2 for the lower.
    mapping(uint256 symbolId => uint256) internal closeAtLimit;

    /// @dev The price and the rate the desk last locked a reduction at, for each account and symbol: a fill
    /// under the lock is at that price or worse for the client, and at that rate.
    struct LockedAt {
        uint256 price;
        uint256 fx;
    }

    mapping(address trader => mapping(uint256 symbolId => LockedAt)) internal lockedAt;

    // What must never happen.
    bool public fillOutsideBandSettled;
    bool public fillWithoutThreeSignaturesSettled;
    bool public positionGrewWhenItMustNot;
    bool public underMarginedRightAfterOpening;
    bool public clientLostMoreThanMargin;
    bool public budgetExceededAtEntry;
    bool public escapeTookFromTheDesk;
    bool public lockedFillRefused;
    bool public lockedReductionRefused;
    bool public lockedFillLeftMarginUnused;
    bool public hatchOpenedTooEarly;
    bool public secondCapExceededAtEntry;
    bool public budgetReductionOutOfBounds;
    bool public leftBelowLeastMargin;
    uint256 internal immutable CAPITAL_AT_START;

    /// @dev What each client put into the vault and what the vault paid each, over the whole run.
    mapping(address trader => uint256) public deposited;
    mapping(address trader => uint256) public received;

    /// @dev A lock the desk made, and the order it is of, until its fill or its release.
    struct Pending {
        Order order;
        OrderLock orderLock;
    }

    mapping(address trader => mapping(uint256 symbolId => Pending)) internal pending;

    /// @dev Working values of a lock, kept in memory to spare the stack.
    struct LockPlan {
        address trader;
        uint256 symbolId;
        bool isBuy;
        uint256 worst;
        uint256 best;
        uint256 fx;
        uint256 size;
        bool reduces;
        uint256 marginBps;
    }

    // How often each action got through, so that a run that only reverts does not pass for a test.
    mapping(bytes32 action => uint256) public done;

    constructor(
        DeskSettlement settlement,
        address timelock,
        address[] memory traders_,
        uint256[] memory traderKeys,
        uint256 riskKey,
        uint256 deskKey
    ) {
        SETTLEMENT = settlement;
        LIMITS = DeskLimits(address(settlement.LIMITS()));
        VAULT = MarginVault(address(settlement.VAULT()));
        RECON = ReconAttestor(address(settlement.RECON()));
        TOKEN = TestUSDC(address(VAULT.TOKEN()));
        TIMELOCK = timelock;
        RISK = LIMITS.riskSigner();
        ATTESTOR = LIMITS.attestor();
        RISK_KEY = riskKey;
        DESK_KEY = deskKey;
        CAPITAL_AT_START = LIMITS.capital();
        for (uint256 i = 0; i < traders_.length; ++i) {
            traders.push(traders_[i]);
            keyOf[traders_[i]] = traderKeys[i];
            // What each client deposited before this handler was made.
            deposited[traders_[i]] = VAULT.netDeposits(traders_[i]);
        }
    }

    function traderCount() external view returns (uint256) {
        return traders.length;
    }

    function tradedSymbol(uint256 index) external view returns (uint256) {
        return traded[index];
    }

    // ------------------------------------------------------------------ helpers

    function _trader(uint256 seed) internal view returns (address) {
        return traders[seed % traders.length];
    }

    function _symbol(uint256 seed) internal view returns (uint256) {
        return traded[seed % traded.length];
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _size(Kind kind, uint256 symbolId, uint256 seed) internal pure returns (uint256) {
        if (kind == Kind.Stock) return bound(seed, 1, 400);
        if (symbolId == 1) return bound(seed, 1, 150) * 100;
        return bound(seed, 1, 12);
    }

    function _collateral(address trader) internal view returns (uint256) {
        return VAULT.free(trader) + VAULT.locked(trader);
    }

    /// @dev An independent number drawn from one seed.
    function _pick(uint256 seed, uint256 index) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(seed, index)));
    }

    function _abs(int256 value) internal pure returns (uint256) {
        return value < 0 ? uint256(-value) : uint256(value);
    }

    function _order(address trader, uint256 symbolId, bool isBuy, uint256 size, uint256 price, uint256 marginBps)
        internal
        returns (Order memory)
    {
        return Order({
            trader: trader,
            symbolId: symbolId,
            isBuy: isBuy,
            size: size,
            worstPrice: price,
            marginBps: marginBps,
            reduceOnly: false,
            expiry: block.timestamp + 2,
            nonce: ++lastNonce,
            originId: bytes32("invariant")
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

    /// @dev Sends a fill with all three signatures. Returns whether it settled.
    function _settle(Order memory order, Fill memory fill) internal returns (bool) {
        bytes32 digest = SETTLEMENT.hashFill(fill);
        try SETTLEMENT.settle(
            order,
            _sign(keyOf[order.trader], SETTLEMENT.hashOrder(order)),
            fill,
            _sign(DESK_KEY, digest),
            _sign(RISK_KEY, digest)
        ) {
            return true;
        } catch {
            return false;
        }
    }

    /// @dev The margin rate that makes the whole position meet the rule after `size` more units.
    function _marginBpsFor(uint256 symbolId, address trader, bool isBuy, uint256 size, uint256 price, uint256 fx)
        internal
        view
        returns (uint256)
    {
        IDeskBook.Position memory p = SETTLEMENT.positionOf(trader, symbolId);
        uint256 held = _abs(p.size);
        uint256 notional = DeskMath.notional(size, price, fx);
        uint256 entry = DeskMath.averageEntry(isBuy, held, p.entryPrice, size, price);
        uint256 required = SETTLEMENT.requiredMargin(symbolId, isBuy, held + size, entry, p.notional + notional);
        if (required <= p.margin) return 0;
        return ((required - p.margin - 1) * BPS) / notional + 1;
    }

    function _opensAllowed(Terms memory t) internal view returns (bool) {
        return !t.paused && t.state == State.Open && (t.kind != Kind.Stock || t.daySession) && t.bandDay == t.today
            && t.fxDay == t.today && RECON.upToDate();
    }

    /// @dev Whether a side of a stock takes an opening at `price`: its count is complete, it is not the side
    /// that loses where the limit is four times as wide, and the scenario from that price is no more than
    /// a quarter of the limit worse than the prices the side was counted against.
    function _sideTakes(Terms memory t, uint256 symbolId, bool isLong, uint256 price) internal view returns (bool) {
        if (t.kind != Kind.Stock) return true;
        (, bool complete) = SETTLEMENT.sideOf(symbolId, isLong);
        if (!complete || (isLong ? t.wideDown : t.wideUp)) return false;
        (uint256 single, uint256 disaster) = LIMITS.scenarioFrom(symbolId, price, isLong);
        uint256 behind = isLong ? _beyond(t.countLow, single) : _beyond(single, t.countHigh);
        uint256 behindToo = isLong ? _beyond(t.disasterLow, disaster) : _beyond(disaster, t.disasterHigh);
        return behind <= t.quarterLimit && behindToo <= t.quarterLimit;
    }

    function _beyond(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : 0;
    }

    /// @dev What a side uses of its budget and of its second cap, with what locks hold.
    function _used(uint256 symbolId, bool isLong) internal view returns (uint256 first, uint256 second) {
        first = SETTLEMENT.budgetUsed(symbolId, isLong ? 0 : 1);
        (IDeskBook.Side memory side,) = SETTLEMENT.sideOf(symbolId, isLong);
        second = uint256(side.secondTotal) + side.lockedSecond;
    }

    /// @dev No fill and no lock takes a side over a cap, or further over one.
    function _checkCaps(Terms memory t, uint256 symbolId, bool isLong, uint256 firstBefore, uint256 secondBefore)
        internal
    {
        (uint256 first, uint256 second) = _used(symbolId, isLong);
        if (first > firstBefore && first > t.budget) budgetExceededAtEntry = true;
        if (second > secondBefore && second > t.secondBudget) secondCapExceededAtEntry = true;
    }

    /// @dev A price within a quarter of the limit of `center`, inside the band.
    function _near(Terms memory t, uint256 center, uint256 seed) internal pure returns (uint256) {
        uint256 low = center > t.quarterLimit ? center - t.quarterLimit : 0;
        uint256 high = center + t.quarterLimit;
        if (low < t.low) low = t.low;
        if (high > t.high) high = t.high;
        return low > high ? bound(seed, t.low, t.high) : bound(seed, low, high);
    }

    /// @dev The price of an opening: anywhere in the band, or for a stock mostly near the base its sides
    /// were counted from, where the contract takes one.
    function _openingPrice(Terms memory t, uint256 seed) internal pure returns (uint256) {
        if (t.kind != Kind.Stock || seed % 4 == 0) return bound(seed, t.low, t.high);
        return _near(t, t.countBase, seed);
    }

    // ------------------------------------------------------------------ orders that the desk hedges first

    /// @notice The desk locks a client's order before it hedges.
    function lockOrder(uint256 traderSeed, uint256 symbolSeed, bool isBuy, uint256 seed) external {
        LockPlan memory plan;
        plan.trader = _trader(traderSeed);
        plan.symbolId = _symbol(symbolSeed);
        plan.isBuy = isBuy;
        Terms memory t = LIMITS.terms(plan.symbolId);
        _planLock(plan, t, seed);

        Order memory order = _order(plan.trader, plan.symbolId, isBuy, plan.size, plan.worst, plan.marginBps);
        OrderLock memory orderLock = OrderLock(
            SETTLEMENT.hashOrder(order), plan.size, plan.best, plan.fx, block.timestamp, block.timestamp + 30
        );
        (uint256 usedBefore, uint256 secondBefore) = _used(plan.symbolId, isBuy);
        // A lock is held to its side's count at its own price, which is the desk's and where the market is.
        // The order's worst price is the client's: that end is counted, and not refused.
        bool taken = _sideTakes(t, plan.symbolId, isBuy, plan.best);
        // Nothing is added to a position while its request to close stands.
        bool requested = SETTLEMENT.positionOf(plan.trader, plan.symbolId).closeRequestedAt != 0;
        if (!_sendLock(order, orderLock)) return;
        done["orderLock"] += 1;
        pending[plan.trader][plan.symbolId] = Pending(order, orderLock);

        if (plan.reduces) return;
        if (!_opensAllowed(t) || !taken || requested) positionGrewWhenItMustNot = true;
        _checkCaps(t, plan.symbolId, isBuy, usedBefore, secondBefore);
    }

    /// @dev The range of the fill, from the order's worst price to the best the lock allows, and a margin
    /// rate that meets the rule at both ends.
    function _planLock(LockPlan memory plan, Terms memory t, uint256 seed) internal view {
        plan.worst = _openingPrice(t, _pick(seed, 0));
        plan.best = _openingPrice(t, _pick(seed, 4));
        if (plan.isBuy ? plan.best > plan.worst : plan.best < plan.worst) {
            (plan.worst, plan.best) = (plan.best, plan.worst);
        }
        // The currency pair's lock names its price as its rate.
        plan.fx = t.isCurrencyPair ? plan.best : bound(_pick(seed, 1), t.fxLow, t.fxHigh);
        plan.size = _size(t.kind, plan.symbolId, _pick(seed, 2));

        IDeskBook.Position memory before = SETTLEMENT.positionOf(plan.trader, plan.symbolId);
        plan.reduces = before.size != 0 && (before.size > 0) != plan.isBuy;
        if (plan.reduces) {
            plan.size = bound(plan.size, 1, _abs(before.size));
            return;
        }
        uint256 atWorst = _marginBpsFor(
            plan.symbolId, plan.trader, plan.isBuy, plan.size, plan.worst, t.isCurrencyPair ? plan.worst : plan.fx
        );
        uint256 atBest = _marginBpsFor(plan.symbolId, plan.trader, plan.isBuy, plan.size, plan.best, plan.fx);
        plan.marginBps = (atWorst > atBest ? atWorst : atBest) + bound(_pick(seed, 3), 0, 4000);
    }

    function _sendLock(Order memory order, OrderLock memory orderLock) internal returns (bool) {
        bytes32 digest = SETTLEMENT.hashOrderLock(orderLock);
        try SETTLEMENT.lock(
            order,
            _sign(keyOf[order.trader], SETTLEMENT.hashOrder(order)),
            orderLock,
            _sign(DESK_KEY, digest),
            _sign(RISK_KEY, digest)
        ) {
            return true;
        } catch {
            return false;
        }
    }

    /// @notice The fill of a locked order arrives after the hedge, or the lock is released without one.
    function settleLock(uint256 traderSeed, uint256 symbolSeed, uint256 seed) external {
        address trader = _trader(traderSeed);
        uint256 symbolId = _symbol(symbolSeed);
        Pending memory waiting = pending[trader][symbolId];
        IDeskBook.StandingLock memory standing = SETTLEMENT.lockOf(trader, symbolId);
        // A forced action, the hatch or a later order may have ended the lock.
        if (standing.lockHash == bytes32(0)) return;
        if (standing.lockHash != SETTLEMENT.hashOrderLock(waiting.orderLock)) return;

        if (_pick(seed, 0) % 4 == 0) {
            _release(trader, symbolId, standing);
            return;
        }
        Terms memory t = LIMITS.terms(symbolId);
        Fill memory fill = _fillUnder(waiting, t, seed);
        uint256 marginBefore = SETTLEMENT.positionOf(trader, symbolId).margin;
        if (!_sendLockedFill(waiting, fill)) {
            // Inside its lock, in time, inside the bands and without a pause, a locked fill must settle.
            bool inBands =
                fill.price >= t.low && fill.price <= t.high && fill.fxRate >= t.fxLow && fill.fxRate <= t.fxHigh;
            if (!t.paused && block.timestamp <= waiting.orderLock.deadline && inBands) lockedFillRefused = true;
            return;
        }
        done["lockedFill"] += 1;
        if (standing.opens) _checkAfterLockedOpening(waiting.order, marginBefore, standing.margin);
    }

    /// @dev A fill somewhere inside the lock: its size, its range of prices, its FX rate.
    function _fillUnder(Pending memory waiting, Terms memory t, uint256 seed) internal returns (Fill memory) {
        uint256 worst = waiting.order.worstPrice;
        uint256 best = waiting.orderLock.price;
        uint256 price = waiting.order.isBuy ? bound(_pick(seed, 1), best, worst) : bound(_pick(seed, 1), worst, best);
        uint256 size = bound(_pick(seed, 2), 1, waiting.orderLock.size);
        return _fill(waiting.orderLock.orderHash, price, size, t.isCurrencyPair ? price : waiting.orderLock.fxRate);
    }

    function _sendLockedFill(Pending memory waiting, Fill memory fill) internal returns (bool) {
        bytes32 digest = SETTLEMENT.hashFill(fill);
        try SETTLEMENT.settleLocked(
            waiting.order, waiting.orderLock, fill, _sign(DESK_KEY, digest), _sign(RISK_KEY, digest)
        ) {
            return true;
        } catch {
            return false;
        }
    }

    /// @dev Right after a locked fill that opened or increased it, a position carries the margin the rule
    /// asks for at that moment, or everything the lock held went into it.
    function _checkAfterLockedOpening(Order memory order, uint256 marginBefore, uint256 held) internal {
        IDeskBook.Position memory p = SETTLEMENT.positionOf(order.trader, order.symbolId);
        uint256 required =
            SETTLEMENT.requiredMargin(order.symbolId, order.isBuy, _abs(p.size), p.entryPrice, p.notional);
        if (p.margin < required && p.margin - marginBefore < held) lockedFillLeftMarginUnused = true;
    }

    /// @dev Anyone releases a lock whose time is over. Before that, the desk signer does.
    function _release(address trader, uint256 symbolId, IDeskBook.StandingLock memory standing) internal {
        if (block.timestamp > standing.deadline) {
            SETTLEMENT.releaseLock(trader, symbolId);
        } else {
            bytes32 digest = SETTLEMENT.hashLockRelease(standing.lockHash);
            SETTLEMENT.releaseLockEarly(trader, symbolId, _sign(DESK_KEY, digest));
        }
        done["lockRelease"] += 1;
    }

    // ------------------------------------------------------------------ what clients do

    /// @notice A client opens or increases a position, or reduces one if it is on the other side.
    function trade(uint256 traderSeed, uint256 symbolSeed, bool isBuy, uint256 seed) external {
        LockPlan memory plan;
        plan.trader = _trader(traderSeed);
        plan.symbolId = _symbol(symbolSeed);
        plan.isBuy = isBuy;
        Terms memory t = LIMITS.terms(plan.symbolId);
        IDeskBook.Position memory before = SETTLEMENT.positionOf(plan.trader, plan.symbolId);
        plan.reduces = before.size != 0 && (before.size > 0) != isBuy;
        plan.worst = plan.reduces ? bound(_pick(seed, 0), t.low, t.high) : _openingPrice(t, _pick(seed, 0));
        // The currency pair's price is its FX rate.
        plan.fx = t.isCurrencyPair ? plan.worst : bound(_pick(seed, 1), t.fxLow, t.fxHigh);
        plan.size = _size(t.kind, plan.symbolId, _pick(seed, 2));
        if (plan.reduces) {
            _reduce(plan.trader, plan.symbolId, t, before, plan.size, plan.worst, plan.fx);
            return;
        }
        plan.marginBps = _marginBpsFor(plan.symbolId, plan.trader, isBuy, plan.size, plan.worst, plan.fx)
            + bound(_pick(seed, 3), 0, 4000);
        _open(plan, t);
    }

    function _open(LockPlan memory plan, Terms memory t) internal {
        Order memory order = _order(plan.trader, plan.symbolId, plan.isBuy, plan.size, plan.worst, plan.marginBps);
        (uint256 usedBefore, uint256 secondBefore) = _used(plan.symbolId, plan.isBuy);
        bool taken = _sideTakes(t, plan.symbolId, plan.isBuy, plan.worst);
        bool requested = SETTLEMENT.positionOf(plan.trader, plan.symbolId).closeRequestedAt != 0;
        if (!_settle(order, _fill(SETTLEMENT.hashOrder(order), plan.worst, plan.size, plan.fx))) return;
        done["open"] += 1;

        if (!_opensAllowed(t) || !taken || requested) positionGrewWhenItMustNot = true;
        _checkAfterOpening(t, plan.trader, plan.symbolId, plan.isBuy);
        _checkCaps(t, plan.symbolId, plan.isBuy, usedBefore, secondBefore);
    }

    /// @dev Right after a fill that opened or increased it, a position carries the required margin, and a
    /// stock position's bankruptcy price is at the end of the band or beyond, at the lowest FX rate.
    function _checkAfterOpening(Terms memory t, address trader, uint256 symbolId, bool isBuy) internal {
        IDeskBook.Position memory p = SETTLEMENT.positionOf(trader, symbolId);
        uint256 size = _abs(p.size);
        if (p.margin < SETTLEMENT.requiredMargin(symbolId, isBuy, size, p.entryPrice, p.notional)) {
            underMarginedRightAfterOpening = true;
        }
        if (t.kind != Kind.Stock) return;
        uint256 bankruptcy = DeskMath.bankruptcyPrice(isBuy, size, p.entryPrice, p.margin, t.fxFloor);
        if (isBuy ? bankruptcy > t.low : bankruptcy < t.high) underMarginedRightAfterOpening = true;
        if (SETTLEMENT.isReducible(trader, symbolId, p.entryPrice, t.fxFloor)) underMarginedRightAfterOpening = true;
    }

    function _reduce(
        address trader,
        uint256 symbolId,
        Terms memory t,
        IDeskBook.Position memory before,
        uint256 size,
        uint256 price,
        uint256 fx
    ) internal {
        uint256 held = _abs(before.size);
        if (size > held) size = held;
        uint256 marginOfPart = size == held ? before.margin : (uint256(before.margin) * size) / held;
        uint256 collateral = _collateral(trader);

        Order memory order = _order(trader, symbolId, before.size < 0, size, price, 0);
        if (!_settle(order, _fill(SETTLEMENT.hashOrder(order), price, size, fx))) return;
        done["reduce"] += 1;
        if (t.state == State.Frozen || t.paused) positionGrewWhenItMustNot = true;
        // The loss of the closed part comes out of the margin of the closed part, and no more.
        if (_collateral(trader) + marginOfPart < collateral) clientLostMoreThanMargin = true;
        // What a client's own fill leaves of a position carries the least margin.
        IDeskBook.Position memory left = SETTLEMENT.positionOf(trader, symbolId);
        if (left.size != 0 && left.margin < t.minMargin) leftBelowLeastMargin = true;
    }

    function addMargin(uint256 traderSeed, uint256 symbolSeed, uint256 amount) external {
        address trader = _trader(traderSeed);
        uint256 symbolId = _symbol(symbolSeed);
        amount = bound(amount, 1, 2000e6);
        vm.prank(trader);
        try SETTLEMENT.addMargin(symbolId, amount) {
            done["addMargin"] += 1;
        } catch {}
    }

    function deposit(uint256 traderSeed, uint256 amount) external {
        address trader = _trader(traderSeed);
        uint256 wallet = TOKEN.balanceOf(trader);
        if (wallet == 0) return;
        amount = bound(amount, 1, wallet);
        vm.startPrank(trader);
        TOKEN.approve(address(VAULT), amount);
        VAULT.deposit(amount);
        vm.stopPrank();
        deposited[trader] += amount;
        done["deposit"] += 1;
    }

    function requestWithdraw(uint256 traderSeed, uint256 amount) external {
        address trader = _trader(traderSeed);
        vm.prank(trader);
        VAULT.requestWithdraw(bound(amount, 1, 60_000e6));
    }

    function executeWithdraw(uint256 traderSeed) external {
        address trader = _trader(traderSeed);
        uint256 free = VAULT.free(trader);
        uint256 wallet = TOKEN.balanceOf(trader);
        try VAULT.executeWithdraw(trader) {
            done["withdraw"] += 1;
            // What left the vault arrived in the wallet, and it was free collateral.
            uint256 paid = TOKEN.balanceOf(trader) - wallet;
            if (paid > free || VAULT.free(trader) != free - paid) clientLostMoreThanMargin = true;
            received[trader] += paid;
        } catch {}
    }

    /// @notice A client asks the desk to close a position, or takes the request back.
    function requestClose(uint256 traderSeed, uint256 symbolSeed, bool takeBack) external {
        address trader = _trader(traderSeed);
        uint256 symbolId = _symbol(symbolSeed);
        vm.prank(trader);
        if (takeBack) {
            try SETTLEMENT.cancelCloseRequest(symbolId) {} catch {}
        } else {
            try SETTLEMENT.requestClose(symbolId) {
                done["requestClose"] += 1;
            } catch {}
        }
    }

    /// @notice The desk answers a request to close: a fill of its own, with a hedge and no fee.
    function closeOnRequest(uint256 traderSeed, uint256 symbolSeed, uint256 seed) external {
        address trader = _trader(traderSeed);
        uint256 symbolId = _symbol(symbolSeed);
        IDeskBook.Position memory before = SETTLEMENT.positionOf(trader, symbolId);
        if (before.size == 0) return;
        Terms memory t = LIMITS.terms(symbolId);
        uint256 price = bound(_pick(seed, 0), t.low, t.high);
        uint256 fx = t.isCurrencyPair ? price : bound(_pick(seed, 1), t.fxLow, t.fxHigh);
        uint256 size = bound(_pick(seed, 2), 1, _abs(before.size));
        (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig) =
            _forced(SETTLEMENT.CLOSE_ON_REQUEST(), trader, symbolId, price, size, fx);
        uint256 collateral = _collateral(trader);
        bool covered = _covered(before, trader, symbolId, 2, size, price, fx);
        try SETTLEMENT.closeOnRequest(trader, symbolId, nonce, fill, deskSig, riskSig) {
            done["closeOnRequest"] += 1;
            if (covered) done["lockedCloseOnRequest"] += 1;
            // Nothing is closed that its owner did not ask to have closed: a request stands, or one stood in
            // the second in which the fill was issued, or the desk locked the close while one stood.
            if (before.closeRequestedAt == 0 && fill.issuedAt > before.closeTakenBackAt && !covered) {
                positionGrewWhenItMustNot = true;
            }
            if (_collateral(trader) + before.margin < collateral) clientLostMoreThanMargin = true;
        } catch {
            // A close under its lock settles, and a profit it pays was held against the hour's ceiling.
            if (covered && !t.paused) lockedReductionRefused = true;
        }
    }

    /// @notice The desk locks a close on request before it closes its hedge for it.
    function lockCloseOnRequest(uint256 traderSeed, uint256 symbolSeed, uint256 seed) external {
        address trader = _trader(traderSeed);
        uint256 symbolId = _symbol(symbolSeed);
        IDeskBook.Position memory before = SETTLEMENT.positionOf(trader, symbolId);
        if (before.size == 0) return;
        Terms memory t = LIMITS.terms(symbolId);
        uint256 price = bound(_pick(seed, 0), t.low, t.high);
        uint256 fx = t.isCurrencyPair ? price : bound(_pick(seed, 1), t.fxLow, t.fxHigh);
        uint256 size = bound(_pick(seed, 2), 1, _abs(before.size));
        (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig) =
            _forced(SETTLEMENT.LOCK_CLOSE_ON_REQUEST(), trader, symbolId, price, size, fx);
        try SETTLEMENT.lockCloseOnRequest(trader, symbolId, nonce, fill, deskSig, riskSig) {
            done["lockCloseOnRequest"] += 1;
            lockedAt[trader][symbolId] = LockedAt(price, fx);
            // Only a close that its owner asked for is locked.
            if (before.closeRequestedAt == 0) positionGrewWhenItMustNot = true;
        } catch {}
    }

    /// @notice A client leaves through the escape hatch. It only opens while the heartbeat is lost.
    function escape(uint256 traderSeed, uint256 symbolSeed) external {
        address trader = _trader(traderSeed);
        uint256 symbolId = _symbol(symbolSeed);
        IDeskBook.Position memory before = SETTLEMENT.positionOf(trader, symbolId);
        uint256 collateral = _collateral(trader);
        uint256 deskCapital = VAULT.deskCapital();
        uint256 insurance = VAULT.insuranceFund();
        bool alive = RECON.alive();
        // With statements coming, the hatch is open only for a position whose owner asked two simulated days
        // before the last statement, and for profit that a withdrawal was refused two such days ago.
        bool asked = before.closeRequestedAt != 0
            && RECON.lastAttestedAt() >= uint256(before.closeRequestedAt) + 2 * LIMITS.DAY_SECONDS();
        (uint128 heldAmount, uint64 heldSince) = VAULT.held(trader);
        bool heldLongEnough = heldAmount != 0 && block.timestamp >= uint256(heldSince) + VAULT.HOLD_LIMIT();
        uint256 wallet = TOKEN.balanceOf(trader);
        vm.prank(trader);
        try SETTLEMENT.escapeClose(symbolId) {
            done["escapeClose"] += 1;
            if (alive && !asked) hatchOpenedTooEarly = true;
            if (_collateral(trader) + before.margin < collateral) clientLostMoreThanMargin = true;
            // The hatch gives back margin and nothing else: no profit, and no bad debt at a mark.
            bool paid = _collateral(trader) > collateral || VAULT.deskCapital() < deskCapital
                || VAULT.insuranceFund() != insurance;
            if (paid) escapeTookFromTheDesk = true;
        } catch {}
        vm.prank(trader);
        try VAULT.escapeWithdraw() {
            done["escapeWithdraw"] += 1;
            if (alive && !heldLongEnough) hatchOpenedTooEarly = true;
            received[trader] += TOKEN.balanceOf(trader) - wallet;
        } catch {}
    }

    // ------------------------------------------------------------------ what the desk and the risk kernel do

    function _forced(uint8 action, address account, uint256 symbolId, uint256 price, uint256 size, uint256 fx)
        internal
        returns (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig)
    {
        nonce = ++lastNonce;
        fill = _fill(SETTLEMENT.hashForced(action, account, symbolId, nonce), price, size, fx);
        bytes32 digest = SETTLEMENT.hashFill(fill);
        deskSig = _sign(DESK_KEY, digest);
        riskSig = _sign(RISK_KEY, digest);
    }

    /// @dev A reduction by force as a seed gives it: the lock of a reduction and the reduction that follows it
    /// with the same seed name the same price, rate and size.
    struct ReductionPlan {
        address trader;
        uint256 symbolId;
        uint256 price;
        uint256 fx;
        uint256 size;
        // Whether the position is under-margined there, whether a lock of the desk's stands that covers the
        // fill, and whether the desk is paused.
        bool reducible;
        bool locked;
        bool paused;
    }

    /// @dev Whether a reduction lock of `kind` that stands covers a fill of this size, price and rate.
    function _covered(
        IDeskBook.Position memory before,
        address trader,
        uint256 symbolId,
        uint8 kind,
        uint256 size,
        uint256 price,
        uint256 fx
    ) internal view returns (bool) {
        if (before.reduceUntil == 0 || before.lockedFor != kind) return false;
        if (block.timestamp > before.reduceUntil || size > before.reduceUnits) return false;
        LockedAt memory at = lockedAt[trader][symbolId];
        bool priceIn = before.size > 0 ? price <= at.price : price >= at.price;
        return priceIn && (LIMITS.terms(symbolId).isCurrencyPair || fx == at.fx);
    }

    function _planReduction(uint256 traderSeed, uint256 symbolSeed, uint256 seed)
        internal
        view
        returns (ReductionPlan memory plan, IDeskBook.Position memory before)
    {
        plan.trader = _trader(traderSeed);
        plan.symbolId = _symbol(symbolSeed);
        before = SETTLEMENT.positionOf(plan.trader, plan.symbolId);
        if (before.size == 0) return (plan, before);
        Terms memory t = LIMITS.terms(plan.symbolId);
        plan.price = bound(_pick(seed, 0), t.low, t.high);
        plan.fx = t.isCurrencyPair ? plan.price : bound(_pick(seed, 1), t.fxLow, t.fxHigh);
        plan.size = bound(_pick(seed, 2), 1, _abs(before.size));
        plan.reducible = SETTLEMENT.isReducible(plan.trader, plan.symbolId, plan.price, plan.fx);
        plan.locked = _covered(before, plan.trader, plan.symbolId, 0, plan.size, plan.price, plan.fx);
        plan.paused = t.paused;
    }

    /// @notice The desk locks a reduction by force before it closes its hedge for it.
    function lockReduction(uint256 traderSeed, uint256 symbolSeed, uint256 seed) external {
        (ReductionPlan memory plan, IDeskBook.Position memory before) = _planReduction(traderSeed, symbolSeed, seed);
        if (before.size == 0) return;
        (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig) =
            _forced(SETTLEMENT.LOCK_REDUCTION(), plan.trader, plan.symbolId, plan.price, plan.size, plan.fx);
        try SETTLEMENT.lockReduction(plan.trader, plan.symbolId, nonce, fill, deskSig, riskSig) {
            done["lockReduction"] += 1;
            lockedAt[plan.trader][plan.symbolId] = LockedAt(plan.price, plan.fx);
            // Only the reduction of an under-margined position is locked.
            if (!plan.reducible) positionGrewWhenItMustNot = true;
        } catch {}
    }

    function forceReduce(uint256 traderSeed, uint256 symbolSeed, uint256 seed) external {
        (ReductionPlan memory plan, IDeskBook.Position memory before) = _planReduction(traderSeed, symbolSeed, seed);
        if (before.size == 0) return;
        uint256 collateral = _collateral(plan.trader);

        if (!_sendForceReduce(plan.trader, plan.symbolId, plan.price, plan.size, plan.fx)) {
            // The property the lock of a reduction is for: it settles, whatever margin came in between, and a
            // profit it pays was held against the hour's ceiling when it was locked.
            if (plan.locked && !plan.paused) lockedReductionRefused = true;
            return;
        }
        done["forceReduce"] += 1;
        if (plan.locked) done["lockedReduction"] += 1;
        // Only an under-margined position may be reduced, or one whose reduction was locked while it was, and
        // it costs the client no more than its margin.
        if (!plan.reducible && !plan.locked) positionGrewWhenItMustNot = true;
        if (_collateral(plan.trader) + before.margin < collateral) clientLostMoreThanMargin = true;
    }

    function _sendForceReduce(address trader, uint256 symbolId, uint256 price, uint256 size, uint256 fx)
        internal
        returns (bool)
    {
        (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig) =
            _forced(SETTLEMENT.FORCE_REDUCE(), trader, symbolId, price, size, fx);
        try SETTLEMENT.forceReduce(trader, symbolId, nonce, fill, deskSig, riskSig) {
            return true;
        } catch {
            return false;
        }
    }

    /// @notice The desk takes over the first position it finds that a limit lock has wiped out.
    function takeOver(uint256 seed) external {
        for (uint256 i = 0; i < traders.length; ++i) {
            address trader = _trader((seed % traders.length) + i);
            for (uint256 symbolId = 3; symbolId <= 4; ++symbolId) {
                if (_tryTakeOver(trader, symbolId, seed)) return;
            }
        }
    }

    function _tryTakeOver(address trader, uint256 symbolId, uint256 seed) internal returns (bool) {
        IDeskBook.Position memory before = SETTLEMENT.positionOf(trader, symbolId);
        if (before.size == 0) return false;
        Terms memory t = LIMITS.terms(symbolId);
        uint256 collateral = _collateral(trader);

        bool taken = _sendTakeOver(
            trader, symbolId, before.size > 0 ? t.low : t.high, _abs(before.size), bound(seed, t.fxLow, t.fxHigh)
        );
        if (!taken) return false;
        done["takeOver"] += 1;
        if (t.state != State.Frozen || t.lock == Lock.None) positionGrewWhenItMustNot = true;
        // The client loses the margin, exactly, and nothing else.
        if (_collateral(trader) + before.margin != collateral) clientLostMoreThanMargin = true;
        return true;
    }

    function _sendTakeOver(address trader, uint256 symbolId, uint256 price, uint256 size, uint256 fx)
        internal
        returns (bool)
    {
        (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig) =
            _forced(SETTLEMENT.TAKE_OVER(), trader, symbolId, price, size, fx);
        try SETTLEMENT.takeOver(trader, symbolId, nonce, fill, deskSig, riskSig) {
            return true;
        } catch {
            return false;
        }
    }

    function settleTakeover(uint256 symbolSeed, bool isLong, uint256 seed) external {
        uint256 symbolId = _symbol(symbolSeed);
        uint256 held = SETTLEMENT.takeoverBookOf(symbolId, isLong).size;
        if (held == 0) return;
        Terms memory t = LIMITS.terms(symbolId);
        (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig) = _forced(
            isLong ? SETTLEMENT.SETTLE_TAKEOVER_LONG() : SETTLEMENT.SETTLE_TAKEOVER_SHORT(),
            address(0),
            symbolId,
            bound(_pick(seed, 0), t.low, t.high),
            bound(_pick(seed, 1), 1, held),
            bound(_pick(seed, 2), t.fxLow, t.fxHigh)
        );
        try SETTLEMENT.settleTakeover(symbolId, isLong, nonce, fill, deskSig, riskSig) {
            done["settleTakeover"] += 1;
        } catch {}
    }

    /// @notice The risk kernel names the price of the moment: the sides that the scenario from it is worse
    /// for are due to be counted again. Half of the time it has them counted at once.
    function step(uint256 symbolSeed, uint256 priceSeed) external {
        uint256 symbolId = _symbol(symbolSeed);
        Terms memory t = LIMITS.terms(symbolId);
        if (t.bandDay != t.today) return;
        vm.prank(RISK);
        LIMITS.markStep(symbolId, bound(priceSeed, t.low, t.high));
        done["step"] += 1;
        if (priceSeed % 2 == 0) _recountAfter(symbolId);
    }

    /// @notice Somebody has positions of one side counted: all of them most of the time, some of them
    /// otherwise, which leaves the side closed to opening.
    function recount(uint256 symbolSeed, bool isLong, uint256 seed) external {
        _recount(_symbol(symbolSeed), isLong, seed % 4 == 0 ? seed : type(uint256).max);
    }

    function _recount(uint256 symbolId, bool isLong, uint256 mask) internal {
        address[] memory accounts = new address[](traders.length);
        uint256 picked = 0;
        for (uint256 i = 0; i < traders.length; ++i) {
            if ((mask >> i) & 1 == 1) accounts[picked++] = traders[i];
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        assembly ("memory-safe") {
            mstore(accounts, picked)
        }
        SETTLEMENT.recount(symbolId, isLong, accounts);
        done["recount"] += 1;
    }

    function _recountEverything(uint256 mask) internal {
        for (uint256 i = 0; i < traded.length; ++i) {
            _recount(traded[i], true, mask);
            _recount(traded[i], false, mask);
        }
    }

    /// @dev The count that follows a new base of one symbol. A new rate of the currency pair is a count of
    /// every stock.
    function _recountAfter(uint256 symbolId) internal {
        if (symbolId == 1) {
            _recountEverything(type(uint256).max);
            return;
        }
        _recount(symbolId, true, type(uint256).max);
        _recount(symbolId, false, type(uint256).max);
    }

    /// @dev A reduction for the budget as a seed gives it: its lock and the reduction that follows it with
    /// the same seed name the same price, rate and size.
    struct BudgetPlan {
        address trader;
        uint256 symbolId;
        uint256 price;
        uint256 fx;
        uint256 size;
        // Whether the contract may take it by its own rule, whether a lock of the desk's for the budget
        // stands that covers the size, whether the price is near the one the count was made from, whether
        // the fill would pay its client a profit, and whether the desk is paused.
        bool due;
        bool locked;
        bool near;
        bool paused;
    }

    function _planBudgetReduction(uint256 traderSeed, uint256 symbolSeed, uint256 seed)
        internal
        returns (BudgetPlan memory plan, IDeskBook.Position memory before)
    {
        plan.trader = _trader(traderSeed);
        plan.symbolId = _symbol(symbolSeed);
        before = SETTLEMENT.positionOf(plan.trader, plan.symbolId);
        if (before.size == 0) return (plan, before);
        // The risk kernel has the side counted first, most of the time.
        if (seed % 3 != 0) _recount(plan.symbolId, before.size > 0, type(uint256).max);
        Terms memory t = LIMITS.terms(plan.symbolId);
        // Near the price the risk signer last named most of the time, anywhere in the band otherwise.
        plan.price = seed % 4 == 0 ? bound(_pick(seed, 0), t.low, t.high) : _near(t, t.countClose, _pick(seed, 0));
        plan.fx = t.isCurrencyPair ? plan.price : bound(_pick(seed, 1), t.fxLow, t.fxHigh);
        plan.size = _budgetCut(plan.symbolId, before, _pick(seed, 2));
        plan.due = _budgetReductionDue(t, plan.symbolId, before, plan.size, plan.price);
        plan.locked = _covered(before, plan.trader, plan.symbolId, 1, plan.size, plan.price, plan.fx);
        plan.near = _beyond(plan.price, t.countClose) + _beyond(t.countClose, plan.price) <= t.quarterLimit;
        plan.paused = t.paused;
    }

    /// @notice The desk locks a reduction for the budget before it closes its hedge for it.
    function lockBudgetReduction(uint256 traderSeed, uint256 symbolSeed, uint256 seed) external {
        (BudgetPlan memory plan, IDeskBook.Position memory before) = _planBudgetReduction(traderSeed, symbolSeed, seed);
        if (before.size == 0) return;
        (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig) =
            _forced(SETTLEMENT.LOCK_BUDGET_REDUCTION(), plan.trader, plan.symbolId, plan.price, plan.size, plan.fx);
        try SETTLEMENT.lockBudgetReduction(plan.trader, plan.symbolId, nonce, fill, deskSig, riskSig) {
            done["lockBudgetReduction"] += 1;
            lockedAt[plan.trader][plan.symbolId] = LockedAt(plan.price, plan.fx);
            // Only a reduction that the contract would take is locked.
            if (!plan.due) budgetReductionOutOfBounds = true;
        } catch {}
    }

    /// @notice The desk reduces a position because its side stands over its budget.
    function reduceForBudget(uint256 traderSeed, uint256 symbolSeed, uint256 seed) external {
        (BudgetPlan memory plan, IDeskBook.Position memory before) = _planBudgetReduction(traderSeed, symbolSeed, seed);
        if (before.size == 0) return;
        uint256 floor = _collateral(plan.trader) - _marginOfPart(before, plan.size);
        if (!_sendBudgetReduction(plan)) {
            // The property the lock is for: under it the reduction settles, whatever margin came in between,
            // at a price near the count's, and a profit it pays was held against the hour's ceiling.
            if (plan.locked && plan.near && !plan.paused) lockedReductionRefused = true;
            return;
        }
        done["reduceForBudget"] += 1;
        if (plan.locked) done["lockedBudgetReduction"] += 1;
        // Only what the contract's rule calls for is taken, or what was locked while it did.
        if (!plan.due && !(plan.locked && plan.near)) budgetReductionOutOfBounds = true;
        // It costs the client no fee, and no more than the margin of the part that was closed.
        if (_collateral(plan.trader) < floor) clientLostMoreThanMargin = true;
    }

    /// @dev The size of a reduction for the budget: the position's share half of the time, and any part of
    /// the position otherwise, which is more than its share most of the time.
    function _budgetCut(uint256 symbolId, IDeskBook.Position memory p, uint256 seed) internal view returns (uint256) {
        (IDeskBook.Side memory side,) = SETTLEMENT.sideOf(symbolId, p.size > 0);
        uint256 share = (_abs(p.size) * side.giveUpBps + BPS - 1) / BPS;
        return seed % 2 == 0 && share != 0 ? share : bound(seed, 1, _abs(p.size));
    }

    function _marginOfPart(IDeskBook.Position memory p, uint256 size) internal pure returns (uint256) {
        uint256 held = _abs(p.size);
        return size == held ? p.margin : (uint256(p.margin) * size) / held;
    }

    function _sendBudgetReduction(BudgetPlan memory plan) internal returns (bool) {
        (uint256 nonce, Fill memory fill, bytes memory deskSig, bytes memory riskSig) =
            _forced(SETTLEMENT.REDUCE_FOR_BUDGET(), plan.trader, plan.symbolId, plan.price, plan.size, plan.fx);
        try SETTLEMENT.reduceForBudget(plan.trader, plan.symbolId, nonce, fill, deskSig, riskSig) {
            return true;
        } catch {
            return false;
        }
    }

    /// @dev Whether the contract may take a reduction for the budget: the side was held against its caps in
    /// the count of the moment and stands over one, the desk's own book on it is empty, the position was not
    /// reduced in this count, the size is no more than its share, and the price is near the one the risk
    /// signer last named.
    function _budgetReductionDue(
        Terms memory t,
        uint256 symbolId,
        IDeskBook.Position memory p,
        uint256 size,
        uint256 price
    ) internal view returns (bool) {
        bool isLong = p.size > 0;
        (IDeskBook.Side memory side, bool complete) = SETTLEMENT.sideOf(symbolId, isLong);
        bool stock = t.kind == Kind.Stock;
        if (stock ? !complete : side.since != t.countNumber) return false;
        if (stock && SETTLEMENT.takeoverBookOf(symbolId, isLong).size != 0) return false;
        (uint256 first, uint256 second) = _used(symbolId, isLong);
        if (first <= t.budget && (!stock || second <= t.secondBudget)) return false;
        if (p.budgetReduced && (stock || p.countNumber == t.countNumber)) return false;
        if (size > (_abs(p.size) * side.giveUpBps + BPS - 1) / BPS) return false;
        return _beyond(price, t.countClose) + _beyond(t.countClose, price) <= t.quarterLimit;
    }

    /// @notice The capital falls to a tenth or less, and every budget with it: sides stand over that stood
    /// inside.
    function shrinkCapital(uint256 seed) external {
        uint256 capital = bound(seed, CAPITAL_AT_START / 50, CAPITAL_AT_START / 10);
        if (capital >= LIMITS.capital()) return;
        vm.prank(RISK);
        LIMITS.tightenLimit(DeskLimits.Limit.Capital, 0, capital);
        done["shrink"] += 1;
        if (seed % 4 != 0) _recountEverything(type(uint256).max);
    }

    /// @notice The admin sets the capital back. In the tests the timelock's delay is taken as served.
    function restoreCapital() external {
        vm.prank(TIMELOCK);
        LIMITS.setLimit(DeskLimits.Limit.Capital, 0, CAPITAL_AT_START);
    }

    function chargeInterest(uint256 traderSeed, uint256 symbolSeed, int256 amount) external {
        address trader = _trader(traderSeed);
        uint256 symbolId = _symbol(symbolSeed);
        IDeskBook.Position memory before = SETTLEMENT.positionOf(trader, symbolId);
        if (before.size == 0) return;
        int256 most = int256((uint256(before.notional) * LIMITS.maxInterestBps()) / BPS);
        IDeskBook.InterestItem[] memory items = new IDeskBook.InterestItem[](1);
        items[0] = IDeskBook.InterestItem(trader, symbolId, bound(amount, -most, most));
        uint256 day = LIMITS.currentDay();
        bytes32 digest = SETTLEMENT.hashInterest(day, items);
        uint256 collateral = _collateral(trader);
        try SETTLEMENT.chargeInterest(day, items, _sign(DESK_KEY, digest), _sign(RISK_KEY, digest)) {
            done["interest"] += 1;
            if (_collateral(trader) + uint256(most) < collateral) clientLostMoreThanMargin = true;
        } catch {}
    }

    /// @notice A new simulated day: every symbol is rolled from a close inside its band, sometimes at a
    /// limit, and the day before is attested, most of the time.
    function nextDay(uint256 seed, bool skipAttestation) external {
        uint256 day = LIMITS.currentDay() + 1;
        vm.warp(LIMITS.EPOCH() + day * DAY + (seed % 600));
        DeskLimits.DayRoll[] memory rolls = new DeskLimits.DayRoll[](SYMBOLS);
        for (uint256 i = 0; i < SYMBOLS; ++i) {
            DeskLimits.SymbolDay memory d = LIMITS.symbolOf(i + 1).day;
            uint256 pick = uint256(keccak256(abi.encode(seed, i)));
            uint256 close = bound(pick, d.low, d.high);
            if (pick % 5 == 0 || closeAtLimit[i + 1] == 1) close = d.high;
            if (pick % 5 == 1 || closeAtLimit[i + 1] == 2) close = d.low;
            // A lock lasts one more day half of the time.
            if (pick % 2 == 0) closeAtLimit[i + 1] = 0;
            // A stock above 60,000 yen could leave the limit table within two limit days.
            if (i >= 2 && close >= 60_000e4) close = d.low;
            // After a stock's close the roll is held to the base that was announced.
            if (d.nextIsFinal) close = d.nextBase;
            rolls[i] = DeskLimits.DayRoll(i + 1, close, 0);
        }
        vm.prank(RISK);
        LIMITS.rollDay(day, rolls);
        done["roll"] += 1;

        if (seed % 3 == 0) _widenALimit(seed);
        if (!skipAttestation || seed % 4 != 0) _attest(day - 1);
        // The risk kernel has every side counted right behind the roll, most of the time.
        if (seed % 5 != 1) _recountEverything(type(uint256).max);
    }

    function _widenALimit(uint256 seed) internal {
        uint256 symbolId = _symbol(seed) < 3 ? 3 : _symbol(seed);
        DeskLimits.SymbolDay memory d = LIMITS.symbolOf(symbolId).day;
        if (d.upStreak < 2 && d.downStreak < 2) return;
        vm.prank(RISK);
        LIMITS.setExpandedLimit(symbolId, d.upStreak >= 2);
        done["widen"] += 1;
    }

    function _attest(uint256 day) internal {
        if (attestedOnce && day <= lastAttestedDay) return;
        ReconAttestor.SymbolReport[] memory reports = new ReconAttestor.SymbolReport[](SYMBOLS);
        for (uint256 i = 0; i < SYMBOLS; ++i) {
            // The statement of a day says what the clients held when that day ended.
            int256 net = SETTLEMENT.clientNetAtEndOf(i + 1, day);
            reports[i] =
                ReconAttestor.SymbolReport(i + 1, net, net, 0, 0, 0, LIMITS.symbolOf(i + 1).day.base, Lock.None);
        }
        uint256 capital = LIMITS.capital();
        vm.prank(ATTESTOR);
        RECON.attest(day, capital, reports, bytes32(day));
        attestedOnce = true;
        lastAttestedDay = day;
        done["attest"] += 1;
    }

    /// @notice Time passes inside the day, into the night session and sometimes past the day's end.
    function wait(uint256 secondsSeed) external {
        vm.warp(block.timestamp + bound(secondsSeed, 1, 700));
    }

    /// @notice The operator goes silent: time passes until the heartbeat is lost. The escape hatch opens,
    /// and stays open until the next attestation.
    function goSilent() external {
        uint256 lostAt = RECON.lastAttestedAt() + RECON.HEARTBEAT_TIMEOUT() + 1;
        // Time only moves forward.
        if (lostAt > block.timestamp) vm.warp(lostAt);
        done["silence"] += 1;
    }

    function announce(uint256 symbolSeed, uint256 priceSeed) external {
        uint256 symbolId = _symbol(symbolSeed);
        Terms memory t = LIMITS.terms(symbolId);
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(symbolId, bound(priceSeed, t.low, t.high), 0);
        if (symbolId > 2 && items[0].provisionalClose >= 60_000e4) return;
        vm.prank(RISK);
        try LIMITS.announceNextBand(items) {
            done["announce"] += 1;
            if (priceSeed % 3 != 0) _recountAfter(symbolId);
        } catch {}
    }

    /// @notice A stock locks at one of its limits: the risk kernel freezes it there, and the next roll
    /// finds it closed at that limit.
    function lockAtLimit(uint256 symbolSeed, bool upSide) external {
        uint256 symbolId = 3 + (symbolSeed % 2);
        closeAtLimit[symbolId] = upSide ? 1 : 2;
        vm.prank(RISK);
        LIMITS.tightenState(symbolId, State.Frozen, upSide ? Lock.Up : Lock.Down);
        done["lock"] += 1;
    }

    function tighten(uint256 symbolSeed, uint256 stateSeed, uint256 lockSeed) external {
        uint256 symbolId = _symbol(symbolSeed);
        State state = State(bound(stateSeed, 1, 2));
        Lock lock = state == State.Frozen && symbolId > 2 ? Lock(lockSeed % 3) : Lock.None;
        vm.prank(RISK);
        try LIMITS.tightenState(symbolId, state, lock) {
            done["tighten"] += 1;
        } catch {}
    }

    /// @notice The admin reopens a symbol. In the tests the timelock's delay is taken as served.
    function reopen(uint256 symbolSeed) external {
        vm.prank(TIMELOCK);
        LIMITS.setState(_symbol(symbolSeed), State.Open, Lock.None);
    }

    // ------------------------------------------------------------------ what must be refused

    /// @notice A fill at a price or an FX rate outside the band, with every signature in place.
    function fillOutsideBand(uint256 traderSeed, uint256 symbolSeed, bool isBuy, uint256 seed) external {
        uint256 symbolId = _symbol(symbolSeed);
        Terms memory t = LIMITS.terms(symbolId);
        (uint256 price, uint256 fx) = _outside(t, seed);
        Order memory order =
            _order(_trader(traderSeed), symbolId, isBuy, _size(t.kind, symbolId, _pick(seed, 2)), price, 9000);
        if (_settle(order, _fill(SETTLEMENT.hashOrder(order), price, order.size, fx))) fillOutsideBandSettled = true;
    }

    /// @dev A price and an FX rate of which exactly one is outside its band.
    function _outside(Terms memory t, uint256 seed) internal pure returns (uint256 price, uint256 fx) {
        price = t.low + (t.high - t.low) / 2;
        fx = t.fxLow + (t.fxHigh - t.fxLow) / 2;
        uint256 beyond = bound(_pick(seed, 0), 1, t.low / 2);
        uint256 which = _pick(seed, 1) % 4;
        if (which == 0) price = t.high + beyond;
        else if (which == 1) price = t.low - beyond;
        else if (which == 2) fx = t.fxHigh + bound(beyond, 1, 1000);
        else fx = t.fxLow - bound(beyond, 1, 1000);
    }

    /// @notice A good fill with one of the three signatures missing, doubled, or from the wrong key.
    function fillWithoutThreeSignatures(uint256 traderSeed, uint256 symbolSeed, uint256 seed) external {
        uint256 symbolId = _symbol(symbolSeed);
        Terms memory t = LIMITS.terms(symbolId);
        uint256 price = t.low + (t.high - t.low) / 2;
        Order memory order = _order(
            _trader(traderSeed), symbolId, _pick(seed, 0) % 2 == 0, _size(t.kind, symbolId, _pick(seed, 1)), price, 9000
        );
        Fill memory fill = _fill(SETTLEMENT.hashOrder(order), price, order.size, t.fxLow + (t.fxHigh - t.fxLow) / 2);
        bytes[3] memory signatures =
            _flawedSignatures(order, fill, _trader((traderSeed % traders.length) + 1), _pick(seed, 2) % 6);

        try SETTLEMENT.settle(order, signatures[0], fill, signatures[1], signatures[2]) {
            fillWithoutThreeSignaturesSettled = true;
        } catch {}
    }

    /// @dev The client's, the desk's and the risk kernel's signatures, with one of them wrong.
    function _flawedSignatures(Order memory order, Fill memory fill, address someoneElse, uint256 flaw)
        internal
        view
        returns (bytes[3] memory signatures)
    {
        bytes32 orderHash = SETTLEMENT.hashOrder(order);
        bytes32 digest = SETTLEMENT.hashFill(fill);
        signatures[0] = _sign(keyOf[order.trader], orderHash);
        signatures[1] = _sign(DESK_KEY, digest);
        signatures[2] = _sign(RISK_KEY, digest);
        if (flaw == 0) signatures[2] = signatures[1];
        else if (flaw == 1) signatures[1] = signatures[2];
        else if (flaw == 2) signatures[2] = "";
        else if (flaw == 3) signatures[1] = _sign(keyOf[order.trader], digest);
        else if (flaw == 4 && someoneElse != order.trader) signatures[0] = _sign(keyOf[someoneElse], orderHash);
        else signatures[0] = signatures[1];
    }
}
