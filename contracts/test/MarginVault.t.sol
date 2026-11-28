// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Fill, Order, Withdraw} from "../src/DeskTypes.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {DeskFixture} from "./DeskFixture.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract MarginVaultTest is DeskFixture {
    address internal relayer;
    address internal dave;
    uint256 internal daveKey;

    function setUp() public override {
        super.setUp();
        relayer = ops.faucetOperator;
        (dave, daveKey) = makeAddrAndKey("dave");
        keyOf[dave] = daveKey;
        token.transfer(dave, 1000 * USD);
    }

    // ------------------------------------------------------------------ deposits

    function test_DepositCreditsFreeCollateral() public {
        vm.startPrank(dave);
        token.approve(address(vault), 400 * USD);
        vm.expectEmit(address(vault));
        emit MarginVault.Deposited(dave, 400 * USD);
        vault.deposit(400 * USD);
        vm.stopPrank();

        assertEq(vault.free(dave), 400 * USD);
        assertEq(vault.locked(dave), 0);
        assertEq(token.balanceOf(dave), 600 * USD);
        _assertSolvent();
    }

    function test_RevertWhen_DepositingNothing() public {
        vm.prank(dave);
        vm.expectRevert(MarginVault.ZeroAmount.selector);
        vault.deposit(0);
    }

    function _permit(uint256 amount, uint256 deadline) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                dave,
                address(vault),
                amount,
                token.nonces(dave),
                deadline
            )
        );
        return vm.sign(daveKey, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash)));
    }

    function test_DepositWithPermitNeedsNoGasFromTheOwner() public {
        (uint8 v, bytes32 r, bytes32 s) = _permit(700 * USD, block.timestamp + 60);
        // The relayer submits. The owner only signed.
        vm.prank(relayer);
        vault.depositWithPermit(dave, 700 * USD, block.timestamp + 60, v, r, s);
        assertEq(vault.free(dave), 700 * USD);
        assertEq(vault.free(relayer), 0);
        _assertSolvent();
    }

    function test_DepositWithPermitStillWorksIfSomeoneUsedThePermitFirst() public {
        (uint8 v, bytes32 r, bytes32 s) = _permit(700 * USD, block.timestamp + 60);
        // Someone who saw the signature sends it to the token directly.
        token.permit(dave, address(vault), 700 * USD, block.timestamp + 60, v, r, s);
        vm.prank(relayer);
        vault.depositWithPermit(dave, 700 * USD, block.timestamp + 60, v, r, s);
        assertEq(vault.free(dave), 700 * USD);
    }

    function test_RevertWhen_ThePermitIsNotTheOwners() public {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keyOf[alice], keccak256("not a permit"));
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(vault), 0, 700 * USD)
        );
        vm.prank(relayer);
        vault.depositWithPermit(dave, 700 * USD, block.timestamp + 60, v, r, s);
    }

    function test_AnyoneCanAddToDeskCapitalAndTheInsuranceFund() public {
        vm.startPrank(dave);
        token.approve(address(vault), 300 * USD);
        vault.fundDesk(200 * USD);
        vault.fundInsurance(100 * USD);
        vm.expectRevert(MarginVault.ZeroAmount.selector);
        vault.fundDesk(0);
        vm.expectRevert(MarginVault.ZeroAmount.selector);
        vault.fundInsurance(0);
        vm.stopPrank();

        assertEq(vault.deskCapital(), 2_000_200 * USD);
        assertEq(vault.insuranceFund(), 60_100 * USD);
        assertEq(vault.free(dave), 0);
        _assertSolvent();
    }

    // ------------------------------------------------------------------ withdrawals

    function test_WithdrawalTakesARequestAndADelay() public {
        vm.prank(alice);
        vm.expectEmit(address(vault));
        emit MarginVault.WithdrawRequested(alice, 1200 * USD, block.timestamp + 60);
        vault.requestWithdraw(1200 * USD);

        // The request moves nothing.
        assertEq(vault.free(alice), 5000 * USD);

        vm.warp(block.timestamp + 59);
        vm.expectRevert(abi.encodeWithSelector(MarginVault.NotReadyYet.selector, START + 60));
        vault.executeWithdraw(alice);

        vm.warp(block.timestamp + 1);
        // Anyone may run it. The tokens go to the client.
        vm.prank(relayer);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 1200 * USD);
        assertEq(vault.free(alice), 3800 * USD);
        _assertSolvent();

        vm.expectRevert(MarginVault.NothingPending.selector);
        vault.executeWithdraw(alice);
    }

    function test_ANewRequestReplacesTheOldOneAndRestartsTheDelay() public {
        vm.startPrank(alice);
        vault.requestWithdraw(1000 * USD);
        vm.warp(block.timestamp + 50);
        vault.requestWithdraw(300 * USD);
        vm.stopPrank();

        vm.warp(block.timestamp + 20);
        vm.expectRevert(abi.encodeWithSelector(MarginVault.NotReadyYet.selector, START + 110));
        vault.executeWithdraw(alice);

        vm.warp(block.timestamp + 40);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 300 * USD);
    }

    function test_ARequestCanBeCancelled() public {
        vm.startPrank(alice);
        vm.expectRevert(MarginVault.NothingPending.selector);
        vault.cancelWithdraw();
        vault.requestWithdraw(1000 * USD);
        vault.cancelWithdraw();
        vm.stopPrank();

        vm.warp(block.timestamp + 60);
        vm.expectRevert(MarginVault.NothingPending.selector);
        vault.executeWithdraw(alice);
    }

    function test_RevertWhen_RequestingNothing() public {
        vm.prank(alice);
        vm.expectRevert(MarginVault.ZeroAmount.selector);
        vault.requestWithdraw(0);
    }

    function test_AWithdrawalPaysWhatIsFreeWhenItRuns() public {
        vm.prank(alice);
        vault.requestWithdraw(9000 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 5000 * USD);
        assertEq(vault.free(alice), 0);
    }

    function _signedRequest(address trader, uint256 amount, uint256 deadline)
        internal
        returns (Withdraw memory request, bytes memory signature)
    {
        request = Withdraw({trader: trader, amount: amount, nonce: ++lastNonce, deadline: deadline});
        signature = _sign(keyOf[trader], vault.hashWithdraw(request));
    }

    function test_ASignedRequestCanBeSubmittedByAnyone() public {
        (Withdraw memory request, bytes memory signature) = _signedRequest(alice, 500 * USD, block.timestamp + 30);
        vm.prank(relayer);
        vault.requestWithdrawFor(request, signature);
        (uint128 amount, uint64 readyAt) = vault.withdrawals(alice);
        assertEq(amount, 500 * USD);
        assertEq(readyAt, START + 60);

        // The same signature cannot start the delay again.
        vm.expectRevert(MarginVault.RequestAlreadyUsed.selector);
        vault.requestWithdrawFor(request, signature);
    }

    function test_TheSignedRequestHashIsTheEip712Hash() public {
        (Withdraw memory request,) = _signedRequest(alice, 500 * USD, block.timestamp + 30);
        (, string memory name, string memory version, uint256 chainId, address verifyingContract,,) =
            vault.eip712Domain();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifyingContract
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Withdraw(address trader,uint256 amount,uint256 nonce,uint256 deadline)"),
                request.trader,
                request.amount,
                request.nonce,
                request.deadline
            )
        );
        assertEq(vault.hashWithdraw(request), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        assertEq(name, "Desk");
        assertEq(verifyingContract, address(vault));
    }

    function test_RevertWhen_ASignedRequestIsNotTheClients() public {
        Withdraw memory request = Withdraw({trader: alice, amount: 500 * USD, nonce: 1, deadline: block.timestamp + 30});
        bytes memory signature = _sign(keyOf[bob], vault.hashWithdraw(request));
        vm.expectRevert(MarginVault.BadSignature.selector);
        vault.requestWithdrawFor(request, signature);
    }

    function test_RevertWhen_ASignedRequestHasExpired() public {
        (Withdraw memory request, bytes memory signature) = _signedRequest(alice, 500 * USD, block.timestamp + 30);
        vm.warp(block.timestamp + 31);
        vm.expectRevert(MarginVault.RequestExpired.selector);
        vault.requestWithdrawFor(request, signature);
    }

    /// @dev The money-leak test: a client signs an order and asks for everything back at once. The fill
    /// settles inside the delay, and the withdrawal pays only what the position left free.
    function test_AWithdrawalCannotPullMarginFromUnderAPendingOrder() public {
        uint256 marginBps = _minMarginBps(STOCK, true, 100, STOCK_BASE, FX_BASE);
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, marginBps);
        vm.prank(alice);
        vault.requestWithdraw(5000 * USD);

        // The fill arrives two seconds later, well inside the 60 s delay.
        vm.warp(block.timestamp + 2);
        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        fill.issuedAt = order.expiry;
        fill.deadline = order.expiry + 30;
        _settle(order, fill);
        uint256 margin = vault.locked(alice);
        assertGt(margin, 0);

        vm.warp(START + 60);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 5000 * USD - margin);
        assertEq(vault.locked(alice), margin);
        assertEq(vault.free(alice), 0);
        _assertSolvent();
    }

    /// @dev The other order of events, which the contract cannot prevent: the withdrawal is asked for
    /// first, the order is signed 58 s later, the withdrawal runs, and the fill finds no collateral. A
    /// request reserves nothing onchain. The engine and the risk kernel must count a pending withdrawal as
    /// collateral that is not there, so that they never hedge an order like this one.
    function test_AWithdrawalAskedForEarlierRunsBeforeTheFillOfALaterOrder() public {
        vm.prank(alice);
        vault.requestWithdraw(5000 * USD);
        (uint128 pending,) = vault.withdrawals(alice);
        // What a service must treat as available: free collateral less the pending request.
        assertEq(vault.free(alice) - pending, 0);

        vm.warp(START + 58);
        uint256 marginBps = _minMarginBps(STOCK, true, 100, STOCK_BASE, FX_BASE);
        Order memory order = _order(alice, STOCK, true, 100, STOCK_BASE, marginBps);

        vm.warp(START + 60);
        vault.executeWithdraw(alice);
        assertEq(vault.free(alice), 0);

        Fill memory fill = _fillOf(order, STOCK_BASE, 100);
        (bytes memory deskSig, bytes memory riskSig) = _deskAndRisk(fill);
        bytes memory clientSig = _sign(keyOf[alice], settlement.hashOrder(order));
        vm.expectPartialRevert(MarginVault.InsufficientFree.selector);
        settlement.settle(order, clientSig, fill, deskSig, riskSig);
        _assertSolvent();
    }

    function test_RevertWhen_NothingIsFreeWhenTheWithdrawalRuns() public {
        vm.prank(alice);
        vault.requestWithdraw(100 * USD);
        vm.prank(address(settlement));
        vault.lock(alice, 5000 * USD);
        vm.warp(block.timestamp + 60);
        vm.expectRevert(abi.encodeWithSelector(MarginVault.InsufficientFree.selector, 100 * USD, 0));
        vault.executeWithdraw(alice);
    }

    // ------------------------------------------------------------------ an account's own money, and profit

    /// @dev A profit for a client, as the settlement contract pays one.
    function _profit(address trader, uint256 amount) internal {
        vm.prank(address(settlement));
        vault.release(trader, 0, int256(amount), 0);
    }

    function _withdraw(address trader, uint256 amount) internal {
        vm.prank(trader);
        vault.requestWithdraw(amount);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(trader);
    }

    function _raiseCeiling(uint256 ceiling) internal {
        _throughTimelock(address(vault), abi.encodeCall(vault.setCreditCeiling, (ceiling)));
    }

    function test_APauseHoldsProfitAndNotAnAccountsOwnMoney() public {
        _profit(alice, 300 * USD);
        vm.prank(alice);
        vault.requestWithdraw(5300 * USD);
        vm.prank(ops.guardian);
        limits.pause();
        vm.warp(block.timestamp + 60);

        // Her own 5,000 are paid in the pause. The profit is refused, and held from this moment.
        vm.expectEmit(address(vault));
        emit MarginVault.ProfitHeld(alice, 300 * USD, block.timestamp);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 5000 * USD);
        assertEq(vault.netDeposits(alice), 0);
        (uint128 heldAmount, uint64 since) = vault.held(alice);
        assertEq(heldAmount, 300 * USD);
        assertEq(since, block.timestamp);
        (uint128 asked,) = vault.withdrawals(alice);
        assertEq(asked, 300 * USD, "what was refused stays requested");

        // After the unpause the rest is paid, and nothing is held any more.
        _throughTimelock(address(limits), abi.encodeCall(limits.unpause, ()));
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 5300 * USD);
        (heldAmount,) = vault.held(alice);
        assertEq(heldAmount, 0);
        _assertSolvent();
    }

    function test_RevertWhen_DepositingInAPause() public {
        token.transfer(alice, 100 * USD);
        vm.prank(ops.guardian);
        limits.pause();
        vm.startPrank(alice);
        token.approve(address(vault), 100 * USD);
        vm.expectRevert(MarginVault.Paused.selector);
        vault.deposit(100 * USD);
        vm.stopPrank();
    }

    function test_OnlyProfitCountsAgainstTheHourlyAllowance() public {
        // 150,000 of an account's own money leave in one hour, and use none of the allowance of 100,000.
        address whale = _trader("whale", 150_000 * USD);
        _withdraw(whale, 150_000 * USD);
        assertEq(token.balanceOf(whale), 150_000 * USD);
        assertEq(vault.netDeposits(whale), 0);
        assertEq(vault.outflowLastHour(), 0);

        _profit(alice, 400 * USD);
        _withdraw(alice, 5400 * USD);
        assertEq(token.balanceOf(alice), 5400 * USD);
        assertEq(vault.outflowLastHour(), 400 * USD);
        _assertSolvent();
    }

    /// @dev F-01 of the independent review. The allowance was one figure for everybody, net of everybody's
    /// deposits: twenty addresses that took their own money out at the start of an hour and put it back at
    /// its end left nothing for anybody else, every hour, at no cost.
    function test_StrangersWhoMoveTheirOwnMoneyTakeNobodysAllowance() public {
        address[] memory strangers = new address[](20);
        for (uint256 i = 0; i < strangers.length; ++i) {
            strangers[i] = _trader(string.concat("stranger ", vm.toString(i)), 5000 * USD);
            vm.prank(strangers[i]);
            vault.requestWithdraw(5000 * USD);
        }
        _profit(alice, 1000 * USD);
        vm.prank(alice);
        vault.requestWithdraw(6000 * USD);

        vm.warp(block.timestamp + 60);
        for (uint256 i = 0; i < strangers.length; ++i) {
            vault.executeWithdraw(strangers[i]);
        }
        assertEq(vault.outflowLastHour(), 0, "their own money is not counted");
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 6000 * USD, "her withdrawal is paid in the same hour");
    }

    function test_ProfitTakenOutPutBackAndTakenOutAgainCountsOnce() public {
        _profit(alice, 10_000 * USD);
        _withdraw(alice, 15_000 * USD);
        assertEq(vault.outflowLastHour(), 10_000 * USD);

        // What comes back is a deposit: from now on it is her own.
        vm.startPrank(alice);
        token.approve(address(vault), 15_000 * USD);
        vault.deposit(15_000 * USD);
        vm.stopPrank();
        assertEq(vault.netDeposits(alice), 15_000 * USD);
        // A deposit gives nothing back to the allowance either.
        assertEq(vault.outflowLastHour(), 10_000 * USD);
        _withdraw(alice, 15_000 * USD);
        assertEq(vault.outflowLastHour(), 10_000 * USD);
        assertEq(token.balanceOf(alice), 15_000 * USD);
    }

    function test_ProfitBeyondTheAllowanceIsPaidInPartAndTheRestIsHeld() public {
        _raiseCeiling(1_000_000 * USD);
        _profit(alice, 150_000 * USD);
        vm.prank(alice);
        vault.requestWithdraw(155_000 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        // Her own 5,000, and the 100,000 the hour allows.
        assertEq(token.balanceOf(alice), 105_000 * USD);
        (uint128 heldAmount, uint64 since) = vault.held(alice);
        assertEq(heldAmount, 50_000 * USD);
        assertEq(since, block.timestamp);

        // Asked again in the same hour: nothing is paid, and the clock of what is held is not started again.
        vm.warp(block.timestamp + 600);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 105_000 * USD);
        (, uint64 sinceThen) = vault.held(alice);
        assertEq(sinceThen, since);

        // An hour after the payment the allowance is back.
        vm.warp(block.timestamp + 3600);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 155_000 * USD);
        (heldAmount,) = vault.held(alice);
        assertEq(heldAmount, 0);
        _assertSolvent();
    }

    /// @dev The first version counted by the clock hour: one allowance left in its last second and another
    /// in the first second of the next.
    function test_NoMoreThanTheAllowanceLeavesInAny55Minutes() public {
        _raiseCeiling(1_000_000 * USD);
        _profit(alice, 100_000 * USD);
        _profit(bob, 100_000 * USD);
        vm.prank(alice);
        vault.requestWithdraw(105_000 * USD);
        vm.prank(bob);
        vault.requestWithdraw(105_000 * USD);

        uint256 turn = (block.timestamp / 3600 + 1) * 3600;
        vm.warp(turn - 1);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 105_000 * USD);

        vm.warp(turn + 1);
        vault.executeWithdraw(bob);
        assertEq(token.balanceOf(bob), 5000 * USD, "his own money, and no profit: the hour's allowance is used");
        vm.warp(turn - 1 + 55 * 60);
        vault.executeWithdraw(bob);
        assertEq(token.balanceOf(bob), 5000 * USD);
        // An hour after Alice's payment its slot has left the window.
        vm.warp(turn - 1 + 3600);
        vault.executeWithdraw(bob);
        assertEq(token.balanceOf(bob), 105_000 * USD);
    }

    /// @dev F-07 (c) of the independent review: the risk signer's key lowered the cap to nothing, and
    /// nothing ended that.
    function test_AKeyThatLowersTheAllowanceHoldsProfitForTwoSimulatedDaysAndNoLonger() public {
        _profit(alice, 300 * USD);
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        vm.prank(alice);
        vault.requestWithdraw(5300 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 5000 * USD);
        uint256 since = block.timestamp;

        // Statements keep coming, so the hatch for everybody stays shut.
        vm.warp(START + DAY);
        _attest(0);
        vm.prank(alice);
        vm.expectRevert(MarginVault.HatchShut.selector);
        vault.escapeWithdraw();
        vm.warp(START + 2 * DAY);
        _attest(1);

        // Two simulated days after the refusal she takes it out herself. A pause changes nothing about it.
        vm.warp(since + vault.HOLD_LIMIT());
        assertTrue(recon.alive());
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(token.balanceOf(alice), 5300 * USD);
        (uint128 heldAmount,) = vault.held(alice);
        assertEq(heldAmount, 0);
        (uint128 asked,) = vault.withdrawals(alice);
        assertEq(asked, 0);
        _assertSolvent();
    }

    /// @dev A request may name any amount. One that stands from an account's first day must not make
    /// profit that comes later two days old at once.
    function test_ProfitCreditedAfterARefusalNeedsAClockOfItsOwn() public {
        _profit(alice, 10 * USD);
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        vm.prank(alice);
        vault.requestWithdraw(1_000_000 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        uint256 since = block.timestamp;
        (uint128 heldAmount,) = vault.held(alice);
        assertEq(heldAmount, 10 * USD, "only what was free and was refused");

        _profit(alice, 50_000 * USD);
        vm.warp(START + DAY);
        _attest(0);
        vm.warp(START + 2 * DAY);
        _attest(1);
        vm.warp(since + vault.HOLD_LIMIT());
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(token.balanceOf(alice), 5010 * USD, "the hatch pays what was refused then, and no more");

        // The rest needs a refusal of its own, and two simulated days from that.
        vm.prank(alice);
        vm.expectRevert(MarginVault.HatchShut.selector);
        vault.escapeWithdraw();
        vm.prank(alice);
        vault.requestWithdraw(50_000 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        (uint128 heldLater, uint64 sinceLater) = vault.held(alice);
        assertEq(heldLater, 50_000 * USD);
        assertEq(sinceLater, block.timestamp);
    }

    function test_TheHatchPaysWhatIsHeldInsideTheAdminsAllowanceAndKeepsTheRestHeld() public {
        _raiseCeiling(1_000_000 * USD);
        _profit(alice, 150_000 * USD);
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        vm.prank(alice);
        vault.requestWithdraw(155_000 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        (, uint64 since) = vault.held(alice);

        vm.warp(START + DAY);
        _attest(0);
        vm.warp(START + 2 * DAY);
        _attest(1);
        vm.warp(START + 3 * DAY);
        _attest(2);
        assertGe(block.timestamp, since + vault.HOLD_LIMIT());

        // The key lowered the allowance to nothing. The hatch counts against the timelock's 100,000.
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(token.balanceOf(alice), 105_000 * USD);
        (uint128 heldAmount, uint64 sinceThen) = vault.held(alice);
        assertEq(heldAmount, 50_000 * USD);
        assertEq(sinceThen, since);
        (uint128 asked,) = vault.withdrawals(alice);
        assertEq(asked, 50_000 * USD);
    }

    function test_ASmallerRequestShrinksWhatIsHeldAndKeepsItsClock() public {
        _profit(alice, 300 * USD);
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(alice);
        vault.requestWithdraw(5300 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        (, uint64 since) = vault.held(alice);

        vm.prank(alice);
        vault.requestWithdraw(100 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        (uint128 heldAmount, uint64 sinceThen) = vault.held(alice);
        assertEq(heldAmount, 100 * USD);
        assertEq(sinceThen, since);
    }

    function test_ARequestThatIsTakenBackHoldsNothing() public {
        _profit(alice, 300 * USD);
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(alice);
        vault.requestWithdraw(5300 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        vm.prank(alice);
        vault.cancelWithdraw();
        (uint128 heldAmount,) = vault.held(alice);
        assertEq(heldAmount, 0);
    }

    function test_TheAdminsHoldStopsProfitForADayAndIsNotRenewed() public {
        _profit(alice, 300 * USD);
        // Ending a hold that does not stand changes nothing.
        vm.prank(address(timelock));
        vault.endProfitHold();
        assertEq(vault.profitHeldUntil(), 0);
        _throughTimelock(address(vault), abi.encodeCall(vault.holdProfit, ()));
        uint256 until = vault.profitHeldUntil();
        assertEq(until, block.timestamp + 24 hours);

        vm.prank(alice);
        vault.requestWithdraw(5300 * USD);
        vm.warp(block.timestamp + 60);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 5000 * USD, "her own money is not held");

        // Nobody but the timelock holds, and the timelock not again before a week after the hold's end.
        vm.prank(ops.admin);
        vm.expectRevert(MarginVault.NotAllowed.selector);
        vault.holdProfit();
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(MarginVault.HoldTooSoon.selector, until + 7 days));
        vault.holdProfit();

        vm.warp(until);
        vault.executeWithdraw(alice);
        assertEq(token.balanceOf(alice), 5300 * USD);

        vm.warp(until + 7 days - 1);
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(MarginVault.HoldTooSoon.selector, until + 7 days));
        vault.holdProfit();
        vm.warp(until + 7 days);
        vm.prank(address(timelock));
        vault.holdProfit();
        assertEq(vault.profitHeldUntil(), block.timestamp + 24 hours);

        // The admin ends a hold early. The week counts from there.
        vm.prank(ops.guardian);
        vm.expectRevert(MarginVault.NotAllowed.selector);
        vault.endProfitHold();
        vm.prank(address(timelock));
        vault.endProfitHold();
        assertEq(vault.profitHeldUntil(), block.timestamp);
    }

    function test_TheAdminsHoldAlsoStopsProfitInTheHatch() public {
        _profit(alice, 300 * USD);
        vm.prank(address(timelock));
        vault.holdProfit();
        vm.warp(block.timestamp + 3601);
        assertFalse(recon.alive());
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(token.balanceOf(alice), 5000 * USD, "her own money, at once");
        vm.prank(alice);
        vm.expectRevert(MarginVault.NothingPayable.selector);
        vault.escapeWithdraw();
    }

    // ------------------------------------------------------------------ the ceiling on what becomes profit

    function test_DeskCapitalBecomesClientsProfitUnderACeiling() public {
        _profit(alice, 60_000 * USD);
        assertEq(vault.creditedLastHour(), 60_000 * USD);

        vm.startPrank(address(settlement));
        // Gross: what another client loses in the same hour gives no room back.
        vault.lock(bob, 1000 * USD);
        vault.release(bob, 1000 * USD, -int256(1000 * USD), 0);
        vm.expectRevert(
            abi.encodeWithSelector(MarginVault.CreditCeilingReached.selector, 100_000 * USD, 100_000 * USD + 1)
        );
        vault.release(carol, 0, int256(40_000 * USD + 1), 0);
        vault.release(carol, 0, int256(40_000 * USD), 0);
        vm.stopPrank();
        assertEq(vault.creditedLastHour(), 100_000 * USD);

        // An hour later the room is back.
        vm.warp(block.timestamp + 3600);
        assertEq(vault.creditedLastHour(), 0);
        _profit(alice, 100_000 * USD);
        _assertSolvent();
    }

    function test_InterestPaidToAClientCountsAndWaitsWhenTheCeilingIsFull() public {
        _profit(alice, 99_995 * USD);
        vm.startPrank(address(settlement));
        assertEq(vault.payInterest(bob, 7 * USD), 0, "not paid now: it is sent again later");
        assertEq(vault.free(bob), 5000 * USD);
        assertEq(vault.payInterest(bob, 5 * USD), 5 * USD);
        vm.stopPrank();
        assertEq(vault.creditedLastHour(), 100_000 * USD);
    }

    function test_ALockHoldsTheProfitItsFillCanPayAndGivesBackWhatWasNotPaid() public {
        vm.startPrank(address(settlement));
        uint256 slot = vault.holdCredit(70_000 * USD);
        assertEq(vault.creditedLastHour(), 70_000 * USD);
        vm.expectRevert(
            abi.encodeWithSelector(MarginVault.CreditCeilingReached.selector, 100_000 * USD, 100_000 * USD + 1)
        );
        vault.holdCredit(30_000 * USD + 1);
        vault.giveBackCredit(slot, 70_000 * USD);
        assertEq(vault.creditedLastHour(), 0);

        // What has left the window is not given back a second time.
        slot = vault.holdCredit(10 * USD);
        vm.warp(block.timestamp + 3600);
        vault.holdCredit(20 * USD);
        vault.giveBackCredit(slot, 10 * USD);
        assertEq(vault.creditedLastHour(), 20 * USD);
        vm.stopPrank();

        vm.prank(alice);
        vm.expectRevert(MarginVault.OnlySettlement.selector);
        vault.holdCredit(1);
        vm.prank(alice);
        vm.expectRevert(MarginVault.OnlySettlement.selector);
        vault.giveBackCredit(slot, 1);
    }

    function test_OnlyTheAdminSetsTheCeiling() public {
        vm.prank(ops.riskSigner);
        vm.expectRevert(MarginVault.NotAllowed.selector);
        vault.setCreditCeiling(1);
        vm.prank(ops.admin);
        vm.expectRevert(MarginVault.NotAllowed.selector);
        vault.setCreditCeiling(1);
        vm.expectEmit(address(vault));
        emit MarginVault.CreditCeilingSet(100_000 * USD, 250_000 * USD);
        vm.prank(address(timelock));
        vault.setCreditCeiling(250_000 * USD);
        assertEq(vault.creditCeiling(), 250_000 * USD);
    }

    function test_TheRiskSignerLowersTheAllowanceAndOnlyTheAdminRaisesIt() public {
        vm.prank(ops.riskSigner);
        vm.expectEmit(address(vault));
        emit MarginVault.OutflowCapSet(100_000 * USD, 10_000 * USD);
        vault.setHourlyOutflowCap(10_000 * USD);
        assertEq(vault.hourlyOutflowCap(), 10_000 * USD);
        assertEq(vault.adminOutflowCap(), 100_000 * USD, "the admin's figure is the admin's alone");

        vm.prank(ops.riskSigner);
        vm.expectRevert(MarginVault.NotAllowed.selector);
        vault.setHourlyOutflowCap(10_000 * USD + 1);
        vm.prank(ops.guardian);
        vm.expectRevert(MarginVault.NotAllowed.selector);
        vault.setHourlyOutflowCap(1);
        // The admin key itself cannot do it either. Only the timelock can, after the delay.
        vm.prank(ops.admin);
        vm.expectRevert(MarginVault.NotAllowed.selector);
        vault.setHourlyOutflowCap(500_000 * USD);

        _throughTimelock(address(vault), abi.encodeCall(vault.setHourlyOutflowCap, (500_000 * USD)));
        assertEq(vault.hourlyOutflowCap(), 500_000 * USD);
        assertEq(vault.adminOutflowCap(), 500_000 * USD);
    }

    // ------------------------------------------------------------------ the escape hatch

    function test_RevertWhen_EscapingWhileTheHeartbeatIsAlive() public {
        vm.prank(alice);
        vm.expectRevert(MarginVault.HatchShut.selector);
        vault.escapeWithdraw();
    }

    function test_WithoutAHeartbeatOwnMoneyLeavesAtOnceAndProfitInsideTheAdminsAllowance() public {
        _raiseCeiling(1_000_000 * USD);
        _profit(alice, 150_000 * USD);
        // A pause and an allowance that a key lowered to nothing hold nobody once the attestor is silent.
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);
        vm.warp(block.timestamp + 3601);
        assertFalse(recon.alive());

        vm.prank(alice);
        vm.expectEmit(address(vault));
        emit MarginVault.EscapeWithdrawn(alice, 105_000 * USD);
        vault.escapeWithdraw();
        assertEq(token.balanceOf(alice), 105_000 * USD);

        // The rest of the profit waits for the hour, as everybody's does: the hatch does not lift the rate.
        vm.prank(alice);
        vm.expectRevert(MarginVault.NothingPayable.selector);
        vault.escapeWithdraw();
        vm.warp(block.timestamp + 3600);
        vm.prank(alice);
        vault.escapeWithdraw();
        assertEq(token.balanceOf(alice), 155_000 * USD);
        _assertSolvent();
    }

    function test_WithoutAHeartbeatClientsWithdrawAtOnce() public {
        vm.prank(alice);
        vault.requestWithdraw(100 * USD);
        // A pause and a zero cap do not hold a client back once the operator has gone silent.
        vm.prank(ops.guardian);
        limits.pause();
        vm.prank(ops.riskSigner);
        vault.setHourlyOutflowCap(0);

        vm.warp(START + 3600);
        assertTrue(recon.alive());
        vm.warp(START + 3601);
        assertFalse(recon.alive());

        vm.prank(alice);
        vm.expectEmit(address(vault));
        emit MarginVault.EscapeWithdrawn(alice, 5000 * USD);
        vault.escapeWithdraw();
        assertEq(token.balanceOf(alice), 5000 * USD);
        assertEq(vault.free(alice), 0);
        (uint128 pending,) = vault.withdrawals(alice);
        assertEq(pending, 0);
        _assertSolvent();

        vm.prank(alice);
        vm.expectRevert(MarginVault.ZeroAmount.selector);
        vault.escapeWithdraw();
    }

    // ------------------------------------------------------------------ what only the settlement contract may do

    function test_RevertWhen_AnyoneElseMovesCollateral() public {
        vm.startPrank(ops.riskSigner);
        vm.expectRevert(MarginVault.OnlySettlement.selector);
        vault.lock(alice, 1);
        vm.expectRevert(MarginVault.OnlySettlement.selector);
        vault.release(alice, 0, int256(1000 * USD), 0);
        vm.expectRevert(MarginVault.OnlySettlement.selector);
        vault.coverBadDebt(1);
        vm.expectRevert(MarginVault.OnlySettlement.selector);
        vault.chargeInterest(alice, 1, 0);
        vm.expectRevert(MarginVault.OnlySettlement.selector);
        vault.payInterest(alice, 1);
        vm.stopPrank();
    }

    function test_LockMovesFreeCollateralIntoMargin() public {
        vm.startPrank(address(settlement));
        vm.expectEmit(address(vault));
        emit MarginVault.Locked(alice, 1500 * USD);
        vault.lock(alice, 1500 * USD);
        assertEq(vault.free(alice), 3500 * USD);
        assertEq(vault.locked(alice), 1500 * USD);
        vm.expectRevert(abi.encodeWithSelector(MarginVault.InsufficientFree.selector, 3500 * USD + 1, 3500 * USD));
        vault.lock(alice, 3500 * USD + 1);
        vm.stopPrank();
        _assertSolvent();
    }

    function test_AProfitIsPaidByTheDesk() public {
        vm.startPrank(address(settlement));
        vault.lock(alice, 1000 * USD);
        (uint256 badDebt, uint256 fromInsurance, uint256 feePaid) =
            vault.release(alice, 1000 * USD, int256(250 * USD), 0);
        vm.stopPrank();
        assertEq(badDebt, 0);
        assertEq(fromInsurance, 0);
        assertEq(feePaid, 0);
        assertEq(vault.free(alice), 5250 * USD);
        assertEq(vault.locked(alice), 0);
        assertEq(vault.deskCapital(), 2_000_000 * USD - 250 * USD);
        _assertSolvent();
    }

    function test_ALossWithinMarginGoesToTheDesk() public {
        vm.startPrank(address(settlement));
        vault.lock(alice, 1000 * USD);
        (uint256 badDebt,,) = vault.release(alice, 1000 * USD, -int256(400 * USD), 0);
        vm.stopPrank();
        assertEq(badDebt, 0);
        assertEq(vault.free(alice), 4600 * USD);
        assertEq(vault.deskCapital(), 2_000_400 * USD);
        assertEq(vault.insuranceFund(), 60_000 * USD);
        _assertSolvent();
    }

    function test_ALossBeyondMarginIsBadDebtThatTheInsuranceFundPaysFirst() public {
        vm.startPrank(address(settlement));
        vault.lock(alice, 1000 * USD);
        vm.expectEmit(address(vault));
        emit MarginVault.Released(alice, 1000 * USD, -int256(1300 * USD), 0, 300 * USD, 300 * USD);
        (uint256 badDebt, uint256 fromInsurance,) = vault.release(alice, 1000 * USD, -int256(1300 * USD), 0);
        vm.stopPrank();

        // The client lost the margin and not a cent more.
        assertEq(vault.free(alice), 4000 * USD);
        assertEq(badDebt, 300 * USD);
        assertEq(fromInsurance, 300 * USD);
        assertEq(vault.insuranceFund(), 59_700 * USD);
        assertEq(vault.deskCapital(), 2_000_000 * USD + 1000 * USD + 300 * USD);
        _assertSolvent();
    }

    function test_TheDeskBearsWhatTheInsuranceFundCannotPay() public {
        vm.startPrank(address(settlement));
        vault.lock(alice, 1000 * USD);
        (uint256 badDebt, uint256 fromInsurance,) = vault.release(alice, 1000 * USD, -int256(91_000 * USD), 0);
        vm.stopPrank();
        assertEq(badDebt, 90_000 * USD);
        assertEq(fromInsurance, 60_000 * USD);
        assertEq(vault.insuranceFund(), 0);
        // No other client paid: Bob and Carol are untouched.
        assertEq(vault.free(bob), 5000 * USD);
        assertEq(vault.free(carol), 5000 * USD);
        _assertSolvent();
    }

    function test_AFeeComesOutOfWhatIsLeftForTheClient() public {
        vm.startPrank(address(settlement));
        vault.lock(alice, 1000 * USD);
        (,, uint256 feePaid) = vault.release(alice, 600 * USD, -int256(580 * USD), 50 * USD);
        // Only 20 was left of this part of the margin, so the fee is 20.
        assertEq(feePaid, 20 * USD);
        assertEq(vault.insuranceFund(), 60_020 * USD);
        (,, feePaid) = vault.release(alice, 400 * USD, int256(10 * USD), 50 * USD);
        assertEq(feePaid, 50 * USD);
        vm.stopPrank();
        assertEq(vault.free(alice), 4000 * USD + 0 + 360 * USD);
        _assertSolvent();
    }

    function test_AProfitTheDeskCannotPayComesFromTheInsuranceFund() public {
        vm.startPrank(address(settlement));
        vault.lock(alice, 1000 * USD);
        vm.stopPrank();
        _raiseCeiling(10_000_000 * USD);
        vm.startPrank(address(settlement));
        vault.release(alice, 500 * USD, int256(2_010_000 * USD), 0);
        assertEq(vault.deskCapital(), 0);
        assertEq(vault.insuranceFund(), 50_000 * USD);

        vm.expectRevert(abi.encodeWithSelector(MarginVault.DeskCannotPay.selector, 50_000 * USD + 1, 50_000 * USD));
        vault.release(alice, 500 * USD, int256(50_000 * USD + 1), 0);
        vm.stopPrank();
        _assertSolvent();
    }

    function test_CoverBadDebtMovesInsuranceToTheDesk() public {
        vm.startPrank(address(settlement));
        vm.expectEmit(address(vault));
        emit MarginVault.BadDebtCovered(25_000 * USD, 25_000 * USD);
        assertEq(vault.coverBadDebt(25_000 * USD), 25_000 * USD);
        assertEq(vault.coverBadDebt(50_000 * USD), 35_000 * USD);
        assertEq(vault.coverBadDebt(1), 0);
        vm.stopPrank();
        assertEq(vault.insuranceFund(), 0);
        assertEq(vault.deskCapital(), 2_060_000 * USD);
        _assertSolvent();
    }

    function test_InterestComesFromFreeCollateralFirstAndThenFromMargin() public {
        vm.startPrank(address(settlement));
        vault.lock(alice, 4990 * USD);
        // 10 is free. A charge of 4 leaves the margin alone.
        assertEq(vault.chargeInterest(alice, 4 * USD, 4990 * USD), 0);
        assertEq(vault.free(alice), 6 * USD);
        // A charge of 9 takes the 6 that are free and 3 from the margin.
        assertEq(vault.chargeInterest(alice, 9 * USD, 4990 * USD), 3 * USD);
        assertEq(vault.free(alice), 0);
        assertEq(vault.locked(alice), 4987 * USD);
        // A charge never takes more from the margin than the position has.
        assertEq(vault.chargeInterest(alice, 100 * USD, 40 * USD), 40 * USD);
        assertEq(vault.locked(alice), 4947 * USD);
        vm.stopPrank();
        assertEq(vault.deskCapital(), 2_000_000 * USD + 4 * USD + 9 * USD + 40 * USD);
        _assertSolvent();
    }

    function test_TheDeskPaysInterestAsFarAsItsCapitalReaches() public {
        _raiseCeiling(10_000_000 * USD);
        vm.startPrank(address(settlement));
        assertEq(vault.payInterest(alice, 7 * USD), 7 * USD);
        assertEq(vault.free(alice), 5007 * USD);
        assertEq(vault.payInterest(alice, 3_000_000 * USD), 2_000_000 * USD - 7 * USD);
        assertEq(vault.deskCapital(), 0);
        vm.stopPrank();
        _assertSolvent();
    }

    /// @dev Whatever is released, the sum of all accounts stays the same, and the client never gets back
    /// less than nothing or loses more than the margin.
    function testFuzz_ReleaseMovesMoneyButCreatesNone(uint256 margin, int256 pnl, uint256 fee) public {
        margin = bound(margin, 0, 5000 * USD);
        // No more than the hour's ceiling on what desk capital may become a client's.
        pnl = bound(pnl, -int256(200_000 * USD), int256(100_000 * USD));
        fee = bound(fee, 0, 1000 * USD);
        uint256 before = vault.accounted();

        vm.startPrank(address(settlement));
        vault.lock(alice, margin);
        (uint256 badDebt, uint256 fromInsurance, uint256 feePaid) = vault.release(alice, margin, pnl, fee);
        vm.stopPrank();

        assertEq(vault.accounted(), before);
        assertEq(vault.locked(alice), 0);
        assertGe(vault.free(alice) + margin, 5000 * USD, "the client lost more than the margin");
        assertLe(fromInsurance, badDebt);
        assertLe(feePaid, fee);
        if (pnl >= 0) assertEq(badDebt, 0);
        _assertSolvent();
    }

    // ------------------------------------------------------------------ construction

    function test_RevertWhen_BuiltWithoutATokenOrASettlementContract() public {
        vm.expectRevert(MarginVault.ZeroAddress.selector);
        new MarginVault("Desk", IERC20(address(0)), address(1), address(2), address(3), address(4), 60, 0, 0);
        vm.expectRevert(MarginVault.ZeroAddress.selector);
        new MarginVault("Desk", IERC20(address(token)), address(0), address(2), address(3), address(4), 60, 0, 0);
    }

    function test_RevertWhen_BuiltWithoutAnAttestorLimitsOrAdmin() public {
        IERC20 collateral = IERC20(address(token));
        vm.expectRevert(MarginVault.ZeroAddress.selector);
        new MarginVault("Desk", collateral, address(1), address(0), address(3), address(4), 60, 0, 0);
        vm.expectRevert(MarginVault.ZeroAddress.selector);
        new MarginVault("Desk", collateral, address(1), address(2), address(0), address(4), 60, 0, 0);
        vm.expectRevert(MarginVault.ZeroAddress.selector);
        new MarginVault("Desk", collateral, address(1), address(2), address(3), address(0), 60, 0, 0);
    }
}
