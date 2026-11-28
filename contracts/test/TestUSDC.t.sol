// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {TestUSDC} from "../src/TestUSDC.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Test} from "forge-std/Test.sol";

contract TestUSDCTest is Test {
    uint256 internal constant USD = 1e6;

    TestUSDC internal token;
    address internal admin = makeAddr("admin");
    address internal faucetOperator = makeAddr("faucet operator");
    address internal treasury = makeAddr("treasury");
    address internal user = makeAddr("user");

    function setUp() public {
        token = new TestUSDC(admin, faucetOperator, treasury, 3_000_000 * USD);
    }

    function test_HasSixDecimalsAndSaysWhatItIs() public view {
        assertEq(token.decimals(), 6);
        assertEq(token.symbol(), "tUSDC");
        assertEq(token.name(), "Test USD Collateral");
    }

    function test_TheTreasurySupplyIsMintedOnce() public view {
        assertEq(token.balanceOf(treasury), 3_000_000 * USD);
        assertEq(token.totalSupply(), 3_000_000 * USD);
    }

    function test_TheFaucetGivesFiveThousand() public {
        vm.expectEmit(address(token));
        emit TestUSDC.FaucetClaimed(user);
        vm.prank(faucetOperator);
        token.faucet(user);
        assertEq(token.balanceOf(user), 5000 * USD);
        assertTrue(token.claimed(user));
        assertEq(token.totalSupply(), 3_005_000 * USD);
    }

    function test_RevertWhen_AnAddressIsPaidTwice() public {
        vm.startPrank(faucetOperator);
        token.faucet(user);
        vm.expectRevert(abi.encodeWithSelector(TestUSDC.AlreadyClaimed.selector, user));
        token.faucet(user);
        vm.stopPrank();
    }

    function test_AnAddressThatSpentItsTokensIsStillPaidOnlyOnce() public {
        vm.prank(faucetOperator);
        token.faucet(user);
        vm.prank(user);
        token.transfer(treasury, 5000 * USD);
        vm.prank(faucetOperator);
        vm.expectRevert(abi.encodeWithSelector(TestUSDC.AlreadyClaimed.selector, user));
        token.faucet(user);
    }

    function test_RevertWhen_SomeoneElseRunsTheFaucet() public {
        bytes32 role = token.FAUCET_ROLE();
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, user, role));
        vm.prank(user);
        token.faucet(user);

        // Not even the admin: the admin can grant the role, not use it.
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, role));
        vm.prank(admin);
        token.faucet(user);
    }

    function test_TheAdminCanMoveTheFaucetRole() public {
        address next = makeAddr("next operator");
        bytes32 role = token.FAUCET_ROLE();
        vm.startPrank(admin);
        token.grantRole(role, next);
        token.revokeRole(role, faucetOperator);
        vm.stopPrank();

        vm.prank(next);
        token.faucet(user);
        assertEq(token.balanceOf(user), 5000 * USD);
    }

    function test_RevertWhen_DeployedWithoutAnAdminOrAnOperator() public {
        vm.expectRevert(TestUSDC.ZeroAddress.selector);
        new TestUSDC(address(0), faucetOperator, treasury, 1);
        vm.expectRevert(TestUSDC.ZeroAddress.selector);
        new TestUSDC(admin, address(0), treasury, 1);
    }

    function test_PermitSetsAnAllowanceFromASignature() public {
        (address owner, uint256 key) = makeAddrAndKey("owner");
        address spender = makeAddr("spender");
        uint256 deadline = block.timestamp + 60;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                owner,
                spender,
                123 * USD,
                token.nonces(owner),
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);

        token.permit(owner, spender, 123 * USD, deadline, v, r, s);
        assertEq(token.allowance(owner, spender), 123 * USD);
        assertEq(token.nonces(owner), 1);
    }

    function testFuzz_SupplyIsTheTreasuryPlusFiveThousandPerClaim(uint8 claims) public {
        for (uint256 i = 0; i < claims; ++i) {
            vm.prank(faucetOperator);
            token.faucet(address(uint160(0x1000 + i)));
        }
        assertEq(token.totalSupply(), 3_000_000 * USD + uint256(claims) * 5000 * USD);
    }
}
