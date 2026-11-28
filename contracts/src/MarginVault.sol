// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Withdraw} from "./DeskTypes.sol";
import {Meter} from "./Meter.sol";
import {Signers} from "./Signers.sol";
import {IDeskLimits} from "./interfaces/IDeskLimits.sol";
import {IMarginVault} from "./interfaces/IMarginVault.sol";
import {IReconAttestor} from "./interfaces/IReconAttestor.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title MarginVault
/// @notice Holds all collateral: each client's free collateral and margin, the desk's capital and the
/// insurance fund.
/// @dev The vault is bookkeeping between those accounts. The settlement contract decides what moves; the
/// vault makes sure that nothing moves that is not there. Its one invariant: the tokens it holds are at
/// least the sum of all accounts.
///
/// A client's loss is paid from the margin of the position that lost, and never more. What margin does not
/// cover is bad debt: the insurance fund pays first, the desk bears the rest, and no other client pays.
///
/// In this version nobody can withdraw desk capital or the insurance fund.
///
/// What an account put in is its own and leaves when the account asks: no allowance, no pause and no hold
/// refuses it. Everything beyond that is profit, and profit is bounded twice. A ceiling bounds how fast
/// desk capital can become clients' profit at all, so that the two keys that sign fills cannot credit
/// themselves everything in a minute. An allowance bounds how fast profit leaves the vault. One key can
/// hold profit that a withdrawal was refused for two simulated days after that refusal and no longer:
/// after that the account takes it out itself, inside the allowance that only the timelock sets.
contract MarginVault is IMarginVault, EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;
    using SafeCast for int256;
    using Meter for Meter.Sum;

    bytes32 public constant WITHDRAW_TYPEHASH =
        keccak256("Withdraw(address trader,uint256 amount,uint256 nonce,uint256 deadline)");
    /// @notice How long the timelock can hold the payment of profit, and how long after the end of a hold
    /// no new one can begin. A hold cannot be renewed.
    uint256 public constant PROFIT_HOLD = 24 hours;
    uint256 public constant PROFIT_HOLD_GAP = 7 days;

    /// @notice The collateral token.
    IERC20 public immutable TOKEN;
    /// @notice The only contract that may move collateral between accounts.
    address public immutable SETTLEMENT;
    /// @notice Its attestations are the heartbeat that keeps the escape hatch shut.
    address public immutable RECON;
    /// @notice Holds the pause switch and names the risk signer.
    address public immutable LIMITS;
    /// @notice May raise the hourly outflow cap. A timelock.
    address public immutable ADMIN;
    /// @notice Seconds between a withdrawal request and its payment.
    uint256 public immutable WITHDRAW_DELAY;
    /// @notice How long profit that a withdrawal was refused can be held: two simulated days. After that
    /// the account takes it out through `escapeWithdraw`.
    uint256 public immutable HOLD_LIMIT;

    /// @notice A client's collateral that backs no position.
    mapping(address trader => uint256) public free;
    /// @notice A client's collateral locked as margin, over all positions.
    mapping(address trader => uint256) public locked;
    uint256 public totalFree;
    uint256 public totalLocked;
    /// @notice What the desk holds here to pay winning clients.
    uint256 public deskCapital;
    /// @notice Pays bad debt before the desk does.
    uint256 public insuranceFund;

    struct Withdrawal {
        uint128 amount;
        uint64 readyAt;
    }

    /// @dev A part of an account's refused profit, and when it was refused.
    struct Held {
        uint128 amount;
        uint64 since;
    }

    /// @notice A client's pending withdrawal. One at a time: a new request replaces the old one.
    mapping(address trader => Withdrawal) public withdrawals;
    /// @notice Signed withdrawal requests that were already used.
    mapping(bytes32 digest => bool) public usedRequest;
    /// @notice What an account deposited and has not taken out again: its own money. Nothing but a
    /// deposit raises it, and no signature of the desk writes it.
    mapping(address trader => uint256) public netDeposits;
    /// @notice How many parts, each refused at a moment of its own, an account's held profit is kept in.
    uint256 public constant HOLD_PLACES = 4;
    /// @dev An account's refused profit, by the moment each part was refused, oldest first. Every part waits
    /// two simulated days from its own refusal, and no longer. The parts together are what is still asked.
    mapping(address trader => Held[HOLD_PLACES]) internal _held;

    /// @notice The most desk capital that may become clients' profit in an hour: the profit of reductions
    /// and interest paid to clients, gross. Only the admin sets it.
    uint256 public creditCeiling;
    /// @notice The most profit that may leave the vault in an hour. The risk signer may lower it at once.
    uint256 public hourlyOutflowCap;
    /// @notice The same figure as only the admin sets it. The escape hatch counts against this one, so a
    /// figure that one key lowered holds no profit for longer than `HOLD_LIMIT`.
    uint256 public adminOutflowCap;
    /// @notice Until when the admin holds the payment of all profit.
    uint256 public profitHeldUntil;

    Meter.Sum internal _credited;
    Meter.Sum internal _outflow;

    event Deposited(address indexed trader, uint256 amount);
    event DeskFunded(address indexed from, uint256 amount);
    event InsuranceFunded(address indexed from, uint256 amount);
    event WithdrawRequested(address indexed trader, uint256 amount, uint256 readyAt);
    event WithdrawCancelled(address indexed trader);
    event Withdrawn(address indexed trader, uint256 amount);
    event EscapeWithdrawn(address indexed trader, uint256 amount);
    /// @notice A withdrawal was refused this much profit. Two simulated days after `since` the account
    /// can take it out through the escape hatch.
    event ProfitHeld(address indexed trader, uint256 amount, uint256 since);
    event OutflowCapSet(uint256 oldCap, uint256 newCap);
    event CreditCeilingSet(uint256 oldCeiling, uint256 newCeiling);
    event ProfitHoldSet(uint256 until);
    /// @notice Free collateral became margin.
    event Locked(address indexed trader, uint256 amount);
    /// @dev Locked collateral that went back to free collateral as it was: what a lock held and its fill
    /// did not need.
    event Unlocked(address indexed trader, uint256 amount);
    /// @notice Margin was released and a profit or a loss settled against it.
    event Released(
        address indexed trader, uint256 margin, int256 pnl, uint256 feePaid, uint256 badDebt, uint256 fromInsurance
    );
    /// @notice The insurance fund paid part of a desk loss. The desk bears `amount - fromInsurance`.
    event BadDebtCovered(uint256 amount, uint256 fromInsurance);
    /// @notice Interest moved between a client and the desk. Positive: the client paid.
    event InterestSettled(address indexed trader, int256 amount, uint256 fromMargin);

    error OnlySettlement();
    error NotAllowed();
    error ZeroAddress();
    error ZeroAmount();
    error InsufficientFree(uint256 wanted, uint256 available);
    error DeskCannotPay(uint256 wanted, uint256 available);
    error BadSignature();
    error RequestExpired();
    error RequestAlreadyUsed();
    error NothingPending();
    error NotReadyYet(uint256 readyAt);
    error Paused();
    error HatchShut();
    error NothingPayable();
    error CreditCeilingReached(uint256 ceiling, uint256 wouldBe);
    error HoldTooSoon(uint256 notBefore);

    modifier onlySettlement() {
        if (msg.sender != SETTLEMENT) revert OnlySettlement();
        _;
    }

    /// @param name The EIP-712 domain name clients see when they sign a withdrawal request.
    constructor(
        string memory name,
        IERC20 token,
        address settlement,
        address recon,
        address limits,
        address admin,
        uint256 withdrawDelay,
        uint256 hourlyOutflowCap_,
        uint256 creditCeiling_
    ) EIP712(name, "1") {
        if (address(token) == address(0) || settlement == address(0)) revert ZeroAddress();
        if (recon == address(0) || limits == address(0) || admin == address(0)) revert ZeroAddress();
        TOKEN = token;
        SETTLEMENT = settlement;
        RECON = recon;
        LIMITS = limits;
        ADMIN = admin;
        WITHDRAW_DELAY = withdrawDelay;
        HOLD_LIMIT = 2 * IDeskLimits(limits).DAY_SECONDS();
        hourlyOutflowCap = hourlyOutflowCap_;
        adminOutflowCap = hourlyOutflowCap_;
        creditCeiling = creditCeiling_;
    }

    // ------------------------------------------------------------------ deposits

    /// @notice Deposits the caller's tokens as the caller's free collateral. Needs an allowance.
    function deposit(uint256 amount) external nonReentrant {
        _deposit(msg.sender, amount);
    }

    /// @notice Deposits `owner`'s tokens as `owner`'s free collateral, with a permit that `owner` signed.
    /// Anyone may submit it, so the owner needs no gas.
    function depositWithPermit(address owner, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
        nonReentrant
    {
        // Someone may have used the permit already. The deposit goes ahead if the allowance is there.
        try IERC20Permit(address(TOKEN)).permit(owner, address(this), amount, deadline, v, r, s) {} catch {}
        _deposit(owner, amount);
    }

    /// @notice Adds the caller's tokens to desk capital.
    function fundDesk(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        deskCapital += amount;
        emit DeskFunded(msg.sender, amount);
        TOKEN.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice Adds the caller's tokens to the insurance fund.
    function fundInsurance(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        insuranceFund += amount;
        emit InsuranceFunded(msg.sender, amount);
        TOKEN.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @dev The tokens always come from the account that is credited: the caller, or an owner whose
    /// permit gave this vault the allowance.
    function _deposit(address trader, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        // A pause holds profit. A deposit made in one would sit among what is held.
        if (IDeskLimits(LIMITS).paused()) revert Paused();
        free[trader] += amount;
        totalFree += amount;
        netDeposits[trader] += amount;
        emit Deposited(trader, amount);
        // forge-lint: disable-next-line(arbitrary-send-erc20)
        TOKEN.safeTransferFrom(trader, address(this), amount);
    }

    // ------------------------------------------------------------------ withdrawals

    /// @notice Asks to withdraw up to `amount` of the caller's free collateral after the delay.
    /// @dev The request reserves nothing. Fills of orders the client already signed still settle, and the
    /// withdrawal pays what is free when it runs.
    function requestWithdraw(uint256 amount) external {
        _request(msg.sender, amount);
    }

    /// @notice The same, from a request the client signed. Anyone may submit it.
    function requestWithdrawFor(Withdraw calldata request, bytes calldata signature) external {
        if (block.timestamp > request.deadline) revert RequestExpired();
        bytes32 digest = hashWithdraw(request);
        if (usedRequest[digest]) revert RequestAlreadyUsed();
        usedRequest[digest] = true;
        if (!Signers.signedBy(request.trader, digest, signature)) revert BadSignature();
        _request(request.trader, request.amount);
    }

    /// @notice Drops the caller's pending withdrawal, and with it what was held of it.
    function cancelWithdraw() external {
        if (withdrawals[msg.sender].amount == 0) revert NothingPending();
        delete withdrawals[msg.sender];
        delete _held[msg.sender];
        emit WithdrawCancelled(msg.sender);
    }

    /// @notice Pays a client's pending withdrawal once the delay has passed. Anyone may call it.
    /// @dev It pays what may be paid now, of the requested amount or of what is free if that is less. The
    /// account's own net deposits are always paid. Profit is paid unless the desk is paused or the admin
    /// holds profit, and as far as the hourly allowance has room. What is refused stays requested and is
    /// held, each part from the moment it was refused (`_hold`): what was refused in a pause, or by an
    /// allowance that a key lowered, waits two simulated days from its own refusal, and no longer.
    function executeWithdraw(address trader) external nonReentrant {
        Withdrawal memory pending = withdrawals[trader];
        if (pending.amount == 0) revert NothingPending();
        if (block.timestamp < pending.readyAt) revert NotReadyYet(pending.readyAt);

        uint256 available = free[trader];
        uint256 amount = pending.amount < available ? pending.amount : available;
        if (amount == 0) revert InsufficientFree(pending.amount, 0);
        (uint256 paid, uint256 refused) = _payOut(trader, amount, false);
        if (refused == 0) {
            delete withdrawals[trader];
            delete _held[trader];
        } else {
            withdrawals[trader].amount = refused.toUint128();
            _hold(trader, refused);
        }
        if (paid != 0) emit Withdrawn(trader, paid);
    }

    /// @dev Holds what an execution refused. A request that is executed again is refused as much or less,
    /// since what stays requested is what was refused: then every clock stays, and what was paid comes off
    /// the oldest part. More is refused only after a new request of the account's own, and what is more gets
    /// a part of its own, refused at this moment. Where every place is taken, the two oldest parts become one
    /// if both are due, which moves no clock that runs; if they are not, what is more waits, asked and not
    /// held, until a place is free. Nothing refused now goes on an older clock.
    function _hold(address trader, uint256 refused) private {
        Held[HOLD_PLACES] storage places = _held[trader];
        uint256 total = 0;
        uint256 taken = 0;
        while (taken < HOLD_PLACES && places[taken].amount != 0) {
            total += places[taken].amount;
            ++taken;
        }
        if (refused < total) {
            _takeOff(places, total - refused);
            return;
        }
        if (refused == total) return;
        if (taken == HOLD_PLACES) taken = _mergeDue(places);
        if (taken == HOLD_PLACES) return;
        places[taken] = Held((refused - total).toUint128(), block.timestamp.toUint64());
        emit ProfitHeld(trader, refused - total, block.timestamp);
    }

    /// @dev Takes an amount off the oldest parts first, and moves the parts that are left up.
    function _takeOff(Held[HOLD_PLACES] storage places, uint256 amount) private {
        uint256 gone = 0;
        while (gone < HOLD_PLACES && amount != 0 && places[gone].amount != 0) {
            uint256 part = places[gone].amount;
            if (part > amount) {
                places[gone].amount = (part - amount).toUint128();
                break;
            }
            amount -= part;
            ++gone;
        }
        if (gone == 0) return;
        for (uint256 i = 0; i < HOLD_PLACES; ++i) {
            places[i] = i + gone < HOLD_PLACES ? places[i + gone] : Held(0, 0);
        }
    }

    /// @dev Where the two oldest parts are both due, makes them one, on the later of their clocks, which is
    /// due as well. Returns how many places are taken then.
    function _mergeDue(Held[HOLD_PLACES] storage places) private returns (uint256) {
        if (block.timestamp < uint256(places[1].since) + HOLD_LIMIT) return HOLD_PLACES;
        places[0] = Held(places[0].amount + places[1].amount, places[1].since);
        for (uint256 i = 1; i + 1 < HOLD_PLACES; ++i) {
            places[i] = places[i + 1];
        }
        places[HOLD_PLACES - 1] = Held(0, 0);
        return HOLD_PLACES - 1;
    }

    /// @notice The escape hatch for collateral. No delay, and a pause does not stop it.
    /// @dev Open in two cases. While the attestor's heartbeat is lost, for all of the caller's free
    /// collateral. And for every part of the caller's held profit that a withdrawal was refused `HOLD_LIMIT`
    /// ago or longer, whatever refused it: a pause, or an allowance that a key lowered.
    ///
    /// In both, the account's own net deposits are paid at once, and profit inside the allowance that only
    /// the admin sets: the hatch frees what a single key holds, and it does not lift the rate. Only the
    /// admin's hold, which has a fixed length and cannot be renewed, stops profit here.
    function escapeWithdraw() external nonReentrant {
        bool silent = !IReconAttestor(RECON).alive();
        uint256 due = _due(_held[msg.sender]);
        if (!silent && due == 0) revert HatchShut();

        uint256 amount = free[msg.sender];
        if (!silent && due < amount) amount = due;
        if (amount == 0) revert ZeroAmount();
        // The hatch only pays what the ordinary way would not have: it is refused nothing but profit.
        (uint256 paid,) = _payOut(msg.sender, amount, true);
        if (paid == 0) revert NothingPayable();
        _noLongerAsked(msg.sender, paid);
        emit EscapeWithdrawn(msg.sender, paid);
    }

    /// @dev What of an account's held profit is due: the parts refused two simulated days ago or longer.
    function _due(Held[HOLD_PLACES] storage places) private view returns (uint256 due) {
        for (uint256 i = 0; i < HOLD_PLACES && places[i].amount != 0; ++i) {
            if (block.timestamp < uint256(places[i].since) + HOLD_LIMIT) break;
            due += places[i].amount;
        }
    }

    /// @notice The profit an account was refused and that is held, all of it, and when its oldest part was.
    function held(address trader) external view returns (uint128 amount, uint64 since) {
        Held[HOLD_PLACES] storage places = _held[trader];
        since = places[0].since;
        for (uint256 i = 0; i < HOLD_PLACES; ++i) {
            amount += places[i].amount;
        }
    }

    /// @notice Each part of an account's held profit and when it was refused, oldest first. A part is paid
    /// through the hatch two simulated days after its own refusal.
    function holdsOf(address trader) external view returns (Held[HOLD_PLACES] memory) {
        return _held[trader];
    }

    /// @notice Sets the most profit that may leave in an hour. The risk signer may lower it at once. Only
    /// the admin may raise it, and the admin's figure is the one the escape hatch counts against.
    function setHourlyOutflowCap(uint256 newCap) external {
        if (msg.sender == ADMIN) adminOutflowCap = newCap;
        else if (newCap > hourlyOutflowCap || msg.sender != IDeskLimits(LIMITS).riskSigner()) revert NotAllowed();
        emit OutflowCapSet(hourlyOutflowCap, newCap);
        hourlyOutflowCap = newCap;
    }

    /// @notice Sets the most desk capital that may become clients' profit in an hour.
    function setCreditCeiling(uint256 newCeiling) external {
        if (msg.sender != ADMIN) revert NotAllowed();
        emit CreditCeilingSet(creditCeiling, newCeiling);
        creditCeiling = newCeiling;
    }

    /// @notice Holds the payment of all profit for `PROFIT_HOLD`. Net deposits are still paid.
    /// @dev One hold, of a fixed length. The next cannot begin before `PROFIT_HOLD_GAP` after its end, so
    /// the admin's key cannot hold profit for as long as it likes either.
    function holdProfit() external {
        if (msg.sender != ADMIN) revert NotAllowed();
        uint256 notBefore = profitHeldUntil == 0 ? 0 : profitHeldUntil + PROFIT_HOLD_GAP;
        if (block.timestamp < notBefore) revert HoldTooSoon(notBefore);
        profitHeldUntil = block.timestamp + PROFIT_HOLD;
        emit ProfitHoldSet(profitHeldUntil);
    }

    /// @notice Ends the admin's hold early. The time to the next hold counts from here.
    function endProfitHold() external {
        if (msg.sender != ADMIN) revert NotAllowed();
        if (block.timestamp < profitHeldUntil) profitHeldUntil = block.timestamp;
        emit ProfitHoldSet(profitHeldUntil);
    }

    function _request(address trader, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        uint256 readyAt = block.timestamp + WITHDRAW_DELAY;
        withdrawals[trader] = Withdrawal(amount.toUint128(), readyAt.toUint64());
        emit WithdrawRequested(trader, amount, readyAt);
    }

    /// @dev Pays an account `amount` of its free collateral as far as that may be paid now: its own net
    /// deposits first and in any case, then profit as far as `_profitPayable` lets it.
    function _payOut(address trader, uint256 amount, bool throughTheHatch)
        private
        returns (uint256 paid, uint256 refused)
    {
        uint256 own = netDeposits[trader];
        if (own > amount) own = amount;
        uint256 profit = _profitPayable(amount - own, throughTheHatch);
        paid = own + profit;
        refused = amount - paid;
        if (paid == 0) return (0, refused);
        netDeposits[trader] -= own;
        if (profit != 0) _outflow.add(profit);
        free[trader] -= paid;
        totalFree -= paid;
        TOKEN.safeTransfer(trader, paid);
    }

    /// @dev How much of `profit` may leave now. Nothing while the admin holds profit. On the ordinary way
    /// nothing in a pause, and otherwise what the hourly allowance in force has room for. Through the
    /// hatch a pause does not count, and the allowance is the admin's own figure.
    function _profitPayable(uint256 profit, bool throughTheHatch) private view returns (uint256) {
        if (profit == 0 || block.timestamp < profitHeldUntil) return 0;
        if (!throughTheHatch && IDeskLimits(LIMITS).paused()) return 0;
        uint256 allowance = throughTheHatch ? adminOutflowCap : hourlyOutflowCap;
        uint256 left = _outflow.spent();
        left = allowance > left ? allowance - left : 0;
        return profit < left ? profit : left;
    }

    /// @dev What was paid through the hatch is no longer requested, and no longer held: it comes off the
    /// oldest parts, which are the ones that were due.
    function _noLongerAsked(address trader, uint256 paid) private {
        uint256 asked = withdrawals[trader].amount;
        if (asked <= paid) delete withdrawals[trader];
        else withdrawals[trader].amount = (asked - paid).toUint128();
        _takeOff(_held[trader], paid);
    }

    /// @dev Counts desk capital that becomes a client's: the profit of a reduction, or interest paid to a
    /// client. Past the ceiling nothing more is credited in this hour.
    function _credit(uint256 amount) private returns (uint256 slot) {
        uint256 total;
        (slot, total) = _credited.add(amount);
        if (total > creditCeiling) revert CreditCeilingReached(creditCeiling, total);
    }

    // ------------------------------------------------------------------ settlement only

    /// @inheritdoc IMarginVault
    function lock(address trader, uint256 amount) external onlySettlement {
        uint256 available = free[trader];
        if (amount > available) revert InsufficientFree(amount, available);
        free[trader] = available - amount;
        locked[trader] += amount;
        totalFree -= amount;
        totalLocked += amount;
        emit Locked(trader, amount);
    }

    /// @inheritdoc IMarginVault
    function unlock(address trader, uint256 amount) external onlySettlement {
        locked[trader] -= amount;
        totalLocked -= amount;
        free[trader] += amount;
        totalFree += amount;
        emit Unlocked(trader, amount);
    }

    /// @inheritdoc IMarginVault
    function release(address trader, uint256 margin, int256 pnl, uint256 fee)
        external
        onlySettlement
        returns (uint256 badDebt, uint256 fromInsurance, uint256 feePaid)
    {
        locked[trader] -= margin;
        totalLocked -= margin;

        uint256 payout;
        if (pnl >= 0) {
            uint256 profit = pnl.toUint256();
            if (profit != 0) _credit(profit);
            _payFromDesk(profit);
            payout = margin + profit;
        } else {
            uint256 loss = (-pnl).toUint256();
            uint256 taken = loss < margin ? loss : margin;
            deskCapital += taken;
            payout = margin - taken;
            badDebt = loss - taken;
            if (badDebt != 0) fromInsurance = _coverBadDebt(badDebt);
        }

        feePaid = fee < payout ? fee : payout;
        insuranceFund += feePaid;
        payout -= feePaid;
        free[trader] += payout;
        totalFree += payout;
        emit Released(trader, margin, pnl, feePaid, badDebt, fromInsurance);
    }

    /// @inheritdoc IMarginVault
    function coverBadDebt(uint256 amount) external onlySettlement returns (uint256 fromInsurance) {
        fromInsurance = _coverBadDebt(amount);
        emit BadDebtCovered(amount, fromInsurance);
    }

    /// @inheritdoc IMarginVault
    function chargeInterest(address trader, uint256 amount, uint256 maxFromMargin)
        external
        onlySettlement
        returns (uint256 fromMargin)
    {
        uint256 available = free[trader];
        uint256 fromFree = amount < available ? amount : available;
        uint256 rest = amount - fromFree;
        fromMargin = rest < maxFromMargin ? rest : maxFromMargin;

        free[trader] = available - fromFree;
        totalFree -= fromFree;
        locked[trader] -= fromMargin;
        totalLocked -= fromMargin;
        deskCapital += fromFree + fromMargin;
        emit InterestSettled(trader, (fromFree + fromMargin).toInt256(), fromMargin);
    }

    /// @inheritdoc IMarginVault
    function holdCredit(uint256 amount) external onlySettlement returns (uint256 slot) {
        return _credit(amount);
    }

    /// @inheritdoc IMarginVault
    function giveBackCredit(uint256 slot, uint256 amount) external onlySettlement {
        _credited.giveBack(slot, amount);
    }

    /// @inheritdoc IMarginVault
    function payInterest(address trader, uint256 amount) external onlySettlement returns (uint256 paid) {
        paid = amount < deskCapital ? amount : deskCapital;
        // Interest paid to a client is desk capital that becomes a client's. What does not fit under the
        // ceiling now is not paid now: the settlement contract leaves it for a later batch.
        if (paid == 0 || _credited.spent() + paid > creditCeiling) return 0;
        _credited.add(paid);
        deskCapital -= paid;
        free[trader] += paid;
        totalFree += paid;
        emit InterestSettled(trader, -paid.toInt256(), 0);
    }

    /// @dev A client's profit comes out of desk capital, and out of the insurance fund if that runs dry.
    function _payFromDesk(uint256 amount) private {
        uint256 desk = deskCapital;
        if (amount <= desk) {
            deskCapital = desk - amount;
            return;
        }
        uint256 rest = amount - desk;
        if (rest > insuranceFund) revert DeskCannotPay(amount, desk + insuranceFund);
        deskCapital = 0;
        insuranceFund -= rest;
    }

    function _coverBadDebt(uint256 amount) private returns (uint256 fromInsurance) {
        fromInsurance = amount < insuranceFund ? amount : insuranceFund;
        insuranceFund -= fromInsurance;
        deskCapital += fromInsurance;
    }

    // ------------------------------------------------------------------ views

    /// @notice Desk capital that became clients' profit in the last hour, counted against `creditCeiling`.
    function creditedLastHour() external view returns (uint256) {
        return _credited.spent();
    }

    /// @notice Profit that left the vault in the last hour, counted against the hourly allowance.
    function outflowLastHour() external view returns (uint256) {
        return _outflow.spent();
    }

    /// @notice The sum of all accounts. The tokens the vault holds are never less.
    function accounted() public view returns (uint256) {
        return totalFree + totalLocked + deskCapital + insuranceFund;
    }

    /// @notice EIP-712 hash of a withdrawal request, as a client signs it.
    function hashWithdraw(Withdraw calldata request) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(WITHDRAW_TYPEHASH, request)));
    }
}
