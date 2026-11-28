// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../src/DeskBook.sol";
import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {Fill, Lock, Order, OrderLock, State, Terms} from "../src/DeskTypes.sol";
import {DeskFixture} from "./DeskFixture.sol";

/// @dev What the tests of the count share.
abstract contract CountHelpers is DeskFixture {
    /// @dev A hundred shares of the stock at its base, at full leverage: the margin rate that just meets the
    /// rule, and the margin it posts.
    uint256 internal constant LOT_MIN_BPS = 2227;
    uint256 internal constant LOT_MARGIN = 476_547_049;

    function _announce(uint256 symbolId, uint256 close) internal {
        DeskLimits.NextBand[] memory items = new DeskLimits.NextBand[](1);
        items[0] = DeskLimits.NextBand(symbolId, close, 0);
        vm.prank(ops.riskSigner);
        limits.announceNextBand(items);
    }

    function _traders(string memory name, uint256 count, uint256 collateral) internal returns (address[] memory made) {
        made = new address[](count);
        for (uint256 i = 0; i < count; ++i) {
            made[i] = _trader(string.concat(name, " ", vm.toString(i)), collateral);
        }
    }

    function _none() internal pure returns (address[] memory) {
        return new address[](0);
    }

    function _one(address account) internal pure returns (address[] memory accounts) {
        accounts = new address[](1);
        accounts[0] = account;
    }

    function _side(uint256 symbolId, bool isLong) internal view returns (IDeskBook.Side memory side) {
        (side,) = settlement.sideOf(symbolId, isLong);
    }

    function _complete(uint256 symbolId, bool isLong) internal view returns (bool complete) {
        (, complete) = settlement.sideOf(symbolId, isLong);
    }

    /// @dev An opening fill that the settlement contract must refuse, with margin to spare.
    function _expectOpenRevert(address trader, uint256 symbolId, bool isBuy, uint256 size, uint256 price, bytes4 err)
        internal
    {
        _expectOpenRevertAt(trader, symbolId, isBuy, size, price, 9000, err);
    }

    function _expectOpenRevertAt(
        address trader,
        uint256 symbolId,
        bool isBuy,
        uint256 size,
        uint256 price,
        uint256 marginBps,
        bytes4 err
    ) internal {
        Order memory order = _order(trader, symbolId, isBuy, size, price, marginBps);
        Fill memory fill = _fill(settlement.hashOrder(order), price, size, symbolId == FX ? price : FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[trader], settlement.hashOrder(order));
        vm.expectPartialRevert(err);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    function _budgetFill(address account, uint256 symbolId, uint256 size, uint256 price)
        internal
        returns (uint256 nonce, Fill memory fill)
    {
        return _forcedFill(
            settlement.REDUCE_FOR_BUDGET(), account, symbolId, price, size, symbolId == FX ? price : FX_BASE
        );
    }

    function _reduceForBudget(address account, uint256 symbolId, uint256 size, uint256 price) internal {
        (uint256 nonce, Fill memory fill) = _budgetFill(account, symbolId, size, price);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.reduceForBudget(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _expectBudgetRevert(address account, uint256 symbolId, uint256 size, uint256 price, bytes4 err) internal {
        (uint256 nonce, Fill memory fill) = _budgetFill(account, symbolId, size, price);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(err);
        settlement.reduceForBudget(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    /// @dev The lock of a reduction for the budget: a fill that names that action and carries no hedge.
    function _budgetLock(address account, uint256 symbolId, uint256 size, uint256 price)
        internal
        returns (uint256 nonce, Fill memory fill)
    {
        (nonce, fill) = _forcedFill(
            settlement.LOCK_BUDGET_REDUCTION(), account, symbolId, price, size, symbolId == FX ? price : FX_BASE
        );
        fill.hedgeRef = bytes32(0);
    }

    function _lockBudgetReduction(address account, uint256 symbolId, uint256 size, uint256 price)
        internal
        returns (Fill memory fill)
    {
        uint256 nonce;
        (nonce, fill) = _budgetLock(account, symbolId, size, price);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.lockBudgetReduction(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    function _expectBudgetLockRevert(address account, uint256 symbolId, uint256 size, uint256 price, bytes4 err)
        internal
    {
        (uint256 nonce, Fill memory fill) = _budgetLock(account, symbolId, size, price);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(err);
        settlement.lockBudgetReduction(account, symbolId, nonce, fill, deskSig, riskSig);
    }

    /// @dev The share of a position that may be reduced for the budget, in units, rounded up.
    function _share(address account, uint256 symbolId) internal view returns (uint256) {
        IDeskBook.Position memory p = _position(account, symbolId);
        bool isLong = p.size > 0;
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 held = uint256(int256(isLong ? p.size : -p.size));
        return (held * _side(symbolId, isLong).giveUpBps + BPS - 1) / BPS;
    }

    /// @dev What the scenario of the day the chain is on would cost beyond the margins: for each position
    /// the loss from its entry to today's scenario price on its losing side, less its margin. This is the
    /// measure of the independent review, which takes neither the count nor its allowance for closing.
    function _scenarioCost(uint256 symbolId, address[] memory accounts) internal view returns (uint256 cost) {
        Terms memory t = limits.terms(symbolId);
        for (uint256 i = 0; i < accounts.length; ++i) {
            IDeskBook.Position memory p = _position(accounts[i], symbolId);
            if (p.size == 0) continue;
            bool isLong = p.size > 0;
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 size = uint256(int256(isLong ? p.size : -p.size));
            uint256 loss = DeskMath.adverseLoss(isLong, size, p.entryPrice, t.scenarioLow, t.scenarioHigh, FX_BASE);
            if (loss > p.margin) cost += loss - p.margin;
        }
    }

    function _noneReducible(uint256 symbolId, address[] memory accounts, uint256 price) internal view {
        for (uint256 i = 0; i < accounts.length; ++i) {
            assertFalse(
                settlement.isReducible(accounts[i], symbolId, price, symbolId == FX ? price : FX_BASE),
                "a position is reducible"
            );
        }
    }

    function _newDay(uint256 day) internal {
        vm.warp(START + day * DAY);
        _attest(day - 1);
        _roll(day, FX, FX_BASE);
    }

    /// @dev Lets one account use the whole budget of a side. The tests of a side's count and of its caps fill
    /// a side with a few accounts, each at full leverage or with margin to the scenario, and a new position
    /// is held to one account's share a quarter of the limit out. `RoomTakenAfterEntryTest` and
    /// `Guards.t.sol` hold the share itself at the deployment's figure.
    function _wholeBudgetForOneAccount() internal {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.AccountShare, 0, BPS);
    }

    /// @dev Four accounts sell 6,750 shares each with 72.55% margin: the short side uses nothing of its budget
    /// and nearly all of its second cap. One account of 27,000 shares would be the same side, but it is more than
    /// one account may hold against the far end of the day's band.
    function _fourWhales() internal returns (address[] memory whales) {
        _wholeBudgetForOneAccount();
        whales = _traders("whale", 4, 150_000 * USD);
        for (uint256 i = 0; i < whales.length; ++i) {
            vm.warp(block.timestamp + 1);
            _trade(whales[i], STOCK, false, 6750, STOCK_BASE, 7255);
        }
    }

    /// @dev Five accounts sell 1,115 shares each at the base and at full leverage: the short side of the
    /// stock is full to within a few dollars.
    function _fullShortSide() internal returns (address[] memory shorts) {
        _wholeBudgetForOneAccount();
        shorts = _traders("short", 5, 20_000 * USD);
        for (uint256 i = 0; i < shorts.length; ++i) {
            _trade(shorts[i], STOCK, false, 1115, STOCK_BASE, LOT_MIN_BPS);
        }
        assertGt(settlement.budgetUsed(STOCK, 1), 59_900 * USD);
        assertLe(settlement.budgetUsed(STOCK, 1), 60_000 * USD);
    }
}

/// @notice The count of a stock's sides: who is counted when, and what opens meanwhile.
contract CountTest is CountHelpers {
    /// @dev F-37, what was left. A count of the side that the stock's own price did not start: the pair's rate
    /// fell, every stock was counted again, and the position was counted from the stock's old base, 170 yen
    /// behind where it sold. The count at entry is kept now, and an increase after such a count is counted
    /// against the kept prices. The independent review's test, with one account allowed the whole budget: held
    /// against the far end of the day's band, one fifth of it would refuse its 1,000 shares.
    function test_F37_ACountThatThePairStartsKeepsTheCountAtEntry() public {
        _wholeBudgetForOneAccount();
        uint256 price = STOCK_BASE + 170 * YEN;
        address dave = _trader("dave", 40_000 * USD);
        _trade(dave, STOCK, false, 1000, price, 2500);
        uint256 atEntry = _position(dave, STOCK).usage;
        assertTrue(_position(dave, STOCK).countedBeyond);

        // The rate falls by a tenth of a percent: a count of every stock, at a rate where a loss is more dollars.
        _stepTo(FX, FX_BASE - FX_BASE / 1000);
        settlement.recount(STOCK, false, _one(dave));
        assertTrue(_position(dave, STOCK).countedBeyond, "the count at entry is kept");
        assertGe(_position(dave, STOCK).usage, atEntry, "a count the pair started took the fill's own scenario out");

        // Ten more at the count's base: the whole position is counted against the kept prices.
        uint256 before = _position(dave, STOCK).usage;
        vm.warp(block.timestamp + 1);
        _trade(dave, STOCK, false, 10, STOCK_BASE, 2500);
        assertTrue(_position(dave, STOCK).countedBeyond);
        assertGe(_position(dave, STOCK).usage, before, "an increase took the fill's own scenario out");
    }

    /// @dev A count that the stock's own price starts ends the count at entry: the side is counted from its own
    /// new prices, which are those of the fill's price here.
    function test_F37_ACountThatTheStocksOwnPriceStartsEndsIt() public {
        _wholeBudgetForOneAccount();
        uint256 price = STOCK_BASE + 170 * YEN;
        address dave = _trader("dave", 40_000 * USD);
        _trade(dave, STOCK, false, 1000, price, 2500);
        assertTrue(_position(dave, STOCK).countedBeyond);
        _stepTo(STOCK, price);
        settlement.recount(STOCK, false, _one(dave));
        assertFalse(_position(dave, STOCK).countedBeyond, "the side's own prices are the fill's now");
    }

    /// @dev Margin added, a part closed by the client's own order, and anybody's count: each keeps the count at
    /// entry. The independent review's test, with one account allowed the whole budget.
    function test_F37_NothingTheClientDoesShedsTheCountAtEntry() public {
        _wholeBudgetForOneAccount();
        uint256 price = STOCK_BASE + 170 * YEN;
        address dave = _trader("dave", 40_000 * USD);
        _trade(dave, STOCK, false, 1000, price, 2500);
        IDeskBook.Position memory p = _position(dave, STOCK);
        uint256 perShare = p.usage / 1000;
        assertTrue(p.countedBeyond);
        vm.prank(dave);
        settlement.addMargin(STOCK, 1);
        assertGe(_position(dave, STOCK).usage + 1, p.usage);
        _trade(dave, STOCK, true, 500, price, 0);
        assertTrue(_position(dave, STOCK).countedBeyond);
        assertGe(_position(dave, STOCK).usage + 1000, perShare * 500);
        settlement.recount(STOCK, false, _one(dave));
        assertTrue(_position(dave, STOCK).countedBeyond);
        assertGe(_position(dave, STOCK).usage + 1000, perShare * 500);
    }

    /// @dev F-37. A fill beyond the count's base is counted against the scenario from its own price, the
    /// worse of the two. That figure lasted until the position was counted again, and its owner could have it
    /// counted again at once with one unit of margin, which freed room the rule had kept for the side's older
    /// positions. Whatever counts a position again in the same count holds it to the worse prices now. The
    /// independent review's test, as it wrote it.
    function test_F37_TheCountOfAFillFromItsOwnPriceOutlastsOneUnitOfMargin() public {
        // One account may use the whole budget: held against the far end of the day's band, a fifth of it would
        // refuse these 1,000 shares.
        _wholeBudgetForOneAccount();
        // The stock has risen 170 yen since the count, less than a quarter of the limit (175).
        uint256 price = STOCK_BASE + 170 * YEN;
        address dave = _trader("dave", 20_000 * USD);
        _trade(dave, STOCK, false, 1000, price, 2500);
        uint256 atEntry = _position(dave, STOCK).usage;
        assertGt(atEntry, 0);
        assertTrue(_position(dave, STOCK).countedBeyond);

        vm.prank(dave);
        settlement.addMargin(STOCK, 1);
        uint256 after_ = _position(dave, STOCK).usage;
        // One millionth of a dollar of margin lowers a count by one millionth of a dollar, and no more.
        assertGe(after_ + 1, atEntry, "one unit of margin took the fill's own scenario out of the count");

        // Counted anew from the price of the moment, the position is held to its side's prices again.
        _stepTo(STOCK, price);
        settlement.recount(STOCK, false, _one(dave));
        assertFalse(_position(dave, STOCK).countedBeyond);
    }

    function test_NothingOpensOnASideUntilItsCountIsComplete() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        _trade(carol, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        assertTrue(_complete(STOCK, false));

        // Tomorrow's base is announced, and the shorts' scenario prices rise with it.
        _announce(STOCK, 3500 * YEN);
        assertFalse(_complete(STOCK, false), "the shorts are due");
        assertTrue(_complete(STOCK, true), "nobody is long: there is nothing to count");
        _expectOpenRevert(alice, STOCK, false, 100, 3500 * YEN, IDeskBook.CountNotComplete.selector);

        // A count that reaches one of the two positions is not complete.
        settlement.recount(STOCK, false, _one(bob));
        IDeskBook.Side memory side = _side(STOCK, false);
        assertEq(side.positions, 2);
        assertEq(side.counted, 1);
        assertFalse(_complete(STOCK, false));
        _expectOpenRevert(alice, STOCK, false, 100, 3500 * YEN, IDeskBook.CountNotComplete.selector);

        // Anyone counts the other. The side is whole again, and what it uses is the sum of the two.
        uint256 number = limits.terms(STOCK).countNumber;
        uint256 used = _position(bob, STOCK).usage * 2;
        vm.expectEmit(address(settlement));
        emit IDeskBook.SideCounted(STOCK, false, number, used, 0);
        vm.prank(makeAddr("a stranger"));
        settlement.recount(STOCK, false, _one(carol));
        assertTrue(_complete(STOCK, false));
        assertEq(settlement.budgetUsed(STOCK, 1), used);

        _trade(alice, STOCK, false, 100, 3500 * YEN, 3000);
        assertEq(_side(STOCK, false).positions, 3);
        assertEq(_side(STOCK, false).counted, 3);
    }

    /// @dev The count holds a position against the scenario it will meet, and the cost of closing there.
    /// The side whose prices have not become worse keeps figures that are more than a new count would give.
    function test_ACountIsAgainstTheScenarioOfTheNewBase() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        uint256 shortBefore = _position(bob, STOCK).usage;
        uint256 longBefore = _position(alice, STOCK).usage;

        _announce(STOCK, 3500 * YEN);
        address[] memory both = new address[](3);
        (both[0], both[1], both[2]) = (alice, bob, bob);
        // A long, and the same short twice: the long is not of the side and the short is counted once.
        settlement.recount(STOCK, false, both);
        assertEq(_side(STOCK, false).counted, 1);

        // 82 yen a share further to the scenario price, 5,950, and the cost of closing there.
        IDeskBook.Position memory short = _position(bob, STOCK);
        assertEq(
            short.usage, DeskMath.stockCount(false, 100, STOCK_BASE, short.margin, 5950 * YEN, 5950 * YEN, FX_BASE, 50)
        );
        assertEq(short.usage - shortBefore, 51_593_313);
        assertEq(short.countNumber, limits.terms(STOCK).countNumber);

        // The long was counted to 968 and the new scenario ends at 1,050: it keeps the larger figure.
        IDeskBook.Position memory long = _position(alice, STOCK);
        assertEq(long.usage, longBefore);
        assertGt(
            long.usage, DeskMath.stockCount(true, 100, STOCK_BASE, long.margin, 1050 * YEN, 1050 * YEN, FX_BASE, 50)
        );
        // Anyone may have it counted again all the same, and then it carries the smaller one.
        settlement.recount(STOCK, true, _one(alice));
        assertLt(_position(alice, STOCK).usage, longBefore);
        assertEq(settlement.budgetUsed(STOCK, 0), _position(alice, STOCK).usage);
    }

    /// @dev A long bought above the base is on the winning side of it. Past a step of the exchange's
    /// limits its own scenario is wider all the same: from 3,600 it ends at 700, where the side was counted
    /// to 968.
    function test_NothingOpensPastAStepOfTheLimitsUntilTheSideIsCountedFromThere() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        // 3,590 is below the step: the scenario from there ends at 1,140, above the count's 968.
        _trade(bob, STOCK, true, 100, 3590 * YEN, 3000);
        IDeskBook.Position memory near = _position(bob, STOCK);
        assertEq(near.usage, DeskMath.stockCount(true, 100, 3590 * YEN, near.margin, 968 * YEN, 968 * YEN, FX_BASE, 50));

        _expectOpenRevert(carol, STOCK, true, 100, 3600 * YEN, IDeskBook.CountBehindThePrice.selector);

        _stepTo(STOCK, 3600 * YEN);
        address[] memory longs = new address[](2);
        (longs[0], longs[1]) = (alice, bob);
        settlement.recount(STOCK, true, longs);
        _trade(carol, STOCK, true, 100, 3600 * YEN, 3000);
        IDeskBook.Position memory far = _position(carol, STOCK);
        assertEq(far.usage, DeskMath.stockCount(true, 100, 3600 * YEN, far.margin, 700 * YEN, 700 * YEN, FX_BASE, 50));
        // The two that were there are counted to 700 as well.
        assertEq(
            _position(alice, STOCK).usage,
            DeskMath.stockCount(true, 100, STOCK_BASE, LOT_MARGIN, 700 * YEN, 700 * YEN, FX_BASE, 50)
        );
    }

    /// @dev A fill within a quarter of the limit beyond the count is taken, and counted from its own price:
    /// the worse of the two scenarios.
    function test_AFillBeyondTheBaseIsCountedAgainstTheScenarioFromItsOwnPrice() public {
        // Sold 100 yen above the base: the scenario from 3,518 ends at 5,968, a hundred above the count's.
        _trade(bob, STOCK, false, 100, 3518 * YEN, 3000);
        IDeskBook.Position memory short = _position(bob, STOCK);
        assertEq(
            short.usage, DeskMath.stockCount(false, 100, 3518 * YEN, short.margin, 5968 * YEN, 5968 * YEN, FX_BASE, 50)
        );

        // Sold 100 yen below the base, the count's own price is the worse one.
        _trade(carol, STOCK, false, 100, 3318 * YEN, 3000);
        short = _position(carol, STOCK);
        assertEq(
            short.usage, DeskMath.stockCount(false, 100, 3318 * YEN, short.margin, 5868 * YEN, 5868 * YEN, FX_BASE, 50)
        );

        // More than a quarter of the limit, 175 yen, beyond: not before the side is counted from there.
        _expectOpenRevert(alice, STOCK, false, 100, 3594 * YEN, IDeskBook.CountBehindThePrice.selector);
        _trade(alice, STOCK, false, 100, 3593 * YEN, 3000);
    }

    /// @dev A loss in yen is counted in dollars at the pair's rate. When that rate falls, every stock
    /// position is counted for too little, on both sides.
    function test_AFallOfThePairsRateClosesEveryStockSideUntilItIsCounted() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        uint256 shortBefore = _position(bob, STOCK).usage;

        _stepTo(FX, FX_BASE - 30_000);
        assertFalse(_complete(STOCK, false));
        assertFalse(_complete(STOCK, true));
        _expectOpenRevert(carol, STOCK, false, 100, STOCK_BASE, IDeskBook.CountNotComplete.selector);
        _expectOpenRevert(carol, STOCK, true, 100, STOCK_BASE, IDeskBook.CountNotComplete.selector);
        // A stock in which nobody holds anything has nothing to count.
        _trade(carol, STOCK_2, true, 10, 4353 * YEN, 3000);

        settlement.recount(STOCK, false, _one(bob));
        settlement.recount(STOCK, true, _one(alice));
        IDeskBook.Position memory short = _position(bob, STOCK);
        assertEq(
            short.usage,
            DeskMath.stockCount(false, 100, STOCK_BASE, short.margin, 5868 * YEN, 5868 * YEN, FX_BASE - 30_000, 50)
        );
        assertGt(short.usage, shortBefore, "the same loss in yen is more dollars at the lower rate");
        _trade(carol, STOCK, false, 100, STOCK_BASE, 3000);
    }

    /// @dev Interest that the free collateral does not cover comes out of the margin. Less margin behind a
    /// stock position is more of the budget in use.
    function test_InterestTakenFromTheMarginIsCountedAtOnce() public {
        address poor = _trader("poor", LOT_MARGIN);
        _trade(poor, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        assertEq(vault.free(poor), 0);
        uint256 usage = _position(poor, STOCK).usage;

        vm.warp(START + DAY);
        _attest(0);
        IDeskBook.InterestItem[] memory items = new IDeskBook.InterestItem[](1);
        items[0] = IDeskBook.InterestItem(poor, STOCK, int256(1 * USD));
        bytes32 digest = settlement.hashInterest(1, items);
        settlement.chargeInterest(1, items, _sign(deskKey, digest), _sign(riskKey, digest));

        assertEq(_position(poor, STOCK).margin, LOT_MARGIN - 1 * USD);
        assertEq(_position(poor, STOCK).usage, usage + 1 * USD);
        assertEq(settlement.budgetUsed(STOCK, 1), usage + 1 * USD);
    }

    /// @dev One count is one transaction, so a side holds no more positions than one count can take.
    function test_ASideHoldsNoMorePositionsThanOneCountCanTake() public {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.SidePositions, 0, 3);
        address[] memory shorts = _traders("short", 3, 5000 * USD);
        for (uint256 i = 0; i < 3; ++i) {
            _trade(shorts[i], STOCK, false, 10, STOCK_BASE, 3000);
        }
        _expectOpenRevert(alice, STOCK, false, 10, STOCK_BASE, IDeskBook.SideFull.selector);

        // Adding to a position takes no place, and the other side has places of its own.
        _trade(shorts[0], STOCK, false, 10, STOCK_BASE, 3000);
        _trade(alice, STOCK, true, 10, STOCK_BASE, 3000);
        assertEq(_side(STOCK, false).positions, 3);
        assertEq(_side(STOCK, true).positions, 1);

        // A position that is closed gives its place back.
        _trade(shorts[2], STOCK, true, 10, STOCK_BASE, 0);
        _trade(bob, STOCK, false, 10, STOCK_BASE, 3000);
        _expectOpenRevert(carol, STOCK, false, 10, STOCK_BASE, IDeskBook.SideFull.selector);
    }

    /// @dev A lock that is to open a position holds a place for it, and the room its fill can need, until
    /// the fill or the release.
    function test_ALockHoldsAPlaceAndRoomOnItsSide() public {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.SidePositions, 0, 2);
        _trade(bob, STOCK, false, 10, STOCK_BASE, 3000);

        Order memory order = _order(alice, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        OrderLock memory orderLock =
            OrderLock(settlement.hashOrder(order), 100, STOCK_BASE, FX_BASE, block.timestamp, block.timestamp + 30);
        bytes32 lockDigest = settlement.hashOrderLock(orderLock);
        settlement.lock(
            order,
            _sign(keyOf[alice], settlement.hashOrder(order)),
            orderLock,
            _sign(deskKey, lockDigest),
            _sign(riskKey, lockDigest)
        );
        IDeskBook.Side memory side = _side(STOCK, false);
        assertEq(side.positions, 1);
        assertEq(side.lockedSlots, 1);
        assertEq(side.lockedFirst, 1_057_291_304 + LOT_CLOSING);
        assertEq(settlement.budgetUsed(STOCK, 1), _position(bob, STOCK).usage + side.lockedFirst);
        _expectOpenRevert(carol, STOCK, false, 10, STOCK_BASE, IDeskBook.SideFull.selector);

        // The fill takes the place the lock held, and the position is counted in the room's stead.
        Fill memory fill = _fill(orderLock.orderHash, STOCK_BASE, 100, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.settleLocked(order, orderLock, fill, deskSig, riskSig);
        side = _side(STOCK, false);
        assertEq(side.positions, 2);
        assertEq(side.counted, 2);
        assertEq(side.lockedSlots, 0);
        assertEq(side.lockedFirst, 0);
        assertEq(side.lockedSecond, 0);
        assertEq(_position(alice, STOCK).usage, 1_057_291_304 + LOT_CLOSING);
    }

    /// @dev A lock that would open a position is refused where the side has no place left. The places that
    /// positions hold and the places that other locks hold count together, here as at a fill.
    function test_RevertWhen_LockingAnOrderThatWouldOpenOnAFullSide() public {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.SidePositions, 0, 1);
        _trade(bob, STOCK, false, 10, STOCK_BASE, 3000);

        Order memory order = _order(alice, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        OrderLock memory orderLock =
            OrderLock(settlement.hashOrder(order), 100, STOCK_BASE, FX_BASE, block.timestamp, block.timestamp + 30);
        bytes32 lockDigest = settlement.hashOrderLock(orderLock);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        bytes memory deskSig = _sign(deskKey, lockDigest);
        bytes memory riskSig = _sign(riskKey, lockDigest);
        vm.expectRevert(IDeskBook.SideFull.selector);
        settlement.lock(order, clientSig, orderLock, deskSig, riskSig);
        // Bob holds the one place, and a lock on an order of his that adds to his position needs none.
        assertEq(_side(STOCK, false).positions, 1);
        assertEq(_side(STOCK, false).lockedSlots, 0);
    }

    /// @dev The least margin a position carries: a client's own fill leaves no less, in any symbol. Without
    /// it one grant of the faucet fills every place on a side with positions of a few dollars.
    function test_AClientsFillLeavesNoPositionBelowTheLeastMargin() public {
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.MinMargin, 0, LEAST_MARGIN);

        // A hundred shares at full leverage carry 476.55 by the order's rate. The fill posts what is missing
        // of the least margin with it, out of the account's free collateral: a rate that reached the amount
        // at one price and one size would fall short at a better price and for a part of the order.
        address small = _trader("small", 5000 * USD);
        _trade(small, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        assertEq(_position(small, STOCK).margin, LEAST_MARGIN);
        assertEq(vault.locked(small), LEAST_MARGIN);
        // It is posted once: a hundred more at the same rate post their own share and no more.
        _trade(small, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        assertEq(_position(small, STOCK).margin, LEAST_MARGIN + LOT_MARGIN);

        // Three hundred carry 1,429.65.
        Order memory order;
        Fill memory fill;
        bytes memory deskSig;
        bytes memory riskSig;
        bytes memory clientSig;
        _trade(alice, STOCK, true, 300, STOCK_BASE, LOT_MIN_BPS);
        assertEq(_position(alice, STOCK).margin, 1_429_641_145);
        // Selling a hundred would leave 953.10: the client closes more, or all of it.
        order = _order(alice, STOCK, false, 100, STOCK_BASE, 0);
        fill = _fillOf(order, STOCK_BASE, 100);
        (deskSig, riskSig) = _deskAndRisk(fill);
        clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.BelowLeastMargin.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        // An order for all of it may be filled in parts: what stands between two fills is on its way out.
        order = _order(alice, STOCK, false, 300, STOCK_BASE, 0);
        _settle(order, _fillOf(order, STOCK_BASE, 200));
        assertEq(_position(alice, STOCK).size, 100);
        assertLt(_position(alice, STOCK).margin, LEAST_MARGIN);
        _settle(order, _fillOf(order, STOCK_BASE, 100));
        assertEq(_position(alice, STOCK).size, 0);

        // The same rule in the currency pair: 20,000 dollars at 4% carry 800, and the fill posts 1,000.
        _trade(small, FX, true, 20_000, FX_BASE, 400);
        assertEq(_position(small, FX).margin, LEAST_MARGIN);
        _trade(bob, FX, true, 30_000, FX_BASE, 400);
        order = _order(bob, FX, false, 10_000, FX_BASE, 0);
        fill = _fill(settlement.hashOrder(order), FX_BASE, 10_000, FX_BASE);
        (deskSig, riskSig) = _deskAndRisk(fill);
        clientSig = _sign(keyOf[bob], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.BelowLeastMargin.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    /// @dev F-02 (e) of the independent review. A short that carries the margin for the whole single-symbol
    /// scenario uses nothing of its side's budget, at any size. The disaster scenario goes further than its
    /// margin: each side of a stock has a second cap against it.
    function test_TheSecondCapHoldsASideAgainstTheDisasterScenario() public {
        address[] memory whales = _fourWhales();
        address whale = whales[0];
        IDeskBook.Position memory p = _position(whale, STOCK);
        assertEq(p.usage, 0);
        assertEq(settlement.budgetUsed(STOCK, 1), 0);
        // To 7,618 in the disaster scenario each is short of 11 dollars a share.
        assertEq(limits.terms(STOCK).disasterHigh, 7618 * YEN);
        assertEq(
            p.secondUsage, DeskMath.stockCount(false, 6750, STOCK_BASE, p.margin, 7618 * YEN, 7618 * YEN, FX_BASE, 50)
        );
        uint256 second = _side(STOCK, false).secondTotal;
        assertEq(second, 4 * p.secondUsage);
        assertGt(second, 297_000 * USD);
        assertLe(second, 300_000 * USD);

        vm.warp(block.timestamp + 1);
        Order memory order = _order(whale, STOCK, false, 300, STOCK_BASE, 7255);
        Fill memory fill = _fillOf(order, STOCK_BASE, 300);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[whale], settlement.hashOrder(order));
        vm.expectPartialRevert(IDeskBook.SecondCapFull.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        // The other side has a second cap of its own.
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
    }
}

/// @notice A side that stands over its budget, and what brings it back.
contract OverBudgetTest is CountHelpers {
    /// @dev F-39. One account's share of a budget was held at entry only, and then a quarter of the limit out,
    /// which a position outgrew with every step after the first. It is held against the scenario from the far end
    /// of the day's band now: the review's newcomer, 5,000 shares with 73% margin, is refused at entry, and what
    /// is taken stays inside the share through every step of the day, to the band's far end.
    function test_F39_APositionIsHeldToOneAccountsShareAgainstTheScenarioFromTheFarEndOfTheDaysBand() public {
        address[] memory shorts = _fullShortSide();
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.AccountShare, 0, 2000);
        Terms memory t = limits.terms(STOCK);
        assertEq(t.accountBudget, 12_000 * USD);
        address large = _trader("large", 300_000 * USD);
        _expectOpenRevertAt(large, STOCK, false, 5000, STOCK_BASE, 7300, IDeskBook.AccountShareExceeded.selector);
        // The most that 73% margin takes within the share there: 1,681 shares.
        _expectOpenRevertAt(large, STOCK, false, 1700, STOCK_BASE, 7300, IDeskBook.AccountShareExceeded.selector);
        vm.warp(block.timestamp + 1);
        _trade(large, STOCK, false, 1600, STOCK_BASE, 7300);
        assertEq(_position(large, STOCK).usage, 0, "it uses nothing at entry");
        _stepsToTheFarEnd(shorts, large, t.accountBudget);
    }

    /// @dev The review's second case: with margin to a quarter of the limit beyond the scenario the old check took
    /// any size. Against the far end of the day's band 78% margin takes 1,977 shares at the most.
    function test_F39_MoreMarginDoesNotTakeAnySizePastTheShare() public {
        address[] memory shorts = _fullShortSide();
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.AccountShare, 0, 2000);
        Terms memory t = limits.terms(STOCK);
        address large = _trader("large", 300_000 * USD);
        _expectOpenRevertAt(large, STOCK, false, 5000, STOCK_BASE, 7800, IDeskBook.AccountShareExceeded.selector);
        _expectOpenRevertAt(large, STOCK, false, 2000, STOCK_BASE, 7800, IDeskBook.AccountShareExceeded.selector);
        vm.warp(block.timestamp + 1);
        _trade(large, STOCK, false, 1900, STOCK_BASE, 7800);
        _stepsToTheFarEnd(shorts, large, t.accountBudget);
    }

    /// @dev Steps of the price inside the day's band, each counted, to its far end: what the position uses stays
    /// inside one account's share after each, a step of the exchange's limits included.
    function _stepsToTheFarEnd(address[] memory shorts, address large, uint256 share) internal {
        address[] memory all = new address[](shorts.length + 1);
        for (uint256 i = 0; i < shorts.length; ++i) {
            all[i] = shorts[i];
        }
        all[shorts.length] = large;
        uint256 high = limits.terms(STOCK).high;
        for (uint256 price = STOCK_BASE + 170 * YEN;; price += 170 * YEN) {
            if (price > high) price = high;
            _stepTo(STOCK, price);
            settlement.recount(STOCK, false, all);
            assertLe(_position(large, STOCK).usage, share, "one account uses more than one account's share");
            if (price == high) break;
        }
        assertGt(_position(large, STOCK).usage, 0, "the steps were counted");
    }

    /// @dev The whole rule on one side of a stock: the count after an announcement finds the side over, each
    /// position may be reduced by the side's share and no more, and once the side is inside nobody is.
    function test_ASideOverItsBudgetComesBackByEachPositionsShare() public {
        address[] memory shorts = _fullShortSide();
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);

        // Tomorrow's base is 3,500: every short has 82 yen a share further to go.
        _announce(STOCK, 3500 * YEN);
        // Not while the count is going on.
        address[] memory some = new address[](3);
        (some[0], some[1], some[2]) = (shorts[0], shorts[1], shorts[2]);
        settlement.recount(STOCK, false, some);
        _expectBudgetRevert(shorts[0], STOCK, 10, 3500 * YEN, IDeskBook.CountNotComplete.selector);
        settlement.recount(STOCK, false, shorts);

        uint256 used = settlement.budgetUsed(STOCK, 1);
        assertEq(used, 62_844_361_145);
        // 2,844 over 62,844: each short may be reduced by 4.53% of its size, rounded up.
        IDeskBook.Side memory side = _side(STOCK, false);
        assertEq(side.giveUpBps, 453);
        assertEq(_share(shorts[0], STOCK), 51);

        _expectBudgetRevert(shorts[0], STOCK, 52, 3500 * YEN, IDeskBook.MoreThanItsShare.selector);
        // Not away from the price the count was made from: a quarter of the limit is 175 yen.
        _expectBudgetRevert(shorts[0], STOCK, 51, 3676 * YEN, IDeskBook.NotNearTheCountedClose.selector);
        _expectBudgetRevert(shorts[0], STOCK, 51, 3324 * YEN, IDeskBook.NotNearTheCountedClose.selector);
        // Not the side that stands inside, and nobody who holds nothing.
        _expectBudgetRevert(alice, STOCK, 5, 3500 * YEN, IDeskBook.NotOverBudget.selector);
        _expectBudgetRevert(bob, STOCK, 1, 3500 * YEN, IDeskBook.NoPosition.selector);
        _reduceOneWithoutAHedge(shorts[0]);

        _reduceOneAndCheckWhatItCosts(shorts[0]);

        // Nobody twice in one count.
        _expectBudgetRevert(shorts[0], STOCK, 1, 3500 * YEN, IDeskBook.AlreadyReducedInThisCount.selector);
        for (uint256 i = 1; i < shorts.length; ++i) {
            _reduceForBudget(shorts[i], STOCK, 51, 3500 * YEN);
        }
        assertLe(settlement.budgetUsed(STOCK, 1), 60_000 * USD, "the side is back inside its budget");
        _assertSolvent();
    }

    /// @dev The reduction itself: no fee, the margin of the part that was closed is released, and the loss
    /// comes out of it.
    function _reduceOneAndCheckWhatItCosts(address account) internal {
        uint256 insurance = vault.insuranceFund();
        uint256 collateral = vault.free(account) + vault.locked(account);
        uint256 margin = _position(account, STOCK).margin;
        int256 pnl = DeskMath.pnl(false, 51, STOCK_BASE, 3500 * YEN, FX_BASE);
        (uint256 nonce, Fill memory fill) = _budgetFill(account, STOCK, 51, 3500 * YEN);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectEmit(address(settlement));
        emit IDeskBook.ForceReduced(account, STOCK, 51, 3500 * YEN, FX_BASE, fill.hedgeRef, pnl, 0);
        settlement.reduceForBudget(account, STOCK, nonce, fill, deskSig, riskSig);

        IDeskBook.Position memory p = _position(account, STOCK);
        assertEq(p.size, -1064);
        assertEq(p.margin, margin - (margin * 51) / 1115);
        assertTrue(p.budgetReduced);
        assertEq(vault.insuranceFund(), insurance, "a reduction for the budget carries no fee");
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(vault.free(account) + vault.locked(account), collateral - uint256(-pnl));
    }

    function _reduceOneWithoutAHedge(address account) internal {
        (uint256 nonce, Fill memory fill) = _budgetFill(account, STOCK, 51, 3500 * YEN);
        fill.hedgeRef = bytes32(0);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.NoHedge.selector);
        settlement.reduceForBudget(account, STOCK, nonce, fill, deskSig, riskSig);
    }

    /// @dev The race. The desk closes its hedge for a reduction for the budget before the fill reaches the
    /// chain. Margin that brought the side back inside in between made the fill fail, and the desk put its
    /// hedge back at its own cost. So the desk locks the reduction first, while the side stands over, and
    /// margin that lands after the lock does not stop it. The time to add margin is before the lock.
    function test_MarginAddedAfterTheLockDoesNotStopAReductionForTheBudget() public {
        address[] memory shorts = _fullShortSide();
        _announce(STOCK, 3500 * YEN);
        settlement.recount(STOCK, false, shorts);
        uint256 over = settlement.budgetUsed(STOCK, 1) - 60_000 * USD;
        uint256 margin = _position(shorts[0], STOCK).margin;

        // Without a lock: the owner's margin lands between the desk's hedge and its fill, and the fill fails.
        uint256 unlocked = vm.snapshotState();
        vm.prank(shorts[0]);
        settlement.addMargin(STOCK, over);
        _expectBudgetRevert(shorts[0], STOCK, 51, 3500 * YEN, IDeskBook.NotOverBudget.selector);
        vm.revertToState(unlocked);

        // With it: the lock is made while the side stands over, the same margin lands, and the fill settles.
        Fill memory locked = _lockBudgetReduction(shorts[0], STOCK, 51, 3500 * YEN);
        IDeskBook.Position memory p = _position(shorts[0], STOCK);
        assertEq(p.reduceUnits, 51);
        assertEq(p.reduceUntil, locked.deadline);
        assertEq(p.lockedFor, 1, "a lock for the budget");
        vm.prank(shorts[0]);
        settlement.addMargin(STOCK, over);
        assertEq(settlement.budgetUsed(STOCK, 1), 60_000 * USD, "the side is back inside its budget");
        _reduceForBudget(shorts[0], STOCK, 51, 3500 * YEN);

        p = _position(shorts[0], STOCK);
        assertEq(p.size, -1064);
        // What was added stays with the position: the part that was closed took its share of the margin.
        assertEq(p.margin, (margin + over) - ((margin + over) * 51) / 1115);
        assertEq(p.reduceUntil, 0, "one fill ends the lock");
        assertEq(p.lockedFor, 0);
        assertTrue(p.budgetReduced);
        // Nobody else is reduced: the side stands inside, and nothing is locked for it either.
        _expectBudgetRevert(shorts[1], STOCK, 51, 3500 * YEN, IDeskBook.NotOverBudget.selector);
        _expectBudgetLockRevert(shorts[1], STOCK, 51, 3500 * YEN, IDeskBook.NotOverBudget.selector);
        _assertSolvent();
    }

    /// @dev A lock for the budget asks everything the reduction asks, but for the hedge.
    function test_RevertWhen_LockingAReductionForTheBudgetThatTheRuleDoesNotAllow() public {
        address[] memory shorts = _fullShortSide();
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        // Inside its budget there is nothing to lock.
        _expectBudgetLockRevert(shorts[0], STOCK, 51, STOCK_BASE, IDeskBook.NotOverBudget.selector);
        _announce(STOCK, 3500 * YEN);
        // Not while the count is going on.
        _expectBudgetLockRevert(shorts[0], STOCK, 51, 3500 * YEN, IDeskBook.CountNotComplete.selector);
        settlement.recount(STOCK, false, shorts);

        // No more than the position's share, and not nothing.
        _expectBudgetLockRevert(shorts[0], STOCK, 52, 3500 * YEN, IDeskBook.MoreThanItsShare.selector);
        _expectBudgetLockRevert(shorts[0], STOCK, 0, 3500 * YEN, IDeskBook.ExceedsPosition.selector);
        // Not away from the price the count was made from, where the reduction itself would be refused.
        _expectBudgetLockRevert(shorts[0], STOCK, 51, 3676 * YEN, IDeskBook.NotNearTheCountedClose.selector);
        // Not on the side that stands inside, and not for somebody who holds nothing.
        _expectBudgetLockRevert(alice, STOCK, 5, 3500 * YEN, IDeskBook.NotOverBudget.selector);
        _expectBudgetLockRevert(bob, STOCK, 1, 3500 * YEN, IDeskBook.NoPosition.selector);

        // Not for a position that was reduced in this count: a lock is no second reduction.
        _lockBudgetReduction(shorts[0], STOCK, 51, 3500 * YEN);
        _reduceForBudget(shorts[0], STOCK, 51, 3500 * YEN);
        _expectBudgetLockRevert(shorts[0], STOCK, 1, 3500 * YEN, IDeskBook.AlreadyReducedInThisCount.selector);
        _expectBudgetRevert(shorts[0], STOCK, 1, 3500 * YEN, IDeskBook.AlreadyReducedInThisCount.selector);
    }

    /// @dev A lock takes no more than its size, and it is over when its time is: then the side must stand
    /// over again for anything to be taken.
    function test_ALockForTheBudgetTakesNoMoreThanWasLockedAndOnlyInItsTime() public {
        address[] memory shorts = _fullShortSide();
        _announce(STOCK, 3500 * YEN);
        settlement.recount(STOCK, false, shorts);
        uint256 over = settlement.budgetUsed(STOCK, 1) - 60_000 * USD;
        Fill memory locked = _lockBudgetReduction(shorts[0], STOCK, 51, 3500 * YEN);
        vm.prank(shorts[4]);
        settlement.addMargin(STOCK, over);

        // One unit more than was locked is a reduction without a lock, and the side stands inside now.
        _expectBudgetRevert(shorts[0], STOCK, 52, 3500 * YEN, IDeskBook.NotOverBudget.selector);
        // The price is asked again under the lock: it is the price of the hedge.
        _expectBudgetRevert(shorts[0], STOCK, 51, 3676 * YEN, IDeskBook.NotNearTheCountedClose.selector);
        assertEq(_position(shorts[0], STOCK).reduceUnits, 51, "a fill that is refused ends no lock");

        // A second after its deadline the lock is over by itself. At its deadline it still stands, and less
        // than was locked is inside it: the hedge may have traded in part.
        vm.warp(locked.deadline + 1);
        _expectBudgetRevert(shorts[0], STOCK, 51, 3500 * YEN, IDeskBook.NotOverBudget.selector);
        vm.warp(locked.deadline);
        _reduceForBudget(shorts[0], STOCK, 40, 3500 * YEN);
        assertEq(_position(shorts[0], STOCK).size, -1075);
        assertEq(_position(shorts[0], STOCK).reduceUntil, 0, "a part ends the lock as the whole does");
    }

    /// @dev A lock is for the reduction it was made for. Under a lock for the budget a reduction by force
    /// does not pass: it takes a fee, and the position may meet the margin rule.
    function test_ALockForTheBudgetIsNoneForAReductionByForce() public {
        address[] memory shorts = _fullShortSide();
        _announce(STOCK, 3500 * YEN);
        settlement.recount(STOCK, false, shorts);
        _lockBudgetReduction(shorts[0], STOCK, 51, 3500 * YEN);
        // The owner brings the margin to where it reaches tomorrow's band: the margin rule asks nothing.
        vm.prank(shorts[0]);
        settlement.addMargin(STOCK, 3000 * USD);
        assertFalse(settlement.isReducible(shorts[0], STOCK, 3500 * YEN, FX_BASE));

        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.FORCE_REDUCE(), shorts[0], STOCK, 3500 * YEN, 51, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.NotReducible.selector);
        settlement.forceReduce(shorts[0], STOCK, nonce, fill, deskSig, riskSig);

        // The lock still stands for what it was made for, and no fee is taken.
        uint256 insurance = vault.insuranceFund();
        _reduceForBudget(shorts[0], STOCK, 51, 3500 * YEN);
        assertEq(vault.insuranceFund(), insurance);
    }

    /// @dev And the other way round: a lock that was made for the margin rule lets no reduction for the
    /// budget pass on a side that stands inside.
    function test_ALockForTheMarginRuleIsNoneForTheBudget() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _announce(STOCK, 2900 * YEN);
        settlement.recount(STOCK, true, _one(alice));
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.LOCK_REDUCTION(), alice, STOCK, 2900 * YEN, 64, FX_BASE);
        fill.hedgeRef = bytes32(0);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.lockReduction(alice, STOCK, nonce, fill, deskSig, riskSig);
        assertEq(_position(alice, STOCK).lockedFor, 0, "a lock by force");

        _expectBudgetRevert(alice, STOCK, 5, 2900 * YEN, IDeskBook.NotOverBudget.selector);
        assertEq(_position(alice, STOCK).reduceUnits, 64, "a fill that is refused ends no lock");
    }

    /// @dev A side can stand inside its budget and over its second cap. Its positions carry the margin for
    /// the whole single-symbol scenario, so they use next to nothing of the budget, and the disaster scenario
    /// goes further than their margin. Then the share that each position gives up is that of the second cap.
    function test_ASideOverItsSecondCapAloneComesBackByThatCapsShare() public {
        address[] memory whales = _fourWhales();
        assertLe(_side(STOCK, false).secondTotal, 300_000 * USD);

        // Tomorrow's base is 3,500: the disaster scenario ends 82 yen a share further up, at 7,700.
        _announce(STOCK, 3500 * YEN);
        settlement.recount(STOCK, false, whales);
        assertEq(limits.terms(STOCK).disasterHigh, 7700 * YEN);
        IDeskBook.Side memory side = _side(STOCK, false);
        uint256 second = side.secondTotal;
        assertGt(second, 300_000 * USD, "over the second cap");
        assertLe(settlement.budgetUsed(STOCK, 1), 60_000 * USD, "inside the budget");
        assertEq(side.giveUpBps, ((second - 300_000 * USD) * BPS + second - 1) / second);
        assertGt(side.giveUpBps, 0);

        // No more than that share, and with it the side is back inside its second cap.
        for (uint256 i = 0; i < whales.length; ++i) {
            uint256 share = _share(whales[i], STOCK);
            _expectBudgetRevert(whales[i], STOCK, share + 1, 3500 * YEN, IDeskBook.MoreThanItsShare.selector);
            _reduceForBudget(whales[i], STOCK, share, 3500 * YEN);
        }
        assertLe(_side(STOCK, false).secondTotal, 300_000 * USD, "the side is back inside its second cap");
        _assertSolvent();
    }

    /// @dev Once enough was reduced, or enough margin added, the side stands inside and the rest keep what
    /// they hold.
    function test_NobodyIsReducedOnceTheSideIsInside() public {
        address[] memory shorts = _fullShortSide();
        _announce(STOCK, 3500 * YEN);
        settlement.recount(STOCK, false, shorts);
        uint256 over = settlement.budgetUsed(STOCK, 1) - 60_000 * USD;

        // Margin added lowers what a position uses one for one: the cure that needs no reduction.
        vm.prank(shorts[4]);
        settlement.addMargin(STOCK, over);
        assertEq(settlement.budgetUsed(STOCK, 1), 60_000 * USD);
        _expectBudgetRevert(shorts[0], STOCK, 51, 3500 * YEN, IDeskBook.NotOverBudget.selector);
    }

    /// @dev Anyone may hold a side against its caps again. Within one count that never lowers the share, or
    /// the positions that are reduced last would give less than those reduced first, and the side would
    /// stay over.
    function test_TheShareDoesNotFallWhileASideIsBeingReduced() public {
        address[] memory shorts = _fullShortSide();
        _announce(STOCK, 3500 * YEN);
        settlement.recount(STOCK, false, shorts);
        _reduceForBudget(shorts[0], STOCK, 51, 3500 * YEN);
        _reduceForBudget(shorts[1], STOCK, 51, 3500 * YEN);

        vm.prank(makeAddr("a stranger"));
        settlement.recount(STOCK, false, _none());
        assertEq(_side(STOCK, false).giveUpBps, 453);
        _reduceForBudget(shorts[2], STOCK, 51, 3500 * YEN);
    }

    /// @dev A new count of the side is a new measure: a position that was reduced in the last one may be
    /// reduced again if the side stands over once more.
    function test_ANewCountOfTheSideIsANewMeasure() public {
        address[] memory shorts = _fullShortSide();
        _announce(STOCK, 3500 * YEN);
        settlement.recount(STOCK, false, shorts);
        for (uint256 i = 0; i < shorts.length; ++i) {
            _reduceForBudget(shorts[i], STOCK, 51, 3500 * YEN);
        }
        _expectBudgetRevert(shorts[0], STOCK, 1, 3500 * YEN, IDeskBook.NotOverBudget.selector);

        _announce(STOCK, 3550 * YEN);
        settlement.recount(STOCK, false, shorts);
        assertGt(settlement.budgetUsed(STOCK, 1), 60_000 * USD);
        assertFalse(_position(shorts[0], STOCK).budgetReduced);
        _reduceForBudget(shorts[0], STOCK, _share(shorts[0], STOCK), 3550 * YEN);
    }

    /// @dev The desk's takeover book is the desk's own position. While it holds anything on a side, no
    /// client of that side is reduced for the budget.
    function test_TheDesksOwnBookIsClosedBeforeAnyClientIsReduced() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        // Carol carries twice the margin: the lock that wipes out bob leaves her equity.
        _trade(carol, STOCK, false, 100, STOCK_BASE, 2 * LOT_MIN_BPS);
        _setState(STOCK, State.Frozen, Lock.Up);
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, FX_BASE);
        _roll(1, STOCK, STOCK_HIGH);
        (uint256 nonce, Fill memory fill) = _forcedFill(settlement.TAKE_OVER(), bob, STOCK, 4818 * YEN, 100, FX_BASE);
        fill.hedgeRef = bytes32(0);
        fill.path = 0;
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.takeOver(bob, STOCK, nonce, fill, deskSig, riskSig);
        settlement.recount(STOCK, false, _one(carol));
        assertTrue(_complete(STOCK, false));

        // The capital falls to a hundredth: the side stands far over a budget of 600.
        vm.prank(ops.riskSigner);
        limits.tightenLimit(DeskLimits.Limit.Capital, 0, 20_000 * USD);
        settlement.recount(STOCK, false, _none());
        assertGt(_side(STOCK, false).giveUpBps, 0);
        _expectBudgetRevert(carol, STOCK, 10, 4118 * YEN, IDeskBook.TakeoverBookFirst.selector);
        _expectBudgetLockRevert(carol, STOCK, 10, 4118 * YEN, IDeskBook.TakeoverBookFirst.selector);

        // The desk closes its book at a real price, and then the client's share is due.
        (nonce, fill) = _forcedFill(settlement.SETTLE_TAKEOVER_SHORT(), address(0), STOCK, 4200 * YEN, 100, FX_BASE);
        (deskSig, riskSig) = _deskAndRisk(fill);
        settlement.settleTakeover(STOCK, false, nonce, fill, deskSig, riskSig);
        settlement.recount(STOCK, false, _none());
        _reduceForBudget(carol, STOCK, _share(carol, STOCK), 4200 * YEN);
    }
}

/// @notice The cases of F-02 of the independent review, as the reviewer's own tests play them. Each of the
/// reviewer's tests stated a property that failed. Where the rule adds a step of its own, a count or a
/// reduction, the test takes that step, and the property holds.
contract BudgetAcrossDaysTest is CountHelpers {
    /// @dev F-02 (a), lead S-1. Shorts sold at 69% of the way to the upper limit were counted to the scenario
    /// price of the morning's base, and filled the side by that count. The stock closed where they sold, and
    /// from the next morning the scenario cost 105,231 against a budget of 60,000.
    function test_F02_ShortsSoldAboveTheBaseAreCountedFromWhereTheySold() public {
        _wholeBudgetForOneAccount();
        uint256 price = 3901 * YEN;
        address[] memory accounts = _traders("short", 5, 20_000 * USD);
        // Nothing opens that far from the count before the side is counted from there.
        _expectOpenRevert(accounts[0], STOCK, false, 897, price, IDeskBook.CountBehindThePrice.selector);
        _stepTo(STOCK, price);
        for (uint256 i = 0; i < accounts.length; ++i) {
            _openAtFullLeverage(accounts[i], STOCK, false, 897, price);
        }
        uint256 budget = limits.budgetOf(STOCK);
        assertLe(settlement.budgetUsed(STOCK, 1), budget);
        assertGt(settlement.budgetUsed(STOCK, 1), (budget * 99) / 100, "the side is full by the contract's count");
        _expectOpenRevertAt(
            alice,
            STOCK,
            false,
            100,
            price,
            _minMarginBps(STOCK, false, 100, price, FX_BASE),
            IDeskBook.BudgetFull.selector
        );

        _newDay(1);
        _roll(1, STOCK, price);

        _noneReducible(STOCK, accounts, price);
        uint256 cost = _scenarioCost(STOCK, accounts);
        assertEq(cost, 58_995_318_800);
        assertLe(cost, budget, "one day later the single-symbol scenario costs more than the budget");
    }

    /// @dev F-02 (c), lead L-K. On a day with a four-times limit the margin reaches further than the
    /// scenario price, a short used next to no budget, and one account inside its share cost 233,529 from
    /// the next day's base. Nothing opens on that side of such a day now.
    function test_F02_NothingOpensOnTheWideSideOfAFourTimesDay() public {
        _newDay(1);
        _roll(1, STOCK, STOCK_HIGH);
        _newDay(2);
        _roll(2, STOCK, _symbolDay(STOCK).high);
        vm.prank(ops.riskSigner);
        limits.setExpandedLimit(STOCK, true);
        assertTrue(limits.terms(STOCK).wideUp);

        address one = _trader("one account", 300_000 * USD);
        _expectOpenRevert(one, STOCK, false, 6000, 4818 * YEN, IDeskBook.WideSideOfAFourTimesDay.selector);
        // The other side of that day is as on any day.
        _trade(one, STOCK, true, 100, 4818 * YEN, 3000);
    }

    /// @dev F-02 (d), lead L-Q. The index was counted on the notional at entry. Shorts with 23% margin fill
    /// the budget, the index closes at its upper limit, none of them may be reduced for its margin, and the
    /// gap from the new base cost 69,152. The side is counted at the new base now, stands over, and each
    /// position comes down by the side's share.
    function test_F02_AnIndexSideThatALimitDayTookOverItsBudgetComesBack() public {
        address[] memory accounts = _traders("index short", 5, 30_000 * USD);
        for (uint256 i = 0; i < accounts.length; ++i) {
            vm.warp(block.timestamp + 1);
            _trade(accounts[i], INDEX, false, 291, INDEX_BASE, 2300);
        }
        uint256 budget = limits.budgetOf(INDEX);
        assertGt(settlement.budgetUsed(INDEX, 1), (budget * 99) / 100, "the side is full by the contract's count");

        uint256 close = _symbolDay(INDEX).high;
        _newDay(1);
        _roll(1, INDEX, close);
        _noneReducible(INDEX, accounts, close);
        // The same units are worth 16% more at the new base, and so is what they use.
        assertEq(settlement.budgetUsed(INDEX, 1), 69_369_604_959);
        assertGt(_scenarioCost(INDEX, accounts), budget, "as the review found it: over, and none reducible");

        settlement.recount(INDEX, false, _none());
        assertEq(_side(INDEX, false).giveUpBps, 1351);
        _expectBudgetRevert(accounts[0], INDEX, 41, close, IDeskBook.MoreThanItsShare.selector);
        // The first of them under a lock, as the desk does it: the index has the same lock as a stock.
        _expectBudgetLockRevert(accounts[0], INDEX, 41, close, IDeskBook.MoreThanItsShare.selector);
        _lockBudgetReduction(accounts[0], INDEX, 40, close);
        for (uint256 i = 0; i < accounts.length; ++i) {
            vm.warp(block.timestamp + 1);
            _reduceForBudget(accounts[i], INDEX, 40, close);
        }
        _expectBudgetLockRevert(accounts[0], INDEX, 1, close, IDeskBook.NotOverBudget.selector);
        assertLe(settlement.budgetUsed(INDEX, 1), budget);
        _expectBudgetRevert(accounts[0], INDEX, 1, close, IDeskBook.NotOverBudget.selector);

        uint256 cost = _scenarioCost(INDEX, accounts);
        assertEq(cost, 59_037_563_385);
        assertLe(cost, budget, "after one limit day the gap costs more than the budget");
    }

    /// @dev F-02 (f), lead S-3. The currency pair's loss is paid in dollars at the rate after the gap. The
    /// count took 6% of a long's dollars; a full long side that an ordinary day had brought to maintenance
    /// cost 67,316 in the gap of 8%, and none was reducible.
    ///
    /// A long owes yen, and what they are worth in dollars grows as the rate falls. The count and the
    /// maintenance rule both take that worth now. After the day down the side stands 1.9% over, each long
    /// gives up that share, and the gap costs no more than the budget.
    function test_F02_PairLongsCostNoMoreThanTheBudgetWhenTheGapComesAtMaintenance() public {
        address[] memory accounts = _traders("pair long", 5, 10_000 * USD);
        for (uint256 i = 0; i < accounts.length; ++i) {
            vm.warp(block.timestamp + 1);
            _trade(accounts[i], FX, true, 176_400, FX_BASE, 400);
        }
        uint256 budget = limits.budgetOf(FX);
        assertEq(settlement.budgetUsed(FX, 0), 59_976 * USD);

        // An ordinary day down by 1.92%: every long is at maintenance and none is below it.
        uint256 close = 1_566_600;
        vm.warp(START + DAY);
        _attest(0);
        _roll(1, FX, close);
        _noneReducible(FX, accounts, close);
        // One more tick down and they are. The review's close, 156.599, is past that.
        assertTrue(settlement.isReducible(accounts[0], FX, close - 100, close - 100));
        assertGt(_gapCost(accounts), budget, "at maintenance the gap costs more than the budget");

        // The yen the longs owe are worth more dollars at the lower rate: the side stands over.
        assertEq(settlement.budgetUsed(FX, 0), 61_151_324_397);
        settlement.recount(FX, true, _none());
        assertEq(_side(FX, true).giveUpBps, 189);
        for (uint256 i = 0; i < accounts.length; ++i) {
            vm.warp(block.timestamp + 1);
            _reduceForBudget(accounts[i], FX, _share(accounts[i], FX), close);
        }
        assertLe(settlement.budgetUsed(FX, 0), budget);

        uint256 cost = _gapCost(accounts);
        assertEq(cost, 59_064_960_155);
        assertLe(cost, budget, "the one-shot gap of the currency pair costs more than the budget");
    }

    /// @dev What a fall of the pair by the scenario move from today's base costs beyond the margins. The
    /// pair's loss converts at its own price: here the price after the gap.
    function _gapCost(address[] memory accounts) internal view returns (uint256 cost) {
        Terms memory t = limits.terms(FX);
        for (uint256 i = 0; i < accounts.length; ++i) {
            IDeskBook.Position memory p = _position(accounts[i], FX);
            // forge-lint: disable-next-line(unsafe-typecast)
            int256 pnl = DeskMath.pnl(true, uint256(int256(p.size)), p.entryPrice, t.scenarioLow, t.scenarioLow);
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 loss = uint256(-pnl);
            if (loss > p.margin) cost += loss - p.margin;
        }
    }

    /// @dev The property behind the count of the pair's long side, for any margin and any path: a long that
    /// may not be reduced at a rate costs no more than it is counted for at that rate when the gap comes.
    /// Counting the dollars it was opened for fails this for every long that has lost anything, and the
    /// more margin a long carries, the further it can fall before it may be reduced.
    function testFuzz_APairLongThatMayNotBeReducedCostsNoMoreThanItsCountInTheGap(uint256 marginBps, uint256 rate)
        public
    {
        marginBps = bound(marginBps, 400, 6000);
        address long = _trader("long", 200_000 * USD);
        _trade(long, FX, true, 100_000, FX_BASE, marginBps);
        IDeskBook.Position memory p = _position(long, FX);

        // Any rate from a third below the entry to a tenth above it, over as many days as that takes.
        rate = bound(rate, (FX_BASE * 2) / 3, (FX_BASE * 11) / 10);
        vm.assume(!settlement.isReducible(long, FX, rate, rate));

        uint256 afterTheGap = (rate * 9200) / BPS;
        int256 equity = int256(uint256(p.margin)) + DeskMath.pnl(true, 100_000, p.entryPrice, afterTheGap, afterTheGap);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 cost = equity < 0 ? uint256(-equity) : 0;
        // The count at that rate: what the yen it owes are worth there, times 8.7% and the cost of closing,
        // less maintenance.
        uint256 counted = DeskMath.usageByRate(
            DeskMath.toUsdUp(100_000 * uint256(p.entryPrice), rate), DeskMath.pairLongScenarioBps(800) + 10, 200
        );
        assertLe(cost, counted, "a long that may not be reduced costs more than its count");
    }
}

/// @notice Parts of the second version that no test of the repository held when the independent review took
/// each out of a copy: the review's tests of them, at sizes the share against the far end of the day's band
/// takes, and one more.
contract PartsHeldTest is CountHelpers {
    function _lockClose(address account, uint256 size, uint256 price) internal {
        (uint256 nonce, Fill memory fill) =
            _forcedFill(settlement.LOCK_CLOSE_ON_REQUEST(), account, STOCK, price, size, FX_BASE);
        fill.hedgeRef = bytes32(0);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.lockCloseOnRequest(account, STOCK, nonce, fill, deskSig, riskSig);
    }

    function _request(address trader) internal {
        vm.prank(trader);
        settlement.requestClose(STOCK);
    }

    /// @dev One account's share is held at the lock of an order too, which is the way every hedged order takes:
    /// 1,000 shares with 73% margin are taken, and the lock of 1,000 more is refused.
    function test_TheLockOfAnOpeningIsHeldToTheShare() public {
        _fullShortSide();
        vm.prank(address(timelock));
        limits.setLimit(DeskLimits.Limit.AccountShare, 0, 2000);
        address large = _trader("large", 300_000 * USD);
        vm.warp(block.timestamp + 1);
        _trade(large, STOCK, false, 1000, STOCK_BASE, 7300);
        vm.warp(block.timestamp + 1);
        Order memory order = _order(large, STOCK, false, 1000, STOCK_BASE, 7300);
        order.expiry = block.timestamp + 4;
        OrderLock memory orderLock = OrderLock({
            orderHash: settlement.hashOrder(order),
            size: 1000,
            price: STOCK_BASE,
            fxRate: FX_BASE,
            issuedAt: block.timestamp,
            deadline: block.timestamp + 20
        });
        bytes32 digest = settlement.hashOrderLock(orderLock);
        bytes memory clientSig = _sign(keyOf[large], settlement.hashOrder(order));
        bytes memory deskSig = _sign(deskKey, digest);
        bytes memory riskSig = _sign(riskKey, digest);
        vm.expectPartialRevert(IDeskBook.AccountShareExceeded.selector);
        settlement.lock(order, clientSig, orderLock, deskSig, riskSig);
    }

    /// @dev A position counted from its own price keeps that when more is sold at the count's base.
    function test_AnIncreaseKeepsWhatThePositionWasCountedAgainst() public {
        _wholeBudgetForOneAccount();
        address dave = _trader("dave", 40_000 * USD);
        _trade(dave, STOCK, false, 1000, STOCK_BASE + 170 * YEN, 2500);
        uint256 before = _position(dave, STOCK).usage;
        vm.warp(block.timestamp + 1);
        _trade(dave, STOCK, false, 10, STOCK_BASE, 2500);
        assertTrue(_position(dave, STOCK).countedBeyond);
        assertGe(_position(dave, STOCK).usage, before, "ten more shares took the fill's own scenario out of the count");
    }

    /// @dev A position that goes whole by its owner's own order gives back what the lock of its close held.
    function test_APositionThatIsGoneGivesBackWhatItsLockHeld() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, 5000);
        _request(alice);
        uint256 higher = STOCK_BASE + 100 * YEN;
        uint256 profit = uint256(DeskMath.pnl(true, 100, STOCK_BASE, higher, FX_BASE));
        _lockClose(alice, 100, higher);
        assertEq(vault.creditedLastHour(), profit);
        vm.warp(block.timestamp + 31);
        _trade(alice, STOCK, false, 100, higher, 0);
        assertEq(_position(alice, STOCK).size, 0);
        assertEq(vault.creditedLastHour(), profit, "the hold of a lock stayed beside the profit that was paid");
        assertEq(settlement.reductionHoldOf(alice, STOCK).price, 0);
    }

    /// @dev The lock of a close on request takes some of the position and no more than all of it.
    function test_TheLockOfACloseOnRequestIsHeldToThePosition() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, 5000);
        _request(alice);
        for (uint256 i = 0; i < 2; ++i) {
            uint256 size = i == 0 ? 0 : 101;
            (uint256 nonce, Fill memory fill) =
                _forcedFill(settlement.LOCK_CLOSE_ON_REQUEST(), alice, STOCK, STOCK_BASE, size, FX_BASE);
            fill.hedgeRef = bytes32(0);
            (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
            vm.expectRevert(IDeskBook.ExceedsPosition.selector);
            settlement.lockCloseOnRequest(alice, STOCK, nonce, fill, deskSig, riskSig);
        }
    }
}
