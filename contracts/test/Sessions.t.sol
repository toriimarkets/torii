// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../src/DeskBook.sol";
import {DeskMath} from "../src/DeskMath.sol";
import {DeskSettlement} from "../src/DeskSettlement.sol";
import {Fill, MarginAdd, Order, Session, SessionRevoke} from "../src/DeskTypes.sol";
import {Signers} from "../src/Signers.sol";
import {DeskFixture} from "./DeskFixture.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev A minimal smart account: it accepts what its owner key signed.
contract SmartAccount is IERC1271 {
    address public immutable OWNER;

    constructor(address owner) {
        OWNER = owner;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.recoverCalldata(hash, signature) == OWNER ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

/// @notice Session keys, margin added to a position, and clients that are smart accounts.
contract SessionsTest is DeskFixture {
    uint256 internal constant LOT_MIN_BPS = 2227;

    address internal key;
    uint256 internal sessionKey;

    function setUp() public override {
        super.setUp();
        (key, sessionKey) = makeAddrAndKey("session key");
    }

    function _register(address trader, address sessionAddress, uint256 validUntil, uint256 maxNotional) internal {
        Session memory session = Session(trader, sessionAddress, validUntil, maxNotional);
        settlement.registerSession(session, _sign(keyOf[trader], settlement.hashSession(session)));
    }

    function _settleWithKey(Order memory order, Fill memory fill, uint256 signingKey) internal {
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        settlement.settle(order, _sign(signingKey, settlement.hashOrder(order)), fill, deskSig, riskSig);
    }

    function _expectRevertWithKey(Order memory order, Fill memory fill, uint256 signingKey, bytes4 err) internal {
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(signingKey, settlement.hashOrder(order));
        vm.expectRevert(err);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
    }

    // ------------------------------------------------------------------ session keys

    function test_ASessionKeySignsOrdersForItsClient() public {
        Session memory session = Session(alice, key, block.timestamp + 3600, 10_000 * USD);
        vm.expectEmit(address(settlement));
        emit IDeskBook.SessionRegistered(alice, key, block.timestamp + 3600, 10_000 * USD);
        // Anyone may submit the registration. Alice only signed it.
        vm.prank(ops.faucetOperator);
        settlement.registerSession(session, _sign(keyOf[alice], settlement.hashSession(session)));

        (uint64 validUntil, uint192 maxNotional) = settlement.sessions(alice, key);
        assertEq(validUntil, block.timestamp + 3600);
        assertEq(maxNotional, 10_000 * USD);

        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _settleWithKey(order, _fillOf(order, STOCK_BASE, 100), sessionKey);
        assertEq(_position(alice, STOCK).size, 100);
    }

    function test_RevertWhen_AKeySignsForAClientWhoDidNotRegisterIt() public {
        _register(alice, key, block.timestamp + 3600, 10_000 * USD);
        // The key is Alice's, not Bob's.
        Order memory order = _order(bob, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _expectRevertWithKey(order, _fillOf(order, STOCK_BASE, 100), sessionKey, IDeskBook.BadClientSignature.selector);
    }

    function test_RevertWhen_TheRegistrationIsNotSignedByTheClient() public {
        Session memory session = Session(alice, key, block.timestamp + 3600, 10_000 * USD);
        bytes memory byBob = _sign(keyOf[bob], settlement.hashSession(session));
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.registerSession(session, byBob);
        // The key cannot register itself either.
        bytes memory byKey = _sign(sessionKey, settlement.hashSession(session));
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.registerSession(session, byKey);
    }

    /// @dev The cap is on the whole order, so that splitting an order into fills does not get around it.
    function test_ASessionKeyIsCappedPerOrder() public {
        // 100 shares are 2,139.86 dollars. The cap is 2,000.
        _register(alice, key, block.timestamp + 3600, 2000 * USD);
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _expectRevertWithKey(order, _fillOf(order, STOCK_BASE, 100), sessionKey, IDeskBook.SessionCapExceeded.selector);
        // A small fill of the large order is refused as well.
        _expectRevertWithKey(order, _fillOf(order, STOCK_BASE, 10), sessionKey, IDeskBook.SessionCapExceeded.selector);

        Order memory smaller = _order(alice, STOCK, true, 90, STOCK_BASE, LOT_MIN_BPS);
        _settleWithKey(smaller, _fillOf(smaller, STOCK_BASE, 90), sessionKey);
        // The wallet itself has no cap.
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        assertEq(_position(alice, STOCK).size, 190);
    }

    function test_ASessionKeySignsOnlyOrdersThatExpireBeforeItDoes() public {
        _register(alice, key, block.timestamp + 100, 10_000 * USD);

        Order memory order = _order(alice, STOCK, true, 10, STOCK_BASE, LOT_MIN_BPS);
        order.expiry = block.timestamp + 101;
        _expectRevertWithKey(order, _fillOf(order, STOCK_BASE, 10), sessionKey, IDeskBook.BadClientSignature.selector);

        order.expiry = block.timestamp + 100;
        Fill memory fill = _fillOf(order, STOCK_BASE, 10);
        fill.issuedAt = block.timestamp + 100;
        fill.deadline = block.timestamp + 130;
        // The key's time has passed when the fill settles, but the order was inside it.
        vm.warp(block.timestamp + 120);
        _settleWithKey(order, fill, sessionKey);
        assertEq(_position(alice, STOCK).size, 10);

        Order memory late = _order(alice, STOCK, true, 10, STOCK_BASE, LOT_MIN_BPS);
        _expectRevertWithKey(late, _fillOf(late, STOCK_BASE, 10), sessionKey, IDeskBook.BadClientSignature.selector);
    }

    function test_AClientRetiresAKey() public {
        _register(alice, key, block.timestamp + 3600, 10_000 * USD);
        vm.expectEmit(address(settlement));
        emit IDeskBook.SessionRevoked(alice, key);
        vm.prank(alice);
        settlement.revokeSession(key);

        Order memory order = _order(alice, STOCK, true, 10, STOCK_BASE, LOT_MIN_BPS);
        _expectRevertWithKey(order, _fillOf(order, STOCK_BASE, 10), sessionKey, IDeskBook.BadClientSignature.selector);
    }

    /// @dev The registration that was signed once cannot bring a retired key back.
    function test_RevertWhen_ARegistrationIsReplayed() public {
        Session memory session = Session(alice, key, block.timestamp + 3600, 10_000 * USD);
        bytes memory signature = _sign(keyOf[alice], settlement.hashSession(session));
        settlement.registerSession(session, signature);
        vm.expectRevert(IDeskBook.SessionKeyUsed.selector);
        settlement.registerSession(session, signature);

        vm.prank(alice);
        settlement.revokeSession(key);
        vm.expectRevert(IDeskBook.SessionKeyUsed.selector);
        settlement.registerSession(session, signature);

        // Not with a fresh signature for other terms either. A new session needs a new key.
        Session memory again = Session(alice, key, block.timestamp + 7200, 1 * USD);
        bytes memory fresh = _sign(keyOf[alice], settlement.hashSession(again));
        vm.expectRevert(IDeskBook.SessionKeyUsed.selector);
        settlement.registerSession(again, fresh);
    }

    function test_RevertWhen_ARegistrationHasAlreadyEnded() public {
        Session memory ended = Session(alice, key, block.timestamp, 10_000 * USD);
        bytes memory signature = _sign(keyOf[alice], settlement.hashSession(ended));
        vm.expectRevert(IDeskBook.SessionExpired.selector);
        settlement.registerSession(ended, signature);
        // Nothing was recorded: the key can still be registered for a time to come.
        assertFalse(settlement.sessionKeyUsed(alice, key));
        _register(alice, key, block.timestamp + 3600, 10_000 * USD);
    }

    /// @dev A client holds no gas. The wallet signs the revocation and anyone submits it.
    function test_AKeyIsRetiredWithASignatureThatAnyoneSubmits() public {
        _register(alice, key, block.timestamp + 3600, 10_000 * USD);
        SessionRevoke memory revocation = SessionRevoke(alice, key);
        bytes memory signature = _sign(keyOf[alice], settlement.hashSessionRevoke(revocation));

        vm.expectEmit(address(settlement));
        emit IDeskBook.SessionRevoked(alice, key);
        vm.prank(ops.faucetOperator);
        settlement.revokeSessionFor(revocation, signature);

        (uint64 validUntil,) = settlement.sessions(alice, key);
        assertEq(validUntil, 0);
        Order memory order = _order(alice, STOCK, true, 10, STOCK_BASE, LOT_MIN_BPS);
        _expectRevertWithKey(order, _fillOf(order, STOCK_BASE, 10), sessionKey, IDeskBook.BadClientSignature.selector);

        // Submitting it again changes nothing, and the key cannot come back.
        settlement.revokeSessionFor(revocation, signature);
        Session memory again = Session(alice, key, block.timestamp + 7200, 1 * USD);
        bytes memory fresh = _sign(keyOf[alice], settlement.hashSession(again));
        vm.expectRevert(IDeskBook.SessionKeyUsed.selector);
        settlement.registerSession(again, fresh);
    }

    function test_AKeyCanRetireItself() public {
        _register(alice, key, block.timestamp + 3600, 10_000 * USD);
        SessionRevoke memory revocation = SessionRevoke(alice, key);
        settlement.revokeSessionFor(revocation, _sign(sessionKey, settlement.hashSessionRevoke(revocation)));
        assertTrue(settlement.sessionKeyUsed(alice, key));
        (uint64 validUntil,) = settlement.sessions(alice, key);
        assertEq(validUntil, 0);
    }

    function test_AKeyCanBeRetiredBeforeItWasEverRegistered() public {
        SessionRevoke memory revocation = SessionRevoke(alice, key);
        settlement.revokeSessionFor(revocation, _sign(keyOf[alice], settlement.hashSessionRevoke(revocation)));
        Session memory session = Session(alice, key, block.timestamp + 3600, 10_000 * USD);
        bytes memory signature = _sign(keyOf[alice], settlement.hashSession(session));
        vm.expectRevert(IDeskBook.SessionKeyUsed.selector);
        settlement.registerSession(session, signature);
    }

    function test_RevertWhen_ARevocationIsSignedBySomeoneElse() public {
        _register(alice, key, block.timestamp + 3600, 10_000 * USD);
        SessionRevoke memory revocation = SessionRevoke(alice, key);
        bytes32 digest = settlement.hashSessionRevoke(revocation);
        bytes memory byBob = _sign(keyOf[bob], digest);
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.revokeSessionFor(revocation, byBob);
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.revokeSessionFor(revocation, "");

        // Alice's signature for another key does not retire this one.
        SessionRevoke memory other = SessionRevoke(alice, bob);
        bytes memory forOther = _sign(keyOf[alice], settlement.hashSessionRevoke(other));
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.revokeSessionFor(revocation, forOther);

        // The key still works.
        Order memory order = _order(alice, STOCK, true, 10, STOCK_BASE, LOT_MIN_BPS);
        _settleWithKey(order, _fillOf(order, STOCK_BASE, 10), sessionKey);
    }

    function test_TheRevocationHashIsTheEip712Hash() public view {
        SessionRevoke memory revocation = SessionRevoke(alice, key);
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Desk"),
                keccak256("1"),
                block.chainid,
                address(settlement)
            )
        );
        bytes32 structHash = keccak256(abi.encode(keccak256("SessionRevoke(address trader,address key)"), alice, key));
        assertEq(settlement.hashSessionRevoke(revocation), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function test_RevertWhen_TheSessionKeyIsTheZeroAddress() public {
        Session memory session = Session(alice, address(0), block.timestamp + 3600, 10_000 * USD);
        bytes memory signature = _sign(keyOf[alice], settlement.hashSession(session));
        vm.expectRevert(IDeskBook.SessionKeyUsed.selector);
        settlement.registerSession(session, signature);
    }

    // ------------------------------------------------------------------ adding margin

    function test_AddingMarginMovesTheBankruptcyPriceAwayAndFreesBudget() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        IDeskBook.Position memory before = _position(alice, STOCK);
        uint256 priceBefore = settlement.bankruptcyPrice(alice, STOCK, FX_BASE);
        // At the FX rate of the day the margin reaches a little past the lower limit.
        assertLt(priceBefore, STOCK_LOW);
        assertGt(priceBefore, 2650 * YEN);
        // At the lowest FX rate it reaches the lower limit, and no further than a rounding.
        assertLe(settlement.bankruptcyPrice(alice, STOCK, FX_LOW), STOCK_LOW);
        assertGt(settlement.bankruptcyPrice(alice, STOCK, FX_LOW), STOCK_LOW - YEN);

        vm.expectEmit(address(settlement));
        emit IDeskBook.MarginAdded(alice, STOCK, 200 * USD);
        vm.prank(alice);
        settlement.addMargin(STOCK, 200 * USD);

        IDeskBook.Position memory position = _position(alice, STOCK);
        assertEq(position.margin, before.margin + 200 * USD);
        assertEq(position.usage, before.usage - 200 * USD);
        assertEq(settlement.budgetUsed(STOCK, 0), position.usage);
        assertEq(vault.locked(alice), position.margin);
        assertLt(settlement.bankruptcyPrice(alice, STOCK, FX_BASE), priceBefore);
        _assertSolvent();
    }

    function test_AddingMarginToAShortFreesBudgetOnTheShortSide() public {
        _trade(bob, STOCK, false, 100, STOCK_BASE, LOT_MIN_BPS);
        uint256 usage = _position(bob, STOCK).usage;
        uint256 priceBefore = settlement.bankruptcyPrice(bob, STOCK, FX_BASE);
        assertGt(priceBefore, STOCK_HIGH);
        vm.prank(bob);
        settlement.addMargin(STOCK, 100 * USD);
        assertEq(settlement.budgetUsed(STOCK, 1), usage - 100 * USD);
        assertEq(settlement.budgetUsed(STOCK, 0), 0);
        assertGt(settlement.bankruptcyPrice(bob, STOCK, FX_BASE), priceBefore);
    }

    function test_MarginBeyondTheScenarioLeavesNoUsage() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        vm.prank(alice);
        settlement.addMargin(STOCK, 2000 * USD);
        assertEq(_position(alice, STOCK).usage, 0);
        assertEq(settlement.budgetUsed(STOCK, 0), 0);
    }

    function test_RevertWhen_AddingMarginWithoutAPositionOrWithoutCollateral() public {
        vm.prank(alice);
        vm.expectRevert(IDeskBook.NoPosition.selector);
        settlement.addMargin(STOCK, 1 * USD);

        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        vm.prank(alice);
        vm.expectPartialRevert(bytes4(keccak256("InsufficientFree(uint256,uint256)")));
        settlement.addMargin(STOCK, 5000 * USD);

        vm.prank(alice);
        vm.expectRevert(IDeskBook.NoPosition.selector);
        settlement.bankruptcyPrice(bob, STOCK, FX_BASE);
    }

    function test_ASignedMarginRequestCanBeSubmittedByAnyone() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        uint256 margin = _position(alice, STOCK).margin;
        MarginAdd memory request = MarginAdd(alice, STOCK, 50 * USD, 1, block.timestamp + 30);
        bytes memory signature = _sign(keyOf[alice], settlement.hashMarginAdd(request));

        vm.prank(ops.faucetOperator);
        settlement.addMarginFor(request, signature);
        assertEq(_position(alice, STOCK).margin, margin + 50 * USD);

        vm.expectRevert(IDeskBook.AlreadyUsed.selector);
        settlement.addMarginFor(request, signature);
    }

    function test_ASessionKeyMayAddMarginWhileItIsValid() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _register(alice, key, block.timestamp + 100, 10_000 * USD);
        uint256 margin = _position(alice, STOCK).margin;

        MarginAdd memory request = MarginAdd(alice, STOCK, 50 * USD, 1, block.timestamp + 500);
        settlement.addMarginFor(request, _sign(sessionKey, settlement.hashMarginAdd(request)));
        assertEq(_position(alice, STOCK).margin, margin + 50 * USD);

        vm.warp(block.timestamp + 101);
        MarginAdd memory late = MarginAdd(alice, STOCK, 50 * USD, 2, block.timestamp + 500);
        bytes memory signature = _sign(sessionKey, settlement.hashMarginAdd(late));
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.addMarginFor(late, signature);
    }

    function test_RevertWhen_AMarginRequestHasExpiredOrIsNotTheClients() public {
        _trade(alice, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        MarginAdd memory request = MarginAdd(alice, STOCK, 50 * USD, 1, block.timestamp + 30);
        bytes memory byBob = _sign(keyOf[bob], settlement.hashMarginAdd(request));
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.addMarginFor(request, byBob);

        bytes memory signature = _sign(keyOf[alice], settlement.hashMarginAdd(request));
        vm.warp(block.timestamp + 31);
        vm.expectRevert(IDeskBook.RequestExpired.selector);
        settlement.addMarginFor(request, signature);
    }

    // ------------------------------------------------------------------ smart accounts

    /// @dev A client can be a contract that checks signatures itself (ERC-1271).
    function test_ASmartAccountTradesWithItsOwnersSignature() public {
        (address owner, uint256 ownerKey) = makeAddrAndKey("account owner");
        address account = address(new SmartAccount(owner));
        token.transfer(account, 5000 * USD);
        vm.startPrank(account);
        token.approve(address(vault), 5000 * USD);
        vault.deposit(5000 * USD);
        vm.stopPrank();

        Order memory order = _order(account, STOCK, true, 100, STOCK_BASE, LOT_MIN_BPS);
        _settleWithKey(order, _fillOf(order, STOCK_BASE, 100), ownerKey);
        assertEq(_position(account, STOCK).size, 100);

        // Someone else's signature is refused by the account.
        Order memory other = _order(account, STOCK, true, 10, STOCK_BASE, LOT_MIN_BPS);
        _expectRevertWithKey(other, _fillOf(other, STOCK_BASE, 10), keyOf[alice], IDeskBook.BadClientSignature.selector);

        // The account can register a session key like any client.
        Session memory session = Session(account, key, block.timestamp + 3600, 10_000 * USD);
        settlement.registerSession(session, _sign(ownerKey, settlement.hashSession(session)));
        _settleWithKey(other, _fillOf(other, STOCK_BASE, 10), sessionKey);
        assertEq(_position(account, STOCK).size, 110);
    }
}

/// @dev A signer that burns all the gas it is given.
contract GreedyAccount is IERC1271 {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        uint256 i = 0;
        while (true) {
            unchecked {
                ++i;
            }
        }
        return bytes4(uint32(i));
    }
}

/// @dev A signer that says yes only when it is handed a lot of gas: in a trial call that names no gas
/// limit, and not in the transaction.
contract GasWatchingAccount is IERC1271 {
    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        return gasleft() > 500_000 ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

/// @notice A signer that is a contract is asked with a fixed amount of gas (F-15 of the independent
/// review): the relayer pays for the transaction, and such a signer could burn all of its gas, or tell a
/// trial call from the transaction by the gas it is handed.
contract ContractSignerTest is DeskFixture {
    function _sessionOf(address trader) internal returns (Session memory session, bytes memory signature) {
        (address key,) = makeAddrAndKey("a session key");
        session = Session(trader, key, block.timestamp + 3600, 10_000 * USD);
        signature = _sign(keyOf[alice], settlement.hashSession(session));
    }

    function test_ASignerThatBurnsItsGasCostsNoMoreThanItsFixedAmount() public {
        address greedy = address(new GreedyAccount());
        (Session memory session, bytes memory signature) = _sessionOf(greedy);
        uint256 before = gasleft();
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.registerSession{gas: 5_000_000}(session, signature);
        uint256 used = before - gasleft();
        // With all the gas of the transaction it burned nearly five million.
        assertLt(used, 250_000, "the signer used more than its fixed amount and the call's own cost");
    }

    function test_ASignerCannotTellATrialFromTheTransactionByItsGas() public {
        address watcher = address(new GasWatchingAccount());
        (Session memory session, bytes memory signature) = _sessionOf(watcher);
        // A trial with thirty million of gas and a transaction with one: the same answer, no.
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.registerSession{gas: 30_000_000}(session, signature);
        vm.expectRevert(IDeskBook.BadClientSignature.selector);
        settlement.registerSession{gas: 1_000_000}(session, signature);
    }

    function test_RevertWhen_TheTransactionCannotHandTheSignerItsAmount() public {
        SmartAccount account = new SmartAccount(alice);
        (Session memory session, bytes memory signature) = _sessionOf(address(account));
        // Too little to ask a contract at all. Asked with less than its amount, an honest account's yes
        // could turn into a no that nobody is told of.
        vm.expectRevert(Signers.TooLittleGasForTheSigner.selector);
        settlement.registerSession{gas: 120_000}(session, signature);
        // With enough it is asked, and it answers.
        settlement.registerSession{gas: 1_000_000}(session, signature);
        (uint64 validUntil,) = settlement.sessions(address(account), session.key);
        assertEq(validUntil, session.validUntil);
    }
}
