// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IDeskBook} from "../src/DeskBook.sol";
import {DeskLimits} from "../src/DeskLimits.sol";
import {DeskSettlement} from "../src/DeskSettlement.sol";
import {Kind, Lock, State, Terms} from "../src/DeskTypes.sol";
import {MarginVault} from "../src/MarginVault.sol";
import {IDeskLimits} from "../src/interfaces/IDeskLimits.sol";
import {IMarginVault} from "../src/interfaces/IMarginVault.sol";
import {IReconAttestor} from "../src/interfaces/IReconAttestor.sol";
import {DeskFixture} from "./DeskFixture.sol";

/// @notice What the deployment leaves behind: the wiring, the parameters and the funding.
contract DeployTest is DeskFixture {
    function test_ContractsPointAtEachOther() public view {
        assertEq(address(settlement.VAULT()), address(vault));
        assertEq(address(settlement.RECON()), address(recon));
        assertEq(address(settlement.LIMITS()), address(limits));
        assertEq(vault.SETTLEMENT(), address(settlement));
        assertEq(vault.RECON(), address(recon));
        assertEq(vault.LIMITS(), address(limits));
        assertEq(address(vault.TOKEN()), address(token));
        assertEq(recon.SETTLEMENT(), address(settlement));
        assertEq(recon.LIMITS(), address(limits));
        assertEq(limits.RECON(), address(recon));
    }

    function test_TheAdminIsTheTimelock() public view {
        assertEq(limits.ADMIN(), address(timelock));
        assertEq(vault.ADMIN(), address(timelock));
        assertTrue(token.hasRole(token.DEFAULT_ADMIN_ROLE(), address(timelock)));
        assertEq(timelock.getMinDelay(), 120);
        assertTrue(timelock.hasRole(timelock.PROPOSER_ROLE(), ops.admin));
        assertTrue(timelock.hasRole(timelock.EXECUTOR_ROLE(), ops.admin));
        // Nobody holds the timelock's own admin role but the timelock.
        assertFalse(timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), ops.admin));
        assertFalse(timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), address(this)));
    }

    function test_RolesAreTheOperators() public view {
        assertEq(limits.riskSigner(), ops.riskSigner);
        assertEq(limits.deskSigner(), ops.deskSigner);
        assertEq(limits.attestor(), ops.attestor);
        assertEq(limits.guardian(), ops.guardian);
        assertTrue(token.hasRole(token.FAUCET_ROLE(), ops.faucetOperator));
        assertFalse(token.hasRole(token.FAUCET_ROLE(), address(this)));
    }

    function test_TheDeskIsFunded() public view {
        assertEq(vault.deskCapital(), 2_000_000 * USD);
        assertEq(vault.insuranceFund(), 60_000 * USD);
        assertEq(limits.capital(), 2_000_000 * USD);
        assertEq(limits.budgetOf(STOCK), 60_000 * USD);
        _assertSolvent();
    }

    function test_TwelveSymbolsWithTodaysBands() public view {
        assertEq(limits.symbolCount(), SYMBOLS);
        assertEq(uint8(limits.symbolOf(FX).config.kind), uint8(Kind.Percent));
        assertEq(uint8(limits.symbolOf(INDEX).config.kind), uint8(Kind.Percent));
        for (uint256 id = STOCK; id <= SYMBOLS; ++id) {
            assertEq(uint8(limits.symbolOf(id).config.kind), uint8(Kind.Stock));
        }

        DeskLimits.SymbolDay memory stock = _symbolDay(STOCK);
        assertEq(stock.day, 0);
        assertEq(stock.base, STOCK_BASE);
        assertEq(stock.low, STOCK_LOW);
        assertEq(stock.high, STOCK_HIGH);
        assertEq(stock.imBps, 2048);
        // Two days locked at the upper limit and one and a half limits more: 3,418 to 5,868.
        assertEq(stock.scenarioMove, 2450 * YEN);

        DeskLimits.SymbolDay memory fx = _symbolDay(FX);
        assertEq(fx.low, FX_LOW);
        assertEq(fx.high, FX_HIGH);
        assertEq(fx.imBps, 400);
        // 8% of 159.73, rounded up.
        assertEq(fx.scenarioMove, 127_784);

        DeskLimits.SymbolDay memory index = _symbolDay(INDEX);
        assertEq(index.low, 54_600 * YEN);
        assertEq(index.high, 75_400 * YEN);
        assertEq(index.imBps, 1200);
        assertEq(index.scenarioMove, 10_400 * YEN);
    }

    function test_TermsCarryWhatAFillIsJudgedBy() public view {
        Terms memory t = limits.terms(STOCK);
        assertEq(t.deskSigner, ops.deskSigner);
        assertEq(t.riskSigner, ops.riskSigner);
        assertFalse(t.paused);
        assertEq(t.today, 0);
        assertTrue(t.daySession);
        assertEq(uint8(t.kind), uint8(Kind.Stock));
        assertEq(uint8(t.state), uint8(State.Open));
        assertEq(uint8(t.lock), uint8(Lock.None));
        assertEq(t.low, STOCK_LOW);
        assertEq(t.high, STOCK_HIGH);
        assertEq(t.nextHigh, 0);
        assertFalse(t.isCurrencyPair);
        // The scenario prices of the day: the base plus and minus 2,450.
        assertEq(t.scenarioLow, 968 * YEN);
        assertEq(t.scenarioHigh, 5868 * YEN);
        assertEq(t.scenarioBps, 0);
        assertEq(t.mmBps, 0);
        assertEq(t.budget, 60_000 * USD);
        assertEq(t.accountBudget, 12_000 * USD);
        assertEq(t.fxLow, FX_LOW);
        assertEq(t.fxHigh, FX_HIGH);
        assertEq(t.fxFloor, FX_LOW);
        assertEq(t.globalNotionalCap, 8_000_000 * USD);
        assertEq(t.perSecondNotionalCap, 250_000 * USD);
        assertEq(t.liquidationFeeBps, 50);
        assertEq(t.maxInterestBps, 10);

        Terms memory index = limits.terms(INDEX);
        assertFalse(index.isCurrencyPair);
        assertEq(index.scenarioBps, 1600);
        assertEq(index.mmBps, 600);
        Terms memory pair = limits.terms(FX);
        assertTrue(pair.isCurrencyPair);
        assertEq(pair.scenarioBps, 800);
        assertEq(pair.mmBps, 200);
    }

    function test_PositionsCanBeOpenedOnTheDayOfDeployment() public view {
        assertTrue(recon.upToDate());
        assertEq(recon.openThrough(), 0);
        assertTrue(recon.alive());
    }

    function test_TheWithdrawalDelayOutlastsAnOrderAndItsSettlement() public view {
        assertEq(vault.WITHDRAW_DELAY(), 60);
        assertEq(settlement.MAX_SETTLE_DELAY(), 30);
        assertEq(settlement.ORDER_VALIDITY(), 7);
        assertGt(vault.WITHDRAW_DELAY(), settlement.MAX_SETTLE_DELAY() + settlement.ORDER_VALIDITY());
    }

    function test_RevertWhen_SettlementIsDeployedForOtherContracts() public {
        MarginVault otherVault =
            new MarginVault("Desk", token, address(1), address(recon), address(limits), address(timelock), 60, 0, 0);
        vm.expectRevert(IDeskBook.BadWiring.selector);
        new DeskSettlement(
            "Desk",
            IMarginVault(address(otherVault)),
            IReconAttestor(address(recon)),
            IDeskLimits(address(limits)),
            30,
            5
        );
    }

    function test_RevertWhen_TheWithdrawalDelayIsTooShort() public {
        // A vault whose delay only equals the settle delay plus the order validity.
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 3);
        address reconPredicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 2);
        DeskLimits.Listing[] memory listings = new DeskLimits.Listing[](1);
        listings[0] = DeskLimits.Listing(limits.symbolOf(FX).config, FX_BASE);
        DeskLimits.Settings memory settings;
        settings.epoch = START;
        settings.daySeconds = DAY;
        DeskLimits otherLimits = new DeskLimits(
            address(timelock),
            reconPredicted,
            DeskLimits.Roles(ops.riskSigner, ops.deskSigner, ops.attestor, ops.guardian),
            settings,
            listings
        );
        MarginVault shortDelay = new MarginVault(
            "Desk", token, predicted, reconPredicted, address(otherLimits), address(timelock), 35, 0, 0
        );
        IReconAttestor otherRecon = IReconAttestor(address(new ReconAttestorForWiring(predicted, address(otherLimits))));
        assertEq(address(otherRecon), reconPredicted);
        vm.expectRevert(IDeskBook.WithdrawDelayTooShort.selector);
        new DeskSettlement(
            "Desk", IMarginVault(address(shortDelay)), otherRecon, IDeskLimits(address(otherLimits)), 30, 5
        );
    }
}

/// @dev Only what the settlement contract's constructor reads from an attestor.
contract ReconAttestorForWiring {
    address public immutable SETTLEMENT;
    address public immutable LIMITS;

    constructor(address settlement, address limits) {
        SETTLEMENT = settlement;
        LIMITS = limits;
    }
}
