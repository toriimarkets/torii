// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../src/DeskBook.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {DeskSettlement} from "../src/DeskSettlement.sol";
import {Fill, MarginAdd, Order, Session} from "../src/DeskTypes.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {DeskFixture} from "./DeskFixture.sol";

/// @notice `settle`: what a fill does to a position, and every check it must pass, in order.
contract SettleTest is DeskFixture {
    /// @dev 100 shares at 3,418 yen and 159.73 yen to the dollar.
    uint256 internal constant LOT_NOTIONAL = 2_139_861_016;
    /// @dev The loss of 100 shares over one 700 yen limit, at the lowest FX rate of the day's band.
    uint256 internal constant LOT_BAND_MARGIN = 476_347_315;
    /// @dev The smallest margin rate that posts it, and what that rate posts.
    uint256 internal constant LOT_MIN_BPS = 2227;
    uint256 internal constant LOT_MARGIN = 476_547_049;

    // ------------------------------------------------------------------ typed data

    function _domain(address verifier) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Desk"),
                keccak256("1"),
                block.chainid,
                verifier
            )
        );
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", _domain(address(settlement)), structHash));
    }

    /// @dev Each hash is rebuilt here field by field, so that a wrong type string or a wrong field order
    /// in the contract shows.
    function test_TheHashesAreTheEip712Hashes() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, 2500);
        order.reduceOnly = true;
        bytes32 orderStruct = keccak256(
            abi.encode(
                keccak256(
                    "Order(address trader,uint256 symbolId,bool isBuy,uint256 size,uint256 worstPrice,uint256 marginBps,bool reduceOnly,uint256 expiry,uint256 nonce,bytes32 originId)"
                ),
                order.trader,
                order.symbolId,
                order.isBuy,
                order.size,
                order.worstPrice,
                order.marginBps,
                order.reduceOnly,
                order.expiry,
                order.nonce,
                order.originId
            )
        );
        assertEq(settlement.hashOrder(order), _digest(orderStruct), "order");

        Fill memory fill = _fillOf(order, STOCK_BASE, 40);
        bytes32 fillStruct = keccak256(
            abi.encode(
                keccak256(
                    "Fill(bytes32 orderHash,uint256 price,uint256 size,uint256 fxRate,uint8 path,bytes32 hedgeRef,uint256 issuedAt,uint256 deadline)"
                ),
                fill.orderHash,
                fill.price,
                fill.size,
                fill.fxRate,
                fill.path,
                fill.hedgeRef,
                fill.issuedAt,
                fill.deadline
            )
        );
        assertEq(settlement.hashFill(fill), _digest(fillStruct), "fill");

        Session memory session = Session(alice, bob, block.timestamp + 3600, 9999 * USD);
        bytes32 sessionStruct = keccak256(
            abi.encode(
                keccak256("Session(address trader,address key,uint256 validUntil,uint256 maxNotionalPerOrder)"),
                session.trader,
                session.key,
                session.validUntil,
                session.maxNotionalPerOrder
            )
        );
        assertEq(settlement.hashSession(session), _digest(sessionStruct), "session");

        MarginAdd memory request = MarginAdd(alice, STOCK, 5 * USD, 77, block.timestamp + 60);
        bytes32 requestStruct = keccak256(
            abi.encode(
                keccak256("MarginAdd(address trader,uint256 symbolId,uint256 amount,uint256 nonce,uint256 deadline)"),
                request.trader,
                request.symbolId,
                request.amount,
                request.nonce,
                request.deadline
            )
        );
        assertEq(settlement.hashMarginAdd(request), _digest(requestStruct), "margin request");

        bytes32 forcedStruct = keccak256(
            abi.encode(
                keccak256("Forced(uint8 action,address account,uint256 symbolId,uint256 nonce)"),
                settlement.TAKE_OVER(),
                alice,
                STOCK,
                uint256(5)
            )
        );
        assertEq(settlement.hashForced(settlement.TAKE_OVER(), alice, STOCK, 5), _digest(forcedStruct), "forced");

        IDeskBook.InterestItem[] memory items = new IDeskBook.InterestItem[](2);
        items[0] = IDeskBook.InterestItem(alice, STOCK, 12);
        items[1] = IDeskBook.InterestItem(bob, INDEX, -7);
        bytes32 interestStruct = keccak256(
            abi.encode(keccak256("Interest(uint256 day,bytes32 itemsHash)"), 3, keccak256(abi.encode(items)))
        );
        assertEq(settlement.hashInterest(3, items), _digest(interestStruct), "interest");
    }

    // ------------------------------------------------------------------ what a fill does

    function test_OpeningALongLocksMarginAndRecordsThePosition() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        vm.expectEmit(address(settlement));
        emit IDeskBook.Filled(fill.orderHash, alice, STOCK, true, 100, STOCK_BASE, FX_BASE, 4, fill.hedgeRef, ORIGIN, 0);
        _settle(order, fill);

        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.size, 100);
        assertEq(position.entryPrice, STOCK_BASE);
        assertEq(position.margin, LOT_MARGIN);
        assertEq(position.notional, LOT_NOTIONAL);
        // 2,450 yen a share from the entry to the scenario price of 968, and the cost of closing there, less
        // the margin.
        assertEq(position.usage, 1_533_838_353 + LOT_CLOSING_LOW - LOT_MARGIN);
        assertEq(position.interestDay, 0);

        assertEq(vault.locked(alice), LOT_MARGIN);
        assertEq(vault.free(alice), 5000 * USD - LOT_MARGIN);
        assertEq(settlement.clientNet(STOCK), 100);
        assertEq(settlement.budgetUsed(STOCK, 0), position.usage);
        assertEq(settlement.budgetUsed(STOCK, 1), 0);
        assertEq(settlement.openNotional(), LOT_NOTIONAL);
        assertEq(settlement.orderFilled(fill.orderHash), 100);
        _assertSolvent();
    }

    function test_FullLeverageIsTheBandMarginNotTheInitialMarginRate() public view {
        uint256 required = settlement.requiredMargin(STOCK, true, 100, STOCK_BASE, LOT_NOTIONAL);
        assertEq(required, LOT_BAND_MARGIN);
        // The initial margin rate alone, 20.48%, would be less: it does not cover a yen that strengthens.
        assertGt(required, DeskMath.share(LOT_NOTIONAL, 2048));
        assertEq(DeskMath.share(LOT_NOTIONAL, 2048), 438_243_537);
        assertEq(_minMarginBps(STOCK, true, 100, STOCK_BASE, FX_BASE), LOT_MIN_BPS);
        // A short at the base is the same distance from its far end.
        assertEq(settlement.requiredMargin(STOCK, false, 100, STOCK_BASE, LOT_NOTIONAL), LOT_BAND_MARGIN);
    }

    function test_OpeningAShort() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        IDeskBook.Position memory position = _position(bob, STOCK);
        assertEq(position.size, -100);
        assertEq(position.entryPrice, STOCK_BASE);
        assertEq(settlement.clientNet(STOCK), -100);
        assertEq(settlement.budgetUsed(STOCK, 1), position.usage);
        assertEq(settlement.budgetUsed(STOCK, 0), 0);
    }

    /// @dev The far end of the band is further from a long bought high, so it needs more margin.
    function test_ALongBoughtNearTheUpperLimitNeedsMoreMargin() public {
        uint256 price = 4000 * YEN;
        uint256 notional = DeskMath.notional(100, price, FX_BASE);
        uint256 required = settlement.requiredMargin(STOCK, true, 100, price, notional);
        // 1,282 yen a share down to 2,718, at the lowest FX rate.
        assertEq(required, DeskMath.toUsdUp(100 * 1282 * YEN, FX_LOW));
        uint256 bps = _minMarginBps(STOCK, true, 100, price, FX_BASE);
        assertEq(bps, 3484);

        Order memory order = _order(alice, STOCK, true, 100, price, bps - 1);
        Fill memory fill = _fillOf(order, price, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(
            abi.encodeWithSelector(IDeskBook.MarginInsufficient.selector, required, DeskMath.share(notional, bps - 1))
        );
        settlement.settle(order, clientSig, fill, deskSig, riskSig);

        _trade(alice, STOCK, true, 100, price, bps);
        // A short sold there is close to its far end, so the initial margin rate decides.
        uint256 shortBps = _minMarginBps(STOCK, false, 100, price, FX_BASE);
        assertEq(shortBps, 2048);
    }

    function test_IncreasingAveragesTheEntryAndAddsTheMargin() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, 3000);
        _trade(alice, STOCK, true, 50, 3500 * YEN, 3000);

        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.size, 150);
        // (100 x 3,418 + 50 x 3,500) / 150 = 3,445.33..., rounded up for a long.
        assertEq(position.entryPrice, 34_453_334);
        uint256 second = DeskMath.notional(50, 3500 * YEN, FX_BASE);
        assertEq(position.notional, LOT_NOTIONAL + second);
        assertEq(position.margin, DeskMath.share(LOT_NOTIONAL, 3000) + DeskMath.share(second, 3000));
        assertEq(vault.locked(alice), position.margin);
        assertEq(settlement.clientNet(STOCK), 150);
    }

    /// @dev The whole position must meet the margin rule after an increase, not only the part added.
    function test_AnIncreaseCanLeanOnMarginThatIsAlreadyThere() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, 6000);
        // Nothing posted on the second fill. The first posted enough for both.
        _trade(alice, STOCK, true, 100, STOCK_BASE, 0);
        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.size, 200);
        assertEq(position.margin, DeskMath.share(LOT_NOTIONAL, 6000));
        assertGe(position.margin, settlement.requiredMargin(STOCK, true, 200, STOCK_BASE, 2 * LOT_NOTIONAL));
    }

    function test_ReducingReleasesMarginInProportionAndPaysTheProfit() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        uint256 usage = _position(alice, STOCK).usage;

        Order memory order = _order(alice, STOCK, false, 40, 3500 * YEN, 0);
        Fill memory fill = _fillOf(order, 3500 * YEN, 40);
        // 40 shares, 82 yen each, at 159.73: 20.53 dollars and a bit, rounded down.
        int256 profit = 20_534_652;
        vm.expectEmit(address(settlement));
        emit IDeskBook.Filled(
            fill.orderHash, alice, STOCK, false, 40, 3500 * YEN, FX_BASE, 4, fill.hedgeRef, ORIGIN, profit
        );
        _settle(order, fill);

        IDeskBook.Position memory position = _position(alice, STOCK);
        uint256 marginOut = (LOT_MARGIN * 40) / 100;
        assertEq(position.size, 60);
        assertEq(position.entryPrice, STOCK_BASE);
        assertEq(position.margin, LOT_MARGIN - marginOut);
        // What is left is counted anew: three fifths, to within the rounding.
        assertApproxEqAbs(position.usage, usage - (usage * 40) / 100, 1);
        assertEq(position.notional, LOT_NOTIONAL - (LOT_NOTIONAL * 40) / 100);
        assertEq(vault.free(alice), 5000 * USD - LOT_MARGIN + marginOut + uint256(profit));
        assertEq(vault.deskCapital(), 2_000_000 * USD - uint256(profit));
        assertEq(settlement.clientNet(STOCK), 60);
        _assertSolvent();
    }

    function test_ClosingAtALossPaysTheDeskAndDeletesThePosition() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        // The short buys back 100 yen higher: 10,000 yen is 62.605647 dollars and a bit, rounded up.
        _trade(bob, STOCK, true, 100, 3518 * YEN, 0);

        IDeskBook.Position memory position = _position(bob, STOCK);
        assertEq(position.size, 0);
        assertEq(position.margin, 0);
        assertEq(position.entryPrice, 0);
        assertEq(vault.locked(bob), 0);
        assertEq(vault.free(bob), 5000 * USD - 62_605_648);
        assertEq(vault.deskCapital(), 2_000_000 * USD + 62_605_648);
        assertEq(settlement.clientNet(STOCK), 0);
        assertEq(settlement.budgetUsed(STOCK, 1), 0);
        assertEq(settlement.openNotional(), 0);
        _assertSolvent();
    }

    /// @dev One order, two fills: 300 shares hedged first and 50 from the inventory buffer.
    function test_AnOrderCanSettleInSeveralFills() public {
        address trader = _trader("erin", 50_000 * USD);
        Order memory order = _order(trader, STOCK, true, 350, STOCK_BASE, 2500);
        Fill memory first = _fillOf(order, 3417 * YEN, 300);
        Fill memory second = _fillOf(order, STOCK_BASE, 50);
        second.path = 3;
        _settle(order, first);
        _settle(order, second);

        assertEq(_position(trader, STOCK).size, 350);
        assertEq(settlement.orderFilled(first.orderHash), 350);

        // The order is used up.
        Fill memory third = _fillOf(order, STOCK_BASE, 1);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(third);
        bytes memory clientSig = _sign(keyOf[trader], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.FillExceedsOrder.selector);
        settlement.settle(order, clientSig, third, deskSig, riskSig);
    }

    /// @dev A fill never takes a position through zero.
    function test_RevertWhen_AFillWouldFlipThePosition() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Order memory order = _order(alice, STOCK, false, 150, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 150);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.ExceedsPosition.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    /// @dev The engine splits a flip into a close and an open, here as two fills of one order.
    function test_AFlipIsACloseAndAnOpen() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Order memory order = _order(alice, STOCK, false, 150, STOCK_BASE, LOT_MIN_BPS);
        _settle(order, _fillOf(order, STOCK_BASE, 100));
        assertEq(_position(alice, STOCK).size, 0);
        _settle(order, _fillOf(order, STOCK_BASE, 50));
        assertEq(_position(alice, STOCK).size, -50);
        assertEq(settlement.clientNet(STOCK), -50);
        assertEq(settlement.budgetUsed(STOCK, 0), 0);
        assertGt(settlement.budgetUsed(STOCK, 1), 0);
    }

    function test_AReduceOnlyOrderCannotOpen() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        order.reduceOnly = true;
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.ReduceOnly.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);

        // It can reduce.
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Order memory close = _order(alice, STOCK, false, 100, STOCK_BASE, 0);
        close.reduceOnly = true;
        _settle(close, _fillOf(close, STOCK_BASE, 100));
        assertEq(_position(alice, STOCK).size, 0);
    }

    /// @dev The relayer has no authority. Whoever holds valid data may submit it.
    function test_AnyoneMaySubmitASignedFill() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.prank(makeAddr("a stranger"));
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        assertEq(_position(alice, STOCK).size, 100);
    }

    function test_TheIndexAndTheCurrencyPairUseTheirMarginRate() public {
        // Ten index units at 65,000: 4,069.37 dollars of notional, 12% margin.
        _trade(alice, INDEX, true, 10, INDEX_BASE, 1200);
        IDeskBook.Position memory index = _position(alice, INDEX);
        assertEq(index.notional, 4_069_367_057);
        assertEq(index.margin, 488_324_047);
        // The scenario move of 16% and 0.1% for closing, less the maintenance rate of 6%, whatever the margin.
        // It is a straight line in the size, so it is the side's figure and no position carries one.
        assertEq(index.usage, 0);
        assertEq(settlement.budgetUsed(INDEX, 0), DeskMath.share(4_069_367_057, 1010));

        // 10,000 dollars against yen at 159.73: 4% margin.
        _trade(bob, FX, false, 10_000, FX_BASE, 400);
        IDeskBook.Position memory fx = _position(bob, FX);
        assertEq(fx.notional, 10_000 * USD);
        assertEq(fx.margin, 400 * USD);
        // 8% and 0.1% for closing, less 2%.
        assertEq(settlement.budgetUsed(FX, 1), 610 * USD);

        Order memory order = _order(carol, INDEX, true, 10, INDEX_BASE, 1199);
        Fill memory fill = _fillOf(order, INDEX_BASE, 10);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[carol], settlement.hashOrder(order));
        vm.expectRevert(abi.encodeWithSelector(IDeskBook.MarginInsufficient.selector, 488_324_047, 487_917_111));
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    /// @dev Usage is measured from where the position was opened to the scenario price on its losing
    /// side. A short sold at the lower limit has 3,150 yen a share to go to 5,868, not 2,450.
    function test_AStockPositionOpenedAwayFromTheBaseCountsTheWholeWayToTheScenarioPrice() public {
        _openAtFullLeverage(bob, STOCK, false, 100, STOCK_LOW);
        IDeskBook.Position memory short = _position(bob, STOCK);
        assertEq(short.margin, 952_737_871);
        assertEq(short.usage, 1_972_077_882 + LOT_CLOSING - 952_737_871);
        assertEq(short.usage, 1_037_708_508);

        // A long bought at the upper limit has the same 3,150 yen to go the other way, to 968.
        _openAtFullLeverage(alice, STOCK, true, 100, STOCK_HIGH);
        IDeskBook.Position memory long = _position(alice, STOCK);
        assertEq(long.usage, 1_972_077_882 + LOT_CLOSING_LOW - long.margin);
        assertEq(long.usage, 1_022_242_034);
    }

    /// @dev A short sold above the base was once counted to the scenario price of the base, as if it had
    /// less far to go. The next morning's scenario starts from where it was sold, and the side stood far
    /// over its budget (F-02 of the independent review). It is counted now as if the scenario started from
    /// its own price, and further out than a quarter of the limit nothing opens before the side is counted
    /// from the price of the moment.
    function test_AShortSoldAboveTheBaseIsCountedFromItsOwnPrice() public {
        // Base 4,353: the scenario price is 7,553, which is 3,200 yen above the base.
        assertEq(limits.terms(STOCK_2).countHigh, 7553 * YEN);
        _openAtFullLeverage(carol, STOCK_2, false, 100, 4500 * YEN);
        IDeskBook.Position memory short = _position(carol, STOCK_2);
        // Sold 147 yen above the base, it has the whole 3,200 yen to go, and not 147 less.
        assertEq(
            short.usage, DeskMath.stockCount(false, 100, 4500 * YEN, short.margin, 7700 * YEN, 7700 * YEN, FX_BASE, 50)
        );
        assertGe(short.usage + short.margin, DeskMath.toUsdUp(100 * 3200 * YEN, FX_BASE));

        // The upper limit is 700 yen above the base: more than a quarter of the limit.
        uint256 bps = _minMarginBps(STOCK_2, false, 100, 5053 * YEN, FX_BASE);
        Order memory order = _order(bob, STOCK_2, false, 100, 5053 * YEN, bps);
        Fill memory fill = _fillOf(order, 5053 * YEN, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[bob], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.CountBehindThePrice.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);

        // The risk kernel has the side counted from that price. Carol's short is counted again, and then
        // the side takes the new one.
        _stepTo(STOCK_2, 5053 * YEN);
        vm.expectRevert(IDeskBook.CountNotComplete.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        address[] memory accounts = new address[](1);
        accounts[0] = carol;
        settlement.recount(STOCK_2, false, accounts);
        assertGt(_position(carol, STOCK_2).usage, short.usage, "counted from the higher price, it uses more");
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        assertEq(_position(bob, STOCK_2).size, -100);
    }

    /// @dev For the currency pair the price and the FX rate are one number: its profit and loss converts
    /// at its own price.
    function test_RevertWhen_TheCurrencyPairsPriceIsNotItsFxRate() public {
        Order memory order = _order(alice, FX, true, 1000, FX_BASE, 400);
        Fill memory fill = _fill(settlement.hashOrder(order), FX_BASE, 1000, FX_BASE + 1);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.FxRateIsNotThePrice.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);

        // Both at the same rate away from the base are fine.
        Order memory moved = _order(alice, FX, true, 1000, 160 * YEN, 400);
        _settle(moved, _fill(settlement.hashOrder(moved), 160 * YEN, 1000, 160 * YEN));
        assertEq(_position(alice, FX).size, 1000);
        assertEq(_position(alice, FX).notional, 1000 * USD);

        // A stock's fill may carry any FX rate inside the band.
        Order memory stock = _order(bob, STOCK, true, 10, STOCK_BASE, 3000);
        _settle(stock, _fill(settlement.hashOrder(stock), STOCK_BASE, 10, 160 * YEN));
    }

    function test_RevertWhen_TheClientHasNotEnoughFreeCollateral() public {
        // 400 shares at low leverage: the margin of 71.68% is about 6,135. Alice has 5,000.
        Order memory order = _order(alice, STOCK, true, 400, STOCK_BASE, 7168);
        Fill memory fill = _fillOf(order, STOCK_BASE, 400);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        uint256 margin = DeskMath.share(DeskMath.notional(400, STOCK_BASE, FX_BASE), 7168);
        vm.expectRevert(abi.encodeWithSelector(MarginVault.InsufficientFree.selector, margin, 5000 * USD));
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    // ------------------------------------------------------------------ the six checks, in order

    /// @dev A fill that fails every check is repaired one check at a time. Each repair must surface the
    /// next check's error, which shows the order they run in.
    function test_TheChecksRunInTheOrderOfTheSpecification() public {
        Order memory order = _order(alice, STOCK, true, 100, 3000 * YEN, 0);
        Fill memory fill = _fill(bytes32(uint256(1)), STOCK_HIGH + YEN, 100, FX_HIGH + 1);
        fill.issuedAt = order.expiry + 1;
        fill.deadline = block.timestamp - 1;
        bytes memory clientSig = _sign(keyOf[bob], settlement.hashOrder(order));
        bytes memory deskSig = _sign(riskKey, settlement.hashFill(fill));
        bytes memory riskSig = _sign(deskKey, settlement.hashFill(fill));

        // 1. The client's signature.
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        clientSig = _sign(keyOf[alice], settlement.hashOrder(order));

        // 2. The fill belongs to the order, and the desk and the risk kernel both signed it.
        vm.expectRevert(IDeskBook.FillOfAnotherOrder.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        fill.orderHash = settlement.hashOrder(order);

        deskSig = _sign(riskKey, settlement.hashFill(fill));
        riskSig = _sign(riskKey, settlement.hashFill(fill));
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);

        deskSig = _sign(deskKey, settlement.hashFill(fill));
        riskSig = _sign(deskKey, settlement.hashFill(fill));
        vm.expectRevert(IDeskBook.BadRiskSignature.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        (deskSig, riskSig) = _deskAndRisk(fill);

        // 3. The client's worst price.
        vm.expectRevert(IDeskBook.WorseThanWorstPrice.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        order.worstPrice = STOCK_HIGH + YEN;
        clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        fill.orderHash = settlement.hashOrder(order);
        (deskSig, riskSig) = _deskAndRisk(fill);

        // 4. The price band, then the FX band.
        vm.expectRevert(IDeskBook.PriceOutsideBand.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        fill.price = STOCK_BASE;
        (deskSig, riskSig) = _deskAndRisk(fill);

        vm.expectRevert(IDeskBook.FxOutsideBand.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        fill.fxRate = FX_BASE;
        (deskSig, riskSig) = _deskAndRisk(fill);

        // 5. Expiry: the order's, then the fill's, then the settle window.
        vm.expectRevert(IDeskBook.OrderExpired.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        fill.issuedAt = order.expiry;
        (deskSig, riskSig) = _deskAndRisk(fill);

        vm.expectRevert(IDeskBook.FillExpired.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        fill.deadline = fill.issuedAt + 31;
        (deskSig, riskSig) = _deskAndRisk(fill);

        vm.expectRevert(IDeskBook.SettleWindowTooLong.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        fill.deadline = fill.issuedAt + 30;
        (deskSig, riskSig) = _deskAndRisk(fill);

        // 6. Margin.
        vm.expectRevert(abi.encodeWithSelector(IDeskBook.MarginInsufficient.selector, LOT_BAND_MARGIN, 0));
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        order.marginBps = LOT_MIN_BPS;
        clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        fill.orderHash = settlement.hashOrder(order);
        (deskSig, riskSig) = _deskAndRisk(fill);

        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        assertEq(_position(alice, STOCK).size, 100);
    }

    function test_RevertWhen_TheClientSignatureIsMalformedOrForAnotherOrder() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);

        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.settle(order, hex"1234", fill, deskSig, riskSig);
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.settle(order, "", fill, deskSig, riskSig);

        // Alice's signature of a slightly different order.
        Order memory other = _order(alice, STOCK, true, 101, STOCK_BASE, LOT_MIN_BPS);
        bytes memory otherSig = _sign(keyOf[alice], settlement.hashOrder(other));
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.settle(order, otherSig, fill, deskSig, riskSig);
    }

    /// @dev Neither the engine nor the risk kernel can settle alone.
    function test_RevertWhen_OneOfTheTwoDeskSideSignaturesIsMissing() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);

        vm.expectRevert(IDeskBook.BadRiskSignature.selector);
        settlement.settle(order, clientSig, fill, deskSig, "");
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.settle(order, clientSig, fill, "", riskSig);
        // The engine signing twice is not two signatures.
        vm.expectRevert(IDeskBook.BadRiskSignature.selector);
        settlement.settle(order, clientSig, fill, deskSig, deskSig);
        // The two in the wrong places.
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.settle(order, clientSig, fill, riskSig, deskSig);
        // Signatures of a fill that differs by one unit of price.
        fill.price += 1;
        vm.expectRevert(IDeskBook.BadDeskSignature.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    function test_RevertWhen_AFillIsSettledTwice() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 50);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        assertFalse(settlement.used(settlement.hashFill(fill)));
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        assertTrue(settlement.used(settlement.hashFill(fill)));
        assertEq(settlement.orderFilled(settlement.hashOrder(order)), 50);
        // The order has room for 50 more, but not for the same fill again.
        vm.expectRevert(IDeskBook.AlreadyUsed.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        assertEq(_position(alice, STOCK).size, 50);
    }

    function test_RevertWhen_AFillIsEmptyOrLargerThanTheOrder() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));

        Fill memory empty = _fillOf(order, STOCK_BASE, 0);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(empty);
        vm.expectRevert(IDeskBook.FillExceedsOrder.selector);
        settlement.settle(order, clientSig, empty, deskSig, riskSig);

        Fill memory tooLarge = _fillOf(order, STOCK_BASE, 101);
        (deskSig, riskSig) = _deskAndRisk(tooLarge);
        vm.expectRevert(IDeskBook.FillExceedsOrder.selector);
        settlement.settle(order, clientSig, tooLarge, deskSig, riskSig);
    }

    function test_TheWorstPriceBoundsBuysFromAboveAndSellsFromBelow() public {
        // A buy may fill at the worst price or below it.
        Order memory buy = _order(alice, STOCK, true, 100, 3420 * YEN, LOT_MIN_BPS + 20);
        _settle(buy, _fillOf(buy, 3420 * YEN, 50));
        _settle(buy, _fillOf(buy, 3419 * YEN, 50));

        // A sell may fill at the worst price or above it, and not below.
        Order memory sell = _order(alice, STOCK, false, 100, 3400 * YEN, 0);
        Fill memory low = _fillOf(sell, 3400 * YEN - 1, 50);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(low);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(sell));
        vm.expectRevert(IDeskBook.WorseThanWorstPrice.selector);
        settlement.settle(sell, clientSig, low, deskSig, riskSig);
        _settle(sell, _fillOf(sell, 3400 * YEN, 100));
    }

    function test_TheEndsOfTheBandsAreInside() public {
        address trader = _trader("erin", 50_000 * USD);
        // A side is counted from the price of the moment before anything opens far from the base.
        _stepTo(STOCK, STOCK_LOW);
        _stepTo(STOCK_2, 5053 * YEN);
        // The lower limit price, with the FX rate at the lower end of its band.
        Order memory low = _order(trader, STOCK, true, 10, STOCK_LOW, 3000);
        _settle(low, _fill(settlement.hashOrder(low), STOCK_LOW, 10, FX_LOW));
        // The upper limit price, with the FX rate at the upper end. The short's far end is right there.
        Order memory high = _order(trader, STOCK_2, false, 10, 5053 * YEN, 3000);
        _settle(high, _fill(settlement.hashOrder(high), 5053 * YEN, 10, FX_HIGH));

        Order memory beyond = _order(trader, STOCK, true, 10, STOCK_LOW, 3000);
        Fill memory fill = _fill(settlement.hashOrder(beyond), STOCK_LOW - 1, 10, FX_BASE);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[trader], settlement.hashOrder(beyond));
        vm.expectRevert(IDeskBook.PriceOutsideBand.selector);
        settlement.settle(beyond, clientSig, fill, deskSig, riskSig);

        fill = _fill(settlement.hashOrder(beyond), STOCK_LOW, 10, FX_LOW - 1);
        (deskSig, riskSig) = _deskAndRisk(fill);
        vm.expectRevert(IDeskBook.FxOutsideBand.selector);
        settlement.settle(beyond, clientSig, fill, deskSig, riskSig);
    }

    function test_AFillSettlesAfterTheOrderExpiredIfItWasIssuedInTime() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        fill.issuedAt = order.expiry;
        fill.deadline = order.expiry + 30;
        // The client was told at once. The transaction follows, here 25 s after the order expired.
        vm.warp(order.expiry + 25);
        _settle(order, fill);
        assertEq(_position(alice, STOCK).size, 100);
    }

    function test_RevertWhen_TheDeadlineIsBeforeTheFillWasIssued() public {
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        order.expiry = block.timestamp + 100;
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        fill.issuedAt = block.timestamp + 50;
        fill.deadline = block.timestamp + 10;
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(IDeskBook.SettleWindowTooLong.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    function test_RevertWhen_TheSymbolIsNotListed() public {
        Order memory order = _order(alice, 13, true, 100, STOCK_BASE, LOT_MIN_BPS);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectRevert(abi.encodeWithSignature("UnknownSymbol(uint256)", 13));
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    // ------------------------------------------------------------------ the guarantee, on the contract

    /// @dev G1 in one test. Open any stock position the contract accepts at full leverage, then close it
    /// at any price inside the band and any FX rate inside the FX band. The client never loses more than
    /// the margin, and the desk never books bad debt.
    function testFuzz_OneLimitDayNeverCreatesBadDebt(
        bool isBuy,
        uint256 size,
        uint256 entryOffset,
        uint256 exitOffset,
        uint256 entryFx,
        uint256 exitFx
    ) public {
        size = bound(size, 1, 300);
        address trader = _trader("frank", 100_000 * USD);
        uint256 insurance = vault.insuranceFund();

        uint256 margin = _openAnywhere(
            trader,
            isBuy,
            size,
            STOCK_LOW + bound(entryOffset, 0, STOCK_HIGH - STOCK_LOW),
            bound(entryFx, FX_LOW, FX_HIGH)
        );
        _fillAt(
            trader,
            !isBuy,
            size,
            STOCK_LOW + bound(exitOffset, 0, STOCK_HIGH - STOCK_LOW),
            bound(exitFx, FX_LOW, FX_HIGH),
            0
        );

        assertEq(vault.insuranceFund(), insurance, "bad debt was booked");
        assertGe(vault.free(trader) + margin, 100_000 * USD, "the client lost more than the margin");
        assertEq(vault.locked(trader), 0);
        _assertSolvent();
    }

    function _openAnywhere(address trader, bool isBuy, uint256 size, uint256 price, uint256 fxRate)
        internal
        returns (uint256 margin)
    {
        _stepTo(STOCK, price);
        _fillAt(trader, isBuy, size, price, fxRate, _minMarginBps(STOCK, isBuy, size, price, fxRate));
        return _position(trader, STOCK).margin;
    }

    function _fillAt(address trader, bool isBuy, uint256 size, uint256 price, uint256 fxRate, uint256 marginBps)
        internal
    {
        Order memory order = _order(trader, STOCK, isBuy, size, price, marginBps);
        _settle(order, _fill(settlement.hashOrder(order), price, size, fxRate));
    }
}
