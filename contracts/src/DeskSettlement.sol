// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Book, BookOps, IDeskBook, Wiring} from "./DeskBook.sol";
import {DeskFills} from "./DeskFills.sol";
import {DeskForced} from "./DeskForced.sol";
import {DeskMath} from "./DeskMath.sol";
import {CloseRequest, Fill, Kind, MarginAdd, Order, OrderLock, Session, SessionRevoke, Terms} from "./DeskTypes.sol";
import {Signers} from "./Signers.sol";
import {IDeskLimits} from "./interfaces/IDeskLimits.sol";
import {IDeskSettlement} from "./interfaces/IDeskSettlement.sol";
import {IMarginVault} from "./interfaces/IMarginVault.sol";
import {IReconAttestor} from "./interfaces/IReconAttestor.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title DeskSettlement
/// @notice Positions and fills.
///
/// A client trades against the desk. A fill settles only if three parties signed: the client signed the
/// order, and the desk and the risk kernel, with different keys, signed the same fill of it. Anyone may
/// submit the transaction.
///
/// Every fill is judged by the limits contract's terms. Its price must be inside the day's band. A position
/// must post enough margin that it cannot go bankrupt inside that band. Each symbol and side has a loss
/// budget that fills cannot exceed.
///
/// @dev This contract holds the state and checks who signed. What a fill or a forced action then does to
/// the state is in two libraries it is linked with, `DeskFills` and `DeskForced`: one contract alone would be
/// larger than a contract may be. The libraries are fixed when the contract is deployed, and their code
/// runs in this contract's place. `DeskBook.sol` has the state, the types, the events and the errors.
///
/// Units: prices are JPY x 1e4, sizes are whole units, collateral has six decimals. Time is
/// `block.timestamp` throughout. The chain produces several blocks per second, so nothing here counts blocks.
contract DeskSettlement is IDeskSettlement, IDeskBook, EIP712 {
    using SafeCast for uint256;

    // ------------------------------------------------------------------ constants and immutables

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(address trader,uint256 symbolId,bool isBuy,uint256 size,uint256 worstPrice,uint256 marginBps,bool reduceOnly,uint256 expiry,uint256 nonce,bytes32 originId)"
    );
    bytes32 public constant FILL_TYPEHASH = keccak256(
        "Fill(bytes32 orderHash,uint256 price,uint256 size,uint256 fxRate,uint8 path,bytes32 hedgeRef,uint256 issuedAt,uint256 deadline)"
    );
    bytes32 public constant ORDER_LOCK_TYPEHASH = keccak256(
        "OrderLock(bytes32 orderHash,uint256 size,uint256 price,uint256 fxRate,uint256 issuedAt,uint256 deadline)"
    );
    bytes32 public constant LOCK_RELEASE_TYPEHASH = keccak256("LockRelease(bytes32 lockHash)");
    bytes32 public constant SESSION_TYPEHASH =
        keccak256("Session(address trader,address key,uint256 validUntil,uint256 maxNotionalPerOrder)");
    bytes32 public constant SESSION_REVOKE_TYPEHASH = keccak256("SessionRevoke(address trader,address key)");
    bytes32 public constant MARGIN_ADD_TYPEHASH =
        keccak256("MarginAdd(address trader,uint256 symbolId,uint256 amount,uint256 nonce,uint256 deadline)");
    bytes32 public constant CLOSE_REQUEST_TYPEHASH =
        keccak256("CloseRequest(address trader,uint256 symbolId,bool close,uint256 nonce,uint256 deadline)");
    bytes32 public constant FORCED_TYPEHASH =
        keccak256("Forced(uint8 action,address account,uint256 symbolId,uint256 nonce)");
    bytes32 public constant INTEREST_TYPEHASH = keccak256("Interest(uint256 day,bytes32 itemsHash)");

    /// @notice The actions a forced instruction can name.
    uint8 public constant FORCE_REDUCE = 1;
    uint8 public constant TAKE_OVER = 2;
    uint8 public constant SETTLE_TAKEOVER_LONG = 3;
    uint8 public constant SETTLE_TAKEOVER_SHORT = 4;
    uint8 public constant CLOSE_ON_REQUEST = 5;
    uint8 public constant REDUCE_FOR_BUDGET = 6;
    uint8 public constant LOCK_REDUCTION = 7;
    uint8 public constant LOCK_BUDGET_REDUCTION = 8;
    uint8 public constant LOCK_CLOSE_ON_REQUEST = 9;

    /// @notice The symbol whose mark converts profit and loss in the escape hatch: the currency pair.
    uint256 public constant FX_SYMBOL = 1;
    uint256 internal constant LONG = 0;
    uint256 internal constant SHORT = 1;

    /// @notice Holds the collateral.
    IMarginVault public immutable VAULT;
    /// @notice The attestor contract: heartbeat and marks.
    IReconAttestor public immutable RECON;
    /// @notice The terms every fill is judged by.
    IDeskLimits public immutable LIMITS;
    /// @notice The longest a fill may take from being issued to being settled, in seconds.
    uint256 public immutable MAX_SETTLE_DELAY;
    /// @notice How long the desk keeps an order valid, in seconds. The vault's withdrawal delay is longer
    /// than this and the settle delay together, so a withdrawal cannot overtake a fill.
    uint256 public immutable ORDER_VALIDITY;
    /// @dev The simulated day, as the limits contract counts it: read once, so that a fill needs no call for it.
    uint256 internal immutable EPOCH;
    uint256 internal immutable DAY_SECONDS;

    // ------------------------------------------------------------------ storage

    /// @dev Everything this contract keeps. The libraries are handed all of it.
    Book internal _book;

    // ------------------------------------------------------------------ construction

    /// @param name The EIP-712 domain name clients see when they sign.
    constructor(
        string memory name,
        IMarginVault vault,
        IReconAttestor recon,
        IDeskLimits limits,
        uint256 maxSettleDelay,
        uint256 orderValidity
    ) EIP712(name, "1") {
        VAULT = vault;
        RECON = recon;
        LIMITS = limits;
        MAX_SETTLE_DELAY = maxSettleDelay;
        ORDER_VALIDITY = orderValidity;
        EPOCH = limits.EPOCH();
        DAY_SECONDS = limits.DAY_SECONDS();

        // The vault, the attestor and the limits were deployed for each other and for this address.
        bool wired = vault.SETTLEMENT() == address(this) && recon.SETTLEMENT() == address(this)
            && vault.LIMITS() == address(limits) && recon.LIMITS() == address(limits) && vault.RECON() == address(recon)
            && limits.RECON() == address(recon);
        if (!wired) revert BadWiring();
        if (vault.WITHDRAW_DELAY() <= maxSettleDelay + orderValidity) revert WithdrawDelayTooShort();
    }

    // ------------------------------------------------------------------ client fills

    /// @notice Settles one fill of a client's order.
    /// @dev The checks run in this order: the client's signature; the desk's and the risk kernel's
    /// signatures over the same fill; the client's worst price; the price band and the FX band; expiry;
    /// margin. The guards on state, budget and caps run with the last.
    function settle(
        Order calldata order,
        bytes calldata clientSig,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _terms(order.symbolId);

        // 1. The client signed the order, with the wallet or with a session key that outlives it.
        (bytes32 orderHash, uint256 notionalCap) = _clientSigned(order, clientSig);

        // 2. The desk and the risk kernel signed this fill of this order, and it was not used before.
        if (fill.orderHash != orderHash) revert FillOfAnotherOrder();
        _useFill(t, fill, deskSig, riskSig);

        // 3 to 6: the worst price, the bands, the time, and the margin with its guards.
        DeskFills.settle(_book, _wiring(), t, order, fill, orderHash, notionalCap);
    }

    /// @notice Locks a part of a client's order before the desk hedges it.
    /// @dev The client's authority is checked here, for the last time: the wallet's signature, a session
    /// key's, or a smart account's answer. The desk and the risk kernel sign the lock, which is used once.
    /// The margin and the budget room of every fill the lock allows are set aside. After this, nothing in
    /// the client's hands reaches the fill: not free collateral, not a session key, not the answer of a
    /// signer that is a contract, not a second sending of the order.
    ///
    /// One lock stands for an account in a symbol at a time. While it stands, the position changes through
    /// its fill only: a fill in one step and a second lock are refused, and the escape hatch waits. A
    /// forced reduction and a takeover go ahead and end the lock.
    function lock(
        Order calldata order,
        bytes calldata clientSig,
        OrderLock calldata orderLock,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _terms(order.symbolId);
        uint256 notionalCap = _lockAuthority(order, clientSig, orderLock.orderHash);
        bytes32 lockHash = hashOrderLock(orderLock);
        _useSigned(t, lockHash, deskSig, riskSig);
        _lock(t, order, orderLock, lockHash, notionalCap);
    }

    /// @dev The client's authority over the order that a lock names.
    function _lockAuthority(Order calldata order, bytes calldata clientSig, bytes32 lockedOrder)
        private
        view
        returns (uint256 notionalCap)
    {
        bytes32 orderHash;
        (orderHash, notionalCap) = _clientSigned(order, clientSig);
        if (lockedOrder != orderHash) revert FillOfAnotherOrder();
    }

    /// @dev A function of its own, to spare the stack.
    function _lock(
        Terms memory t,
        Order calldata order,
        OrderLock calldata orderLock,
        bytes32 lockHash,
        uint256 notionalCap
    ) private {
        DeskFills.lock(_book, _wiring(), t, order, orderLock, lockHash, notionalCap);
    }

    /// @notice Settles the fill of a locked order, after the hedge.
    /// @dev Needs the desk's and the risk kernel's signatures over the fill, and nothing of the client. The
    /// fill must be inside the lock: no larger than it, between the order's worst price and the lock's
    /// price, at the lock's FX rate, before the lock's deadline. It must be inside the bands of the moment.
    /// A symbol that was closed or frozen after the lock does not stop it, and neither does a budget that
    /// is full: the desk has hedged. Only a pause stops it. One fill ends the lock, and what it did not need
    /// of the margin goes back to free collateral.
    function settleLocked(
        Order calldata order,
        OrderLock calldata orderLock,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _terms(order.symbolId);
        if (orderLock.orderHash != hashOrder(order) || fill.orderHash != orderLock.orderHash) {
            revert FillOfAnotherOrder();
        }
        _useFill(t, fill, deskSig, riskSig);
        DeskFills.settleLocked(_book, _wiring(), t, order, orderLock, hashOrderLock(orderLock), fill);
    }

    /// @notice Ends a lock whose time is over, without a fill. Anyone may call it, and a pause does not
    /// stop it: the margin goes back to the account's free collateral.
    function releaseLock(address account, uint256 symbolId) external {
        DeskFills.release(_book, _wiring(), account, symbolId, false);
    }

    /// @notice Ends a lock before its time is over, with the desk signer's signature over that lock. The
    /// desk does this at once when its hedge did not trade. Anyone may submit it.
    function releaseLockEarly(address account, uint256 symbolId, bytes calldata deskSig) external {
        bytes32 digest = hashLockRelease(_book.locks[account][symbolId].lockHash);
        if (!SignatureChecker.isValidSignatureNowCalldata(LIMITS.deskSigner(), digest, deskSig)) {
            revert BadDeskSignature();
        }
        DeskFills.release(_book, _wiring(), account, symbolId, true);
    }

    function _clientSigned(Order calldata order, bytes calldata clientSig)
        private
        view
        returns (bytes32 orderHash, uint256 notionalCap)
    {
        orderHash = hashOrder(order);
        uint256 keyValidUntil;
        (keyValidUntil, notionalCap) = _clientAuthority(order.trader, orderHash, clientSig);
        if (order.expiry > keyValidUntil) revert BadClientSignature();
    }

    // ------------------------------------------------------------------ forced actions

    /// @notice Reduces a client's position without the client's order.
    /// @dev Allowed only if the position is under-margined: a stock position whose bankruptcy price is
    /// inside today's band or the band announced for tomorrow, or any position whose equity at the fill
    /// price is below maintenance. The fill must carry a real hedge close. The margin stays with what is
    /// left of the position, so a reduction makes the rest safer.
    function forceReduce(
        address account,
        uint256 symbolId,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _useForcedFill(FORCE_REDUCE, account, symbolId, nonce, fill, deskSig, riskSig);
        DeskForced.forceReduce(_book, _wiring(), t, account, symbolId, fill);
    }

    /// @notice Locks a reduction by force before the desk closes its hedge for it.
    /// @dev The desk's and the risk kernel's signatures over a fill that names this action, the account and
    /// the symbol. The fill carries no hedge: its size is the most the reduction may take, and its price
    /// and rate are those at which the position is under-margined now. Until its deadline `forceReduce`
    /// takes up to that size, whatever margin is added meanwhile. The lock stands no longer than a fill
    /// may take to settle, counted from this block.
    function lockReduction(
        address account,
        uint256 symbolId,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _useForcedFill(LOCK_REDUCTION, account, symbolId, nonce, fill, deskSig, riskSig);
        DeskForced.lockReduction(_book, _wiring(), t, account, symbolId, fill);
    }

    /// @notice Moves a client's whole position to the desk's takeover book.
    /// @dev Allowed only while the stock is frozen at a limit, for a position on the losing side whose
    /// equity at the limit price is zero or less. The client loses the margin and no more. What the margin
    /// does not cover at the limit price is bad debt at once.
    /// @param fill Carries the limit price, the whole size and the FX rate. It has no hedge.
    function takeOver(
        address account,
        uint256 symbolId,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _useForcedFill(TAKE_OVER, account, symbolId, nonce, fill, deskSig, riskSig);
        DeskForced.takeOver(_book, _wiring(), t, account, symbolId, fill);
    }

    /// @notice Closes part of a takeover book at a real price.
    /// @dev A loss against the takeover mark is bad debt: the insurance fund pays first, the desk bears the
    /// rest. No client pays. A gain stays with the desk.
    function settleTakeover(
        uint256 symbolId,
        bool isLong,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _useForcedFill(
            isLong ? SETTLE_TAKEOVER_LONG : SETTLE_TAKEOVER_SHORT, address(0), symbolId, nonce, fill, deskSig, riskSig
        );
        DeskForced.settleTakeover(_book, _wiring(), t, symbolId, isLong, fill);
    }

    /// @notice Holds one side of a symbol against its caps, and for a stock counts positions of that side
    /// against the count of the moment first. Anyone may call it, and a pause does not stop it: a count
    /// moves nothing.
    /// @dev A stock side's use of its budget is counted position by position. When the scenario prices of a
    /// side have become worse, the limits contract starts a new count of it, and until every position of
    /// that side is counted here, nothing opens on it. The risk kernel sends the count right after the
    /// announcement, the roll or the step that started it. A side holds no more positions than one call
    /// can count.
    function recount(uint256 symbolId, bool isLong, address[] calldata accounts) external {
        DeskForced.recount(_book, LIMITS.terms(symbolId), symbolId, isLong, accounts);
    }

    /// @notice Reduces a position on a side that stands over its budget, by no more than the share by which
    /// the side stood over when it was held against its caps.
    /// @dev The desk's and the risk kernel's signatures over a fill that names this action, the account and
    /// the symbol. A real hedge close, no fee, a price near the one the risk signer last named. Not while
    /// the desk's own takeover book on that side holds anything, not twice in one count, and not once the
    /// side stands inside its caps again: a stock position that added margin in time is not reduced. In
    /// time is before the desk locks the reduction with `lockBudgetReduction`: under a lock it goes ahead.
    function reduceForBudget(
        address account,
        uint256 symbolId,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _useForcedFill(REDUCE_FOR_BUDGET, account, symbolId, nonce, fill, deskSig, riskSig);
        DeskForced.reduceForBudget(_book, _wiring(), t, account, symbolId, fill);
    }

    /// @notice Locks a reduction for the budget before the desk closes its hedge for it.
    /// @dev The desk's and the risk kernel's signatures over a fill that names this action, the account and
    /// the symbol. The fill carries no hedge, and its size is the most the reduction may take. Everything
    /// `reduceForBudget` asks of the side and of the position is asked now. Until the lock ends,
    /// `reduceForBudget` takes up to that size whatever margin is added on the side meanwhile. The lock
    /// stands no longer than a fill may take to settle, counted from this block.
    function lockBudgetReduction(
        address account,
        uint256 symbolId,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _useForcedFill(LOCK_BUDGET_REDUCTION, account, symbolId, nonce, fill, deskSig, riskSig);
        DeskForced.lockBudgetReduction(_book, _wiring(), t, account, symbolId, fill);
    }

    /// @notice Closes a position, or part of it, whose owner asked the desk to close it.
    /// @dev The desk's and the risk kernel's signatures over a fill that names this action, the account and
    /// the symbol. A real hedge close, a price inside the band, no fee. It works in every state of the
    /// symbol but a pause, a freeze included.
    function closeOnRequest(
        address account,
        uint256 symbolId,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        Terms memory t = _useForcedFill(CLOSE_ON_REQUEST, account, symbolId, nonce, fill, deskSig, riskSig);
        DeskForced.closeOnRequest(_book, _wiring(), t, account, symbolId, fill);
    }

    /// @notice Locks a close on the owner's request before the desk closes its hedge for it.
    /// @dev The desk's and the risk kernel's signatures over a fill that names this action, the account and
    /// the symbol, while a request stands. The fill carries no hedge: its size is the most the close may
    /// take, and its price and rate are those the close is locked at. The lock holds what the close can pay
    /// of the hour's ceiling on credit. Until it ends `closeOnRequest` takes up to that size, at that price
    /// or worse for the client, whether the request was taken back meanwhile or not.
    function lockCloseOnRequest(
        address account,
        uint256 symbolId,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) external {
        _useForcedFill(LOCK_CLOSE_ON_REQUEST, account, symbolId, nonce, fill, deskSig, riskSig);
        DeskForced.lockCloseOnRequest(_book, _wiring(), account, symbolId, fill);
    }

    /// @notice Whether a position may be force-reduced at this price and FX rate.
    function isReducible(address account, uint256 symbolId, uint256 price, uint256 fxRate)
        external
        view
        returns (bool)
    {
        return BookOps.isReducible(LIMITS.terms(symbolId), _book.positions[account][symbolId], price, fxRate);
    }

    // ------------------------------------------------------------------ the escape hatch

    /// @notice Asks the desk to close the caller's position in a symbol.
    /// @dev The desk answers with `closeOnRequest`. If the position still stands two simulated days after
    /// the request, `escapeClose` is open for it: no state the desk is in, a pause and a freeze included,
    /// and no service that is away holds a position for longer. A request exists only for a position that
    /// exists and ends with it. One that stands keeps its clock.
    function requestClose(uint256 symbolId) external {
        _setCloseRequest(msg.sender, symbolId, true);
    }

    /// @notice Takes the caller's request back.
    function cancelCloseRequest(uint256 symbolId) external {
        _setCloseRequest(msg.sender, symbolId, false);
    }

    /// @notice The same two, from a request signed by the client's wallet or session key. Anyone may
    /// submit it, so a client needs no gas to ask.
    function requestCloseFor(CloseRequest calldata request, bytes calldata signature) external {
        if (block.timestamp > request.deadline) revert RequestExpired();
        bytes32 digest = hashCloseRequest(request);
        if (_book.used[digest]) revert AlreadyUsed();
        _book.used[digest] = true;
        (uint256 keyValidUntil,) = _clientAuthority(request.trader, digest, signature);
        if (block.timestamp > keyValidUntil) revert BadClientSignature();
        _setCloseRequest(request.trader, request.symbolId, request.close);
    }

    function _setCloseRequest(address account, uint256 symbolId, bool close) private {
        Position storage position = _book.positions[account][symbolId];
        if (position.size == 0) revert NoPosition();
        if (!close) {
            if (position.closeRequestedAt == 0) revert NoCloseRequest();
            position.closeRequestedAt = 0;
            // The desk may have closed its hedge for the request already: its fill still settles.
            position.closeTakenBackAt = block.timestamp.toUint32();
            emit CloseRequestTakenBack(account, symbolId);
        } else if (position.closeRequestedAt == 0) {
            position.closeRequestedAt = block.timestamp.toUint32();
            emit CloseRequested(account, symbolId);
        }
    }

    /// @notice Closes the caller's position and gives the margin back, less any loss. Needs no signature
    /// from anyone, and a pause does not stop it.
    /// @dev Open for everybody while the attestor's heartbeat is lost, and for a position whose owner asked
    /// the desk to close it two simulated days ago or longer.
    ///
    /// The position leaves at the last attested mark, and a requested exit only once a statement has been
    /// posted after its two days, so that nobody picks the moment of a mark that is already known. A pause
    /// changes nothing about the price. In a stock locked against the position, which has not traded at its
    /// mark, it leaves at the far end of the band the stock can have today if that is worse. The hatch pays
    /// no profit and books no bad debt: nothing leaves desk capital or the insurance fund at a price that
    /// the desk signer and the risk signer did not both sign.
    function escapeClose(uint256 symbolId) external {
        DeskForced.escapeClose(_book, _wiring(), msg.sender, symbolId);
    }

    // ------------------------------------------------------------------ margin and sessions

    /// @notice Moves free collateral of the caller into the margin of the caller's position.
    function addMargin(uint256 symbolId, uint256 amount) external {
        // A pause does not stop it: margin that could not be added in a pause would be a reduction after it.
        DeskFills.addMargin(_book, _wiring(), LIMITS.terms(symbolId), msg.sender, symbolId, amount);
    }

    /// @notice The same, from a request signed by the client's wallet or session key. Anyone may submit it.
    function addMarginFor(MarginAdd calldata request, bytes calldata signature) external {
        if (block.timestamp > request.deadline) revert RequestExpired();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(MARGIN_ADD_TYPEHASH, request)));
        if (_book.used[digest]) revert AlreadyUsed();
        _book.used[digest] = true;
        (uint256 keyValidUntil,) = _clientAuthority(request.trader, digest, signature);
        if (block.timestamp > keyValidUntil) revert BadClientSignature();
        DeskFills.addMargin(
            _book, _wiring(), LIMITS.terms(request.symbolId), request.trader, request.symbolId, request.amount
        );
    }

    /// @notice Registers a session key that may sign orders for a client, with the client's signature.
    /// @dev A key can be registered once. After it is retired it cannot come back, so a registration that
    /// was signed once cannot be used again.
    function registerSession(Session calldata session, bytes calldata traderSig) external {
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(SESSION_TYPEHASH, session)));
        if (!Signers.signedBy(session.trader, digest, traderSig)) {
            revert BadClientSignature();
        }
        if (session.key == address(0) || _book.sessionKeyUsed[session.trader][session.key]) revert SessionKeyUsed();
        if (session.validUntil <= block.timestamp) revert SessionExpired();
        _book.sessionKeyUsed[session.trader][session.key] = true;
        _book.sessions[session.trader][session.key] =
            SessionInfo(session.validUntil.toUint64(), session.maxNotionalPerOrder.toUint192());
        emit SessionRegistered(session.trader, session.key, session.validUntil, session.maxNotionalPerOrder);
    }

    /// @notice Retires one of the caller's session keys for good.
    function revokeSession(address key) external {
        _revokeSession(msg.sender, key);
    }

    /// @notice The same, from a revocation signed by the client's wallet or by the key itself. Anyone may
    /// submit it, so a client needs no gas to retire a key.
    function revokeSessionFor(SessionRevoke calldata revocation, bytes calldata signature) external {
        bytes32 digest = hashSessionRevoke(revocation);
        bool signed = Signers.signedBy(revocation.trader, digest, signature)
            || Signers.signedBy(revocation.key, digest, signature);
        if (!signed) revert BadClientSignature();
        _revokeSession(revocation.trader, revocation.key);
    }

    function _revokeSession(address trader, address key) private {
        _book.sessionKeyUsed[trader][key] = true;
        delete _book.sessions[trader][key];
        emit SessionRevoked(trader, key);
    }

    /// @dev Who signed for the client. The wallet's own signature has no end and no cap. A session key's
    /// signature carries the key's end and cap. A wallet that is a contract is asked with a fixed amount of
    /// gas: see `Signers`.
    function _clientAuthority(address trader, bytes32 digest, bytes calldata signature)
        private
        view
        returns (uint256 validUntil, uint256 notionalCap)
    {
        if (Signers.signedBy(trader, digest, signature)) {
            return (type(uint256).max, type(uint256).max);
        }
        (address key, ECDSA.RecoverError problem,) = ECDSA.tryRecoverCalldata(digest, signature);
        SessionInfo memory session = _book.sessions[trader][key];
        if (problem != ECDSA.RecoverError.NoError || session.validUntil == 0) revert BadClientSignature();
        return (session.validUntil, session.maxNotionalPerOrder);
    }

    // ------------------------------------------------------------------ interest

    /// @notice Charges or pays overnight interest on positions, once per position and day.
    /// @dev The desk and the risk kernel sign the day and the hash of the items. A charge comes from free
    /// collateral first and from the position's margin only if that runs out. Each item is bounded by the
    /// interest limit on the position's notional. An item for a position that is gone, or that was already
    /// charged for the day, is skipped, so a batch can be sent again.
    function chargeInterest(uint256 day, InterestItem[] calldata items, bytes calldata deskSig, bytes calldata riskSig)
        external
    {
        if (LIMITS.paused()) revert IsPaused();
        if (day > LIMITS.currentDay()) revert DayNotStarted();
        _requireBothSigned(LIMITS.deskSigner(), LIMITS.riskSigner(), hashInterest(day, items), deskSig, riskSig);
        DeskForced.chargeInterest(_book, _wiring(), day, LIMITS.maxInterestBps(), items);
    }

    // ------------------------------------------------------------------ signatures and shared checks

    function _terms(uint256 symbolId) private view returns (Terms memory t) {
        t = LIMITS.terms(symbolId);
        if (t.paused) revert IsPaused();
    }

    /// @dev What the libraries need of this contract's own constants.
    function _wiring() private view returns (Wiring memory) {
        return Wiring(VAULT, RECON, LIMITS, MAX_SETTLE_DELAY, ORDER_VALIDITY, EPOCH, DAY_SECONDS);
    }

    function _useFill(Terms memory t, Fill calldata fill, bytes calldata deskSig, bytes calldata riskSig) private {
        _useSigned(t, hashFill(fill), deskSig, riskSig);
    }

    /// @dev What the desk signer and the risk signer both signed is used once: a fill, and a lock.
    function _useSigned(Terms memory t, bytes32 digest, bytes calldata deskSig, bytes calldata riskSig) private {
        _requireBothSigned(t.deskSigner, t.riskSigner, digest, deskSig, riskSig);
        if (_book.used[digest]) revert AlreadyUsed();
        _book.used[digest] = true;
    }

    /// @dev Neither the engine nor the risk kernel can act alone: both keys must sign, and they differ.
    function _requireBothSigned(
        address deskSigner,
        address riskSigner,
        bytes32 digest,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) private view {
        if (!SignatureChecker.isValidSignatureNowCalldata(deskSigner, digest, deskSig)) {
            revert BadDeskSignature();
        }
        if (!SignatureChecker.isValidSignatureNowCalldata(riskSigner, digest, riskSig)) revert BadRiskSignature();
    }

    /// @dev A forced fill names what it does through its order hash, so it cannot be used for anything else.
    /// Like every fill, it must be signed by both keys, in time and inside the bands.
    function _useForcedFill(
        uint8 action,
        address account,
        uint256 symbolId,
        uint256 nonce,
        Fill calldata fill,
        bytes calldata deskSig,
        bytes calldata riskSig
    ) private returns (Terms memory t) {
        t = _terms(symbolId);
        if (fill.orderHash != hashForced(action, account, symbolId, nonce)) revert FillOfAnotherOrder();
        _useFill(t, fill, deskSig, riskSig);
        BookOps.requireInBands(t, fill.price, fill.fxRate);
        BookOps.requireInTime(_wiring(), fill);
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IDeskSettlement
    function clientNet(uint256 symbolId) external view returns (int256) {
        return _book.clientNet[symbolId];
    }

    /// @notice Budget in use per symbol and side: side 0 is long, 1 is short. Takeover books and the room
    /// that standing locks hold count.
    /// @dev A stock: the sum over the side's positions as they were last counted. While a side is being
    /// counted again this is the part that is counted so far: `sideOf` says whether the count is complete.
    /// The index and the currency pair: a straight line in the side's size, worked out here.
    function budgetUsed(uint256 symbolId, uint256 side) external view returns (uint256 first) {
        (first,) = BookOps.usedOf(_book, LIMITS.terms(symbolId), symbolId, side);
    }

    /// @notice One side of a symbol as the settlement contract keeps it: for a stock its positions, how
    /// many of them are counted, its use of the second cap, and what the locks that stand hold.
    /// @return side The side.
    /// @return complete Whether every position of a stock's side carries the count that the limits contract
    /// asks for. Nothing opens on a side whose count is not complete.
    function sideOf(uint256 symbolId, bool isLong) external view returns (Side memory side, bool complete) {
        uint256 which = isLong ? LONG : SHORT;
        side = _book.sides[symbolId][which];
        Terms memory t = LIMITS.terms(symbolId);
        if (t.kind != Kind.Stock) return (side, true);
        // The limits contract may have started a count that nothing here has taken up yet. No position
        // carries that one.
        if (side.since != (isLong ? t.sinceLong : t.sinceShort)) {
            return (side, side.positions == 0 && _book.takeovers[symbolId][which].size == 0);
        }
        complete = BookOps.complete(_book, symbolId, which);
    }

    /// @notice The weight of a side of the index or the currency pair, with what locks hold: its units, and
    /// for the long side of the pair its yen, the units times the entry prices.
    function sideSize(uint256 symbolId, uint256 side) external view returns (uint256) {
        return _book.sideSize[symbolId][side];
    }

    /// @notice Notional open over all symbols, at entry prices. Takeover books count.
    function openNotional() external view returns (uint256) {
        return _book.openNotional;
    }

    /// @notice The second `secondNotional` belongs to.
    function secondStamp() external view returns (uint256) {
        return _book.secondStamp;
    }

    /// @notice Notional of client fills in that second.
    function secondNotional() external view returns (uint256) {
        return _book.secondNotional;
    }

    /// @notice The lock that stands on an account in a symbol. Its hash is zero if none does.
    function lockOf(address account, uint256 symbolId) external view returns (StandingLock memory) {
        return _book.locks[account][symbolId];
    }

    /// @notice What the last lock of a reduction on a position holds: the profit its fill can pay, against the
    /// hour's ceiling on credit, and the price and FX rate that fill is held to. All zero once it is used, or
    /// replaced, or the position is closed out. A takeover leaves it as it was: what it holds of the hour's
    /// ceiling leaves with its hour. Whether the lock still stands, the position says.
    function reductionHoldOf(address account, uint256 symbolId) external view returns (ReductionHold memory) {
        return _book.reductionHolds[account][symbolId];
    }

    /// @notice How much of each order is spent: filled, or locked for a fill whether or not one followed.
    function orderFilled(bytes32 orderHash) external view returns (uint256) {
        return _book.orderFilled[orderHash];
    }

    /// @notice Signed fills and signed client requests that were already used.
    function used(bytes32 digest) external view returns (bool) {
        return _book.used[digest];
    }

    function sessions(address trader, address key)
        external
        view
        returns (uint64 validUntil, uint192 maxNotionalPerOrder)
    {
        SessionInfo storage session = _book.sessions[trader][key];
        return (session.validUntil, session.maxNotionalPerOrder);
    }

    /// @notice Session keys that were registered once. A key cannot be registered twice.
    function sessionKeyUsed(address trader, address key) external view returns (bool) {
        return _book.sessionKeyUsed[trader][key];
    }

    /// @inheritdoc IDeskSettlement
    function clientNetAtEndOf(uint256 symbolId, uint256 day) external view returns (int256) {
        NetAt[] storage history = _book.netHistory[symbolId];
        // The first entry of a later day is found by halving. The one before it is the net when `day` ended.
        uint256 low = 0;
        uint256 high = history.length;
        while (low < high) {
            uint256 middle = (low + high) / 2;
            if (history[middle].day > day) high = middle;
            else low = middle + 1;
        }
        return low == 0 ? int256(0) : int256(history[low - 1].net);
    }

    function positionOf(address account, uint256 symbolId) external view returns (Position memory) {
        return _book.positions[account][symbolId];
    }

    function takeoverBookOf(uint256 symbolId, bool isLong) external view returns (TakeoverBook memory) {
        return _book.takeovers[symbolId][isLong ? LONG : SHORT];
    }

    /// @notice The margin a position of this size, entry price and entry notional must carry today.
    function requiredMargin(uint256 symbolId, bool isLong, uint256 size, uint256 entry, uint256 notional)
        external
        view
        returns (uint256)
    {
        return BookOps.requiredMargin(LIMITS.terms(symbolId), isLong, size, entry, notional);
    }

    /// @notice The price at which a position's margin is used up if its loss is converted at `fxRate`.
    function bankruptcyPrice(address account, uint256 symbolId, uint256 fxRate) external view returns (uint256) {
        Position storage position = _book.positions[account][symbolId];
        if (position.size == 0) revert NoPosition();
        return DeskMath.bankruptcyPrice(
            position.size > 0, BookOps.abs(position.size), position.entryPrice, position.margin, fxRate
        );
    }

    /// @notice EIP-712 hash of an order, as a client signs it.
    function hashOrder(Order calldata order) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(ORDER_TYPEHASH, order)));
    }

    /// @notice EIP-712 hash of a fill, as the desk and the risk kernel sign it.
    function hashFill(Fill calldata fill) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(FILL_TYPEHASH, fill)));
    }

    /// @notice EIP-712 hash of a lock, as the desk and the risk kernel sign it.
    function hashOrderLock(OrderLock calldata orderLock) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(ORDER_LOCK_TYPEHASH, orderLock)));
    }

    /// @notice EIP-712 hash of the early release of a lock, as the desk signer signs it.
    function hashLockRelease(bytes32 lockHash) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(LOCK_RELEASE_TYPEHASH, lockHash)));
    }

    /// @notice EIP-712 hash of a session, as a client signs it.
    function hashSession(Session calldata session) external view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(SESSION_TYPEHASH, session)));
    }

    /// @notice EIP-712 hash of a session key's revocation, as the client or the key signs it.
    function hashSessionRevoke(SessionRevoke calldata revocation) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(SESSION_REVOKE_TYPEHASH, revocation)));
    }

    /// @notice EIP-712 hash of a margin request, as a client signs it.
    function hashMarginAdd(MarginAdd calldata request) external view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(MARGIN_ADD_TYPEHASH, request)));
    }

    /// @notice EIP-712 hash of a request to close, as a client signs it.
    function hashCloseRequest(CloseRequest calldata request) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CLOSE_REQUEST_TYPEHASH, request)));
    }

    /// @notice The order hash a forced fill must carry.
    function hashForced(uint8 action, address account, uint256 symbolId, uint256 nonce) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(FORCED_TYPEHASH, action, account, symbolId, nonce)));
    }

    /// @notice EIP-712 hash of an interest batch, as the desk and the risk kernel sign it.
    function hashInterest(uint256 day, InterestItem[] calldata items) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(INTEREST_TYPEHASH, day, keccak256(abi.encode(items)))));
    }
}
