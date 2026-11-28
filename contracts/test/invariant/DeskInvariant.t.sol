// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../../src/DeskBook.sol";
import {DeskLimits} from "../../src/DeskLimits.sol";
import {DeskMath} from "../../src/DeskMath.sol";
import {DeskSettlement} from "../../src/DeskSettlement.sol";
import {Kind, Terms} from "../../src/DeskTypes.sol";
import {DeskFixture} from "../DeskFixture.sol";
import {DeskHandler} from "./DeskHandler.sol";

/// @notice What holds after any sequence of trades, forced actions, day rolls, state changes and attacks.
contract DeskInvariantTest is DeskFixture {
    uint256 internal constant TRADERS = 6;
    uint256 internal constant TRADED = 4;

    /// @dev The places on one side of a stock, set low so that six clients reach them.
    uint256 internal constant PLACES = 4;

    DeskHandler internal handler;
    address[] internal clients;
    uint256 internal tokensAtStart;

    /// @dev What the positions, the locks and the takeover book of one side of a symbol add up to.
    struct SideSums {
        uint256 positions;
        uint256 counted;
        uint256 usage;
        uint256 second;
        uint256 lockedFirst;
        uint256 lockedSecond;
        uint256 lockedSlots;
        uint256 weight;
    }

    function setUp() public override {
        super.setUp();
        vm.startPrank(address(timelock));
        limits.setLimit(DeskLimits.Limit.SidePositions, 0, PLACES);
        limits.setLimit(DeskLimits.Limit.MinMargin, 0, 20 * USD);
        vm.stopPrank();
        uint256[] memory keys = new uint256[](TRADERS);
        for (uint256 i = 0; i < TRADERS; ++i) {
            address trader = _trader(string.concat("client ", vm.toString(i)), 60_000 * USD);
            clients.push(trader);
            keys[i] = keyOf[trader];
        }
        handler = new DeskHandler(settlement, address(timelock), clients, keys, riskKey, deskKey);
        tokensAtStart = token.totalSupply();

        targetContract(address(handler));
    }

    /// @dev The tokens the vault holds are the sum of all accounts. Nothing is created and nothing is lost.
    function invariant_VaultIsSolvent() public view {
        assertGe(token.balanceOf(address(vault)), vault.accounted());
        assertEq(token.balanceOf(address(vault)), vault.accounted());
        assertEq(token.totalSupply(), tokensAtStart, "tokens were minted");
    }

    /// @dev Each client's locked collateral is the margin of that client's positions, and what the locks
    /// that stand on them hold for a fill.
    function invariant_LockedCollateralIsTheMarginOfPositions() public view {
        uint256 totalMargin = 0;
        for (uint256 i = 0; i < TRADERS; ++i) {
            uint256 margin = 0;
            for (uint256 j = 0; j < TRADED; ++j) {
                margin += settlement.positionOf(clients[i], handler.tradedSymbol(j)).margin;
                margin += settlement.lockOf(clients[i], handler.tradedSymbol(j)).margin;
            }
            assertEq(vault.locked(clients[i]), margin, "locked collateral and margin differ");
            totalMargin += margin;
        }
        assertEq(vault.totalLocked(), totalMargin);
    }

    /// @dev The contract's count of the clients' net position and its open notional are the sums over the
    /// positions, the locks and the takeover books.
    function invariant_TotalsAreTheSumOfPositions() public view {
        uint256 notional = 0;
        for (uint256 j = 0; j < TRADED; ++j) {
            uint256 symbolId = handler.tradedSymbol(j);
            int256 net = 0;
            for (uint256 i = 0; i < TRADERS; ++i) {
                IDeskBook.Position memory p = settlement.positionOf(clients[i], symbolId);
                net += p.size;
                // A lock holds notional for the fill it waits for.
                notional += p.notional + settlement.lockOf(clients[i], symbolId).notional;
                if (p.size == 0) {
                    assertEq(
                        uint256(p.margin) + p.usage + p.secondUsage + p.countNumber + p.notional + p.entryPrice,
                        0,
                        "an empty position holds something"
                    );
                    assertFalse(p.budgetReduced, "an empty position is marked as reduced");
                }
            }
            notional += settlement.takeoverBookOf(symbolId, true).notional;
            notional += settlement.takeoverBookOf(symbolId, false).notional;
            assertEq(settlement.clientNet(symbolId), net, "client net is not the sum");
            // What is kept of the day so far is the count itself, and a day to come has nothing newer.
            uint256 today = limits.currentDay();
            assertEq(settlement.clientNetAtEndOf(symbolId, today), net, "the day's net is not the count");
            assertEq(settlement.clientNetAtEndOf(symbolId, today + 7), net, "a later day differs");
        }
        assertEq(settlement.openNotional(), notional, "open notional is not the sum");
    }

    /// @dev What a side uses of its budget is what its positions, its takeover book and the locks that stand
    /// on it add up to. For a stock: the figures of the positions that the side's count has reached. For the
    /// index and the currency pair: a straight line in the side's weight.
    function invariant_ASidesCountIsTheSumOfItsPositions() public view {
        for (uint256 j = 0; j < TRADED; ++j) {
            uint256 symbolId = handler.tradedSymbol(j);
            Terms memory t = limits.terms(symbolId);
            _checkSide(symbolId, t, true);
            _checkSide(symbolId, t, false);
        }
    }

    function _checkSide(uint256 symbolId, Terms memory t, bool isLong) internal view {
        (IDeskBook.Side memory side,) = settlement.sideOf(symbolId, isLong);
        SideSums memory sums = _sumsOf(symbolId, t, isLong, side.since);
        uint256 used = settlement.budgetUsed(symbolId, isLong ? 0 : 1);
        if (t.kind != Kind.Stock) {
            assertEq(settlement.sideSize(symbolId, isLong ? 0 : 1), sums.weight, "a side's weight is not the sum");
            assertEq(used, _rateUsage(t, isLong, sums.weight), "a side's use is not its weight's");
            return;
        }
        IDeskBook.TakeoverBook memory book = settlement.takeoverBookOf(symbolId, isLong);
        if (book.countNumber != 0 && book.countNumber >= side.since) {
            sums.usage += book.usage;
            sums.second += book.secondUsage;
        }
        if (book.size == 0) assertEq(uint256(book.usage) + book.secondUsage, 0, "an empty book uses budget");
        assertEq(side.positions, sums.positions, "the positions of a side");
        assertEq(side.counted, sums.counted, "the counted positions of a side");
        assertEq(side.lockedSlots, sums.lockedSlots, "the places that locks hold");
        assertEq(side.lockedFirst, sums.lockedFirst, "the room that locks hold");
        assertEq(side.lockedSecond, sums.lockedSecond, "the room that locks hold of the second cap");
        assertEq(side.secondTotal, sums.second, "a side's use of its second cap is not the sum");
        assertEq(used, sums.usage + sums.lockedFirst, "a side's use of its budget is not the sum");
        // A side holds no more positions than one count can take, with the places that locks hold.
        assertLe(sums.positions + sums.lockedSlots, PLACES, "a side holds more positions than it has places");
    }

    function _sumsOf(uint256 symbolId, Terms memory t, bool isLong, uint256 since)
        internal
        view
        returns (SideSums memory sums)
    {
        for (uint256 i = 0; i < TRADERS; ++i) {
            IDeskBook.Position memory p = settlement.positionOf(clients[i], symbolId);
            IDeskBook.StandingLock memory standing = settlement.lockOf(clients[i], symbolId);
            if (standing.opens && standing.isLong == isLong) {
                sums.lockedFirst += standing.usage;
                sums.lockedSecond += standing.secondUsage;
                sums.weight += standing.units;
                if (p.size == 0 && t.kind == Kind.Stock) sums.lockedSlots += 1;
            }
            if (p.size == 0 || (p.size > 0) != isLong) continue;
            sums.positions += 1;
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 size = uint256(int256(isLong ? p.size : -p.size));
            sums.weight += t.isCurrencyPair && isLong ? size * p.entryPrice : size;
            if (p.countNumber == 0 || p.countNumber < since) continue;
            sums.counted += 1;
            sums.usage += p.usage;
            sums.second += p.secondUsage;
        }
    }

    /// @dev The use of a side of the index or the currency pair, worked out here from its weight.
    function _rateUsage(Terms memory t, bool isLong, uint256 weight) internal pure returns (uint256) {
        if (weight == 0) return 0;
        uint256 rate = t.scenarioBps + t.closingBps - t.mmBps;
        if (!t.isCurrencyPair) return DeskMath.share(DeskMath.notional(weight, t.countBase, t.fxCount), rate);
        if (!isLong) return DeskMath.share(weight * USD, rate);
        rate = DeskMath.pairLongScenarioBps(t.scenarioBps) + t.closingBps - t.mmBps;
        return DeskMath.share(DeskMath.toUsdUp(weight, t.fxCount), rate);
    }

    /// @dev A position that its side's count has reached is counted for at least what the count of the
    /// moment would give it. A side keeps its figures while its own scenario prices have not become worse
    /// and the rate that converts yen has not fallen, so what it keeps overstates it, and never the reverse.
    function invariant_ACountedPositionIsCountedForAtLeastTheCountOfTheMoment() public view {
        for (uint256 j = 0; j < TRADED; ++j) {
            uint256 symbolId = handler.tradedSymbol(j);
            Terms memory t = limits.terms(symbolId);
            if (t.kind != Kind.Stock) continue;
            for (uint256 i = 0; i < TRADERS; ++i) {
                IDeskBook.Position memory p = settlement.positionOf(clients[i], symbolId);
                if (p.size == 0) continue;
                bool isLong = p.size > 0;
                if (p.countNumber < (isLong ? t.sinceLong : t.sinceShort)) continue;
                // forge-lint: disable-next-line(unsafe-typecast)
                uint256 size = uint256(int256(isLong ? p.size : -p.size));
                assertGe(p.usage, _figure(t, p, size, isLong ? t.countLow : t.countHigh), "counted for less");
                assertGe(
                    p.secondUsage,
                    _figure(t, p, size, isLong ? t.disasterLow : t.disasterHigh),
                    "counted for less against the disaster scenario"
                );
            }
        }
    }

    function _figure(Terms memory t, IDeskBook.Position memory p, uint256 size, uint256 price)
        internal
        pure
        returns (uint256)
    {
        return DeskMath.stockCount(p.size > 0, size, p.entryPrice, p.margin, price, price, t.fxCount, t.closingBps);
    }

    /// @dev No fill and no lock takes a side over its budget or its second cap, or further over one, and
    /// open notional never passes the global cap. A side can come to stand over a cap all the same: when
    /// it is counted against a worse scenario, and when the capital falls. Then its positions may be
    /// reduced, inside the bounds that `reduceForBudget` sets, and no other way.
    function invariant_NoFillTakesASideOverACap() public view {
        assertLe(settlement.openNotional(), limits.globalNotionalCap());
        assertFalse(handler.budgetExceededAtEntry(), "a fill took a side over its budget");
        assertFalse(handler.secondCapExceededAtEntry(), "a fill took a side over its second cap");
        assertFalse(handler.budgetReductionOutOfBounds(), "a reduction for the budget was taken out of bounds");
        assertFalse(handler.leftBelowLeastMargin(), "a client's fill left less than the least margin");
    }

    function invariant_NoFillOutsideTheBand() public view {
        assertFalse(handler.fillOutsideBandSettled());
    }

    function invariant_NoFillWithoutAllThreeSignatures() public view {
        assertFalse(handler.fillWithoutThreeSignaturesSettled());
    }

    /// @dev Nothing opens or grows in a symbol that is close-only or frozen, outside the day session for
    /// a stock, on a stale band, without a heartbeat or under a pause. Nothing opens on a side of a stock
    /// whose count is not complete, on the side that loses where the limit is four times as wide, or
    /// further out than a quarter of the limit beyond what the side was counted against. Forced actions
    /// and the escape hatch run only when their conditions hold.
    function invariant_NothingGrowsWhenItMustNot() public view {
        assertFalse(handler.positionGrewWhenItMustNot());
    }

    /// @dev Right after any fill that opens or increases it, a position carries the required margin, and
    /// a stock position's bankruptcy price is outside the band.
    function invariant_BankruptcyPriceIsOutsideTheBandAfterEveryOpeningFill() public view {
        assertFalse(handler.underMarginedRightAfterOpening());
    }

    function invariant_AClientNeverLosesMoreThanPostedMargin() public view {
        assertFalse(handler.clientLostMoreThanMargin());
    }

    /// @dev The escape hatch gives a client back margin, less any loss at the last mark, and nothing
    /// else: it pays no profit out of desk capital and charges the insurance fund no bad debt.
    function invariant_TheEscapeHatchTakesNothingFromTheDesk() public view {
        assertFalse(handler.escapeTookFromTheDesk());
    }

    /// @dev One long session with a fixed seed. It shows that the handler's actions get through, which the
    /// random runs above do not report, and it checks every invariant along the way.
    /// @dev An account's own money is what it deposited and has not taken out again. No more counts as
    /// its own than it put in, and its own money never falls by more than the account was paid.
    function invariant_AnAccountsOwnMoneyIsNeverMoreThanItPutIn() public view {
        for (uint256 i = 0; i < TRADERS; ++i) {
            uint256 own = vault.netDeposits(clients[i]);
            uint256 putIn = handler.deposited(clients[i]);
            assertLe(own, putIn, "more counts as an account's own than it put in");
            assertGe(handler.received(clients[i]) + own, putIn, "an account's own money fell without a payment");
        }
    }

    /// @dev Desk capital becomes clients' profit under a ceiling, and profit leaves the vault under an
    /// allowance. Neither is passed.
    function invariant_TheTwoBoundsOnProfitHold() public view {
        assertLe(vault.creditedLastHour(), vault.creditCeiling(), "more was credited than the ceiling");
        assertLe(vault.outflowLastHour(), vault.adminOutflowCap(), "more profit left than the allowance");
    }

    /// @dev While statements keep coming, the hatch is open only for a position whose owner asked the desk
    /// to close it two simulated days before the last statement, and for profit that was refused two such
    /// days ago.
    function invariant_TheHatchOpensOnlyWhenItIsDue() public view {
        assertFalse(handler.hatchOpenedTooEarly(), "the hatch opened with the heartbeat alive and nothing due");
    }

    /// @dev The property the lock is for: once an order is locked, a fill inside the lock, in time, inside
    /// the bands and without a pause settles, whatever the client and everybody else did in between.
    function invariant_AFillUnderAStandingLockSettles() public view {
        assertFalse(handler.lockedFillRefused(), "a locked fill was refused");
    }

    /// @dev The property the lock of a reduction is for: once the desk has locked a reduction by force, a
    /// fill inside the lock and in its time settles, whatever margin the client added in between. A
    /// reduction that would pay its client a profit is left out: the hour's ceiling on profit may refuse it.
    function invariant_AReductionUnderAStandingLockSettles() public view {
        assertFalse(handler.lockedReductionRefused(), "a locked reduction was refused");
    }

    /// @dev A locked fill that opens leaves the position with the margin the rule asks for at that moment,
    /// or with everything the lock held.
    function invariant_ALockedFillCarriesTheRequiredMarginOrAllTheLockHeld() public view {
        assertFalse(handler.lockedFillLeftMarginUnused(), "a locked fill is short though the lock held more");
    }

    function test_ALongSessionExercisesEveryActionAndKeepsEveryInvariant() public {
        uint256 seed = uint256(keccak256("a long session"));
        for (uint256 step = 0; step < 2000; ++step) {
            seed = uint256(keccak256(abi.encode(seed)));
            _act(seed);
            if (step % 100 == 0) _checkEveryInvariant();
        }
        _checkEveryInvariant();

        emit log_named_uint("opens", handler.done("open"));
        emit log_named_uint("reductions", handler.done("reduce"));
        emit log_named_uint("forced reductions", handler.done("forceReduce"));
        emit log_named_uint("locks of a reduction", handler.done("lockReduction"));
        emit log_named_uint("reductions under a lock", handler.done("lockedReduction"));
        emit log_named_uint("locks of a reduction for the budget", handler.done("lockBudgetReduction"));
        emit log_named_uint("reductions for the budget under a lock", handler.done("lockedBudgetReduction"));
        emit log_named_uint("limit locks", handler.done("lock"));
        emit log_named_uint("takeovers", handler.done("takeOver"));
        emit log_named_uint("takeover settlements", handler.done("settleTakeover"));
        emit log_named_uint("day rolls", handler.done("roll"));
        emit log_named_uint("widened limits", handler.done("widen"));
        emit log_named_uint("attestations", handler.done("attest"));
        emit log_named_uint("interest charges", handler.done("interest"));
        emit log_named_uint("withdrawals", handler.done("withdraw"));
        emit log_named_uint("margin added", handler.done("addMargin"));
        emit log_named_uint("escape closes", handler.done("escapeClose"));
        emit log_named_uint("escape withdrawals", handler.done("escapeWithdraw"));
        emit log_named_uint("requests to close", handler.done("requestClose"));
        emit log_named_uint("closed on request", handler.done("closeOnRequest"));
        emit log_named_uint("order locks", handler.done("orderLock"));
        emit log_named_uint("locked fills", handler.done("lockedFill"));
        emit log_named_uint("lock releases", handler.done("lockRelease"));
        emit log_named_uint("steps of the price", handler.done("step"));
        emit log_named_uint("counts", handler.done("recount"));
        emit log_named_uint("reductions for the budget", handler.done("reduceForBudget"));
        emit log_named_uint("falls of the capital", handler.done("shrink"));

        // Lower bounds, about half of what this seed produces, and for the rarest actions one less than it
        // produces. They fail if an action stops getting through.
        assertGt(handler.done("open"), 40, "opens");
        assertGt(handler.done("reduce"), 30, "reductions");
        assertGt(handler.done("forceReduce"), 1, "forced reductions");
        assertGt(handler.done("lockReduction"), 1, "locks of a reduction");
        assertGt(handler.done("lockedReduction"), 1, "reductions under a lock");
        assertGt(handler.done("lockBudgetReduction"), 1, "locks of a reduction for the budget");
        assertGt(handler.done("lockedBudgetReduction"), 1, "reductions for the budget under a lock");
        assertGt(handler.done("takeOver"), 3, "takeovers");
        assertGt(handler.done("settleTakeover"), 8, "takeover settlements");
        assertGt(handler.done("roll"), 28, "day rolls");
        assertGt(handler.done("widen"), 0, "widened limits");
        assertGt(handler.done("attest"), 24, "attestations");
        assertGt(handler.done("interest"), 9, "interest charges");
        assertGt(handler.done("withdraw"), 12, "withdrawals");
        assertGt(handler.done("addMargin"), 11, "margin added");
        assertGt(handler.done("escapeClose"), 5, "escape closes");
        assertGt(handler.done("orderLock"), 12, "order locks");
        assertGt(handler.done("lockedFill"), 6, "locked fills");
        assertGt(handler.done("lockRelease"), 1, "lock releases");
        assertGt(handler.done("step"), 20, "steps of the price");
        assertGt(handler.done("recount"), 600, "counts");
        assertGt(handler.done("reduceForBudget"), 1, "reductions for the budget");
    }

    /// @dev One position's reduction for the budget. Two in three are locked first, as the desk does it, and
    /// where a lock was made, margin lands on the position between the lock and the fill half of the time.
    function _reduceForBudget(uint256 trader, uint256 symbol, uint256 pick) internal {
        // A seed that has the side counted first and takes a price near the one last named.
        uint256 seed = 12 * (pick >> 8) + 1;
        if (pick % 3 != 0) {
            uint256 locks = handler.done("lockBudgetReduction");
            handler.lockBudgetReduction(trader, symbol, seed);
            if (handler.done("lockBudgetReduction") != locks && pick % 2 == 0) {
                handler.addMargin(trader, symbol, uint256(keccak256(abi.encode(pick, "margin"))));
            }
        }
        handler.reduceForBudget(trader, symbol, seed);
    }

    function _act(uint256 seed) internal {
        uint256 action = seed % 120;
        uint256 a = uint256(keccak256(abi.encode(seed, "a")));
        uint256 b = uint256(keccak256(abi.encode(seed, "b")));
        uint256 c = uint256(keccak256(abi.encode(seed, "c")));
        if (action < 30) {
            handler.trade(a, b, c % 2 == 0, c);
        } else if (action < 35) {
            // Two locks in three are filled or released at once. The third waits for whatever comes next.
            handler.lockOrder(a, b, c % 2 == 0, c);
            if (c % 3 != 0) handler.settleLock(a, b, uint256(keccak256(abi.encode(c, "fill"))));
        } else if (action < 37) {
            handler.settleLock(a, b, c);
        } else if (action < 38) {
            // A request to close or its taking back, and the desk's answer half of the time.
            handler.requestClose(a, b, c % 5 == 0);
            if (c % 2 == 0) handler.closeOnRequest(a, b, uint256(keccak256(abi.encode(c, "answer"))));
        } else if (action < 45) {
            // Two reductions in three are locked first, as the desk does it. In half of those the client's
            // margin lands between the lock and the fill.
            if (c % 3 != 0) {
                handler.lockReduction(a, b, c);
                if (c % 2 == 0) handler.addMargin(a, b, uint256(keccak256(abi.encode(c, "margin"))));
            }
            handler.forceReduce(a, b, c);
        } else if (action < 49) {
            handler.takeOver(a);
        } else if (action < 52) {
            handler.lockAtLimit(a, b % 2 == 0);
        } else if (action < 56) {
            handler.settleTakeover(a, b % 2 == 0, c);
        } else if (action < 60) {
            handler.addMargin(a, b, c);
        } else if (action < 64) {
            handler.chargeInterest(a, b, int256(c % 4_000_000) - 2_000_000);
        } else if (action < 67) {
            handler.deposit(a, b);
        } else if (action < 70) {
            handler.requestWithdraw(a, b);
        } else if (action < 73) {
            handler.executeWithdraw(a);
        } else if (action < 76) {
            handler.escape(a, b);
        } else if (action < 77) {
            handler.goSilent();
        } else if (action < 81) {
            handler.nextDay(a, b % 2 == 0);
        } else if (action < 85) {
            handler.wait(a);
        } else if (action < 89) {
            handler.announce(a, b);
        } else if (action < 92) {
            handler.tighten(a, b, c);
        } else if (action < 96) {
            handler.reopen(a);
        } else if (action < 98) {
            handler.fillOutsideBand(a, b, c % 2 == 0, c);
        } else if (action < 100) {
            handler.fillWithoutThreeSignatures(a, b, c);
        } else if (action < 103) {
            handler.step(a, b);
        } else if (action < 110) {
            handler.recount(a, b % 2 == 0, c);
        } else if (action < 116) {
            if (c % 3 == 0) handler.lockBudgetReduction(a, b, c);
            handler.reduceForBudget(a, b, c);
        } else if (action < 117) {
            handler.shrinkCapital(a);
            // The desk goes through every position: those on a side that stands over come down by their share.
            for (uint256 i = 0; i < TRADERS * TRADED; ++i) {
                _reduceForBudget(i / TRADED, i % TRADED, uint256(keccak256(abi.encode(c, i))));
            }
        } else {
            handler.restoreCapital();
        }
    }

    function _checkEveryInvariant() internal view {
        invariant_VaultIsSolvent();
        invariant_LockedCollateralIsTheMarginOfPositions();
        invariant_AFillUnderAStandingLockSettles();
        invariant_AReductionUnderAStandingLockSettles();
        invariant_AnAccountsOwnMoneyIsNeverMoreThanItPutIn();
        invariant_TheTwoBoundsOnProfitHold();
        invariant_TheHatchOpensOnlyWhenItIsDue();
        invariant_ALockedFillCarriesTheRequiredMarginOrAllTheLockHeld();
        invariant_TotalsAreTheSumOfPositions();
        invariant_ASidesCountIsTheSumOfItsPositions();
        invariant_ACountedPositionIsCountedForAtLeastTheCountOfTheMoment();
        invariant_NoFillTakesASideOverACap();
        invariant_NoFillOutsideTheBand();
        invariant_NoFillWithoutAllThreeSignatures();
        invariant_NothingGrowsWhenItMustNot();
        invariant_BankruptcyPriceIsOutsideTheBandAfterEveryOpeningFill();
        invariant_AClientNeverLosesMoreThanPostedMargin();
        invariant_TheEscapeHatchTakesNothingFromTheDesk();
    }
}
