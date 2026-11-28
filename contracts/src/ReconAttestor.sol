// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Kind, Lock} from "./DeskTypes.sol";
import {IDeskLimits} from "./interfaces/IDeskLimits.sol";
import {IDeskSettlement} from "./interfaces/IDeskSettlement.sol";
import {IReconAttestor} from "./interfaces/IReconAttestor.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title ReconAttestor
/// @notice The desk's daily statement: for each symbol, what clients hold, what the desk holds against it
/// at its liquidity providers, and the mark. Anyone can check that the book is covered.
/// @dev An attestation does three more things. It is the heartbeat: nothing new can be opened on a day
/// until the day before is attested, and if attestations stop for long, clients may leave through the
/// escape hatch. It stores the marks that the escape hatch measures losses at. And it reports the capital
/// that the loss budgets are computed from.
contract ReconAttestor is IReconAttestor {
    using SafeCast for uint256;

    int256 internal constant BPS = 10_000;

    /// @notice One symbol's line of an attestation. Positions are in units; positive is long.
    struct SymbolReport {
        uint256 symbolId;
        /// The sum of all client positions when the day ended. It must equal the contract's own count of
        /// that moment.
        int256 clientNet;
        /// The desk's net position at its liquidity providers when the day ended. It is long when clients
        /// are net long.
        int256 hedgeNet;
        /// What the desk holds for its own account: `hedgeNet - clientNet`.
        int256 deskInventory;
        /// The risk kernel's exact figure for the budget the long side uses, in collateral.
        uint256 budgetUsedLong;
        /// The same for the short side.
        uint256 budgetUsedShort;
        /// The price the book is marked at.
        uint256 mark;
        /// Whether a stock closed locked at its upper or its lower limit, as the attestor saw it close: at
        /// the limit price, with nothing that could trade beyond it. `Lock.None` for any other close. Only a
        /// stock has one. The escape hatch takes the far end of a band for a position in a stock frozen
        /// locked against it only where this says so, and no key that freezes a stock or rolls its days
        /// can say it.
        Lock closedLocked;
    }

    /// @notice What is kept of a symbol's line in the last attestation: its mark, how it closed, and on how many
    /// days in a row, by the attestations of consecutive days, it closed locked at that same limit: one, or two
    /// for two or more, which is all the exchange's rule of a four times wider limit asks.
    struct Close {
        uint128 mark;
        Lock locked;
        uint8 lockedDays;
    }

    /// @notice What is kept of an attestation.
    struct Record {
        bytes32 reportHash;
        uint64 attestedAt;
        uint128 capital;
    }

    /// @notice The contract whose positions are attested.
    address public immutable SETTLEMENT;
    /// @notice Names the attestor's key, keeps the bands and takes the reported capital.
    address public immutable LIMITS;
    /// @notice Seconds without an attestation after which the escape hatch opens.
    uint256 public immutable HEARTBEAT_TIMEOUT;

    /// @notice When the last attestation arrived. Starts at deployment.
    uint256 public lastAttestedAt;
    /// @notice The simulated day of the last attestation.
    uint256 public lastDay;
    /// @notice Whether any attestation has arrived.
    bool public attested;
    /// @notice The last simulated day on which positions may be opened: the day after the last attested
    /// one, or the day of deployment.
    uint256 public openThrough;

    mapping(uint256 day => Record) public records;
    mapping(uint256 symbolId => Close) internal _closes;

    event Attested(uint256 indexed day, uint256 capital, uint256 capitalApplied, bytes32 reportHash);
    event SymbolAttested(
        uint256 indexed day,
        uint256 indexed symbolId,
        int256 clientNet,
        int256 hedgeNet,
        int256 deskInventory,
        int256 coverageBps,
        uint256 budgetUsedLong,
        uint256 budgetUsedShort,
        uint256 mark,
        Lock closedLocked
    );

    error OnlyAttestor();
    error DayNotOver(uint256 day, uint256 today);
    error DayAlreadyAttested(uint256 day);
    error WrongSymbols();
    error ClientNetMismatch(uint256 symbolId, int256 given, int256 atDayEnd);
    error IdentityBroken(uint256 symbolId);
    error MarkOutsideBand(uint256 symbolId);
    error LockOnlyForAStock(uint256 symbolId);
    error ZeroAddress();

    constructor(address settlement, address limits, uint256 heartbeatTimeout) {
        if (settlement == address(0) || limits == address(0)) revert ZeroAddress();
        SETTLEMENT = settlement;
        LIMITS = limits;
        HEARTBEAT_TIMEOUT = heartbeatTimeout;
        lastAttestedAt = block.timestamp;
        openThrough = IDeskLimits(limits).currentDay();
    }

    /// @notice Posts the statement for a simulated day.
    /// @param day The day the statement is for. It must be over. Days are attested in order, each once.
    /// @param capital The desk's capital. A lower figure applies to the budgets at once. A higher one brings
    /// the capital behind the budgets back up no further than the desk capital the vault holds, and never
    /// above the admin's last figure: beyond that only the admin raises it.
    /// @param perSymbol One line per listed symbol, in id order.
    /// @param reportHash Hash of the full reconciliation report kept offchain.
    function attest(uint256 day, uint256 capital, SymbolReport[] calldata perSymbol, bytes32 reportHash) external {
        IDeskLimits limits = IDeskLimits(LIMITS);
        if (msg.sender != limits.attestor()) revert OnlyAttestor();
        uint256 today = limits.currentDay();
        if (day >= today) revert DayNotOver(day, today);
        if (attested && day <= lastDay) revert DayAlreadyAttested(day);
        if (perSymbol.length != limits.symbolCount()) revert WrongSymbols();

        bool nextDay = attested && day == lastDay + 1;
        for (uint256 i = 0; i < perSymbol.length; ++i) {
            _attestSymbol(limits, day, i + 1, perSymbol[i], nextDay);
        }

        attested = true;
        lastDay = day;
        openThrough = day + 1;
        lastAttestedAt = block.timestamp;
        records[day] = Record(reportHash, block.timestamp.toUint64(), capital.toUint128());
        // A reported capital can lower the budgets by itself. It brings them back up only as far as the vault
        // itself holds desk capital, which no key of the attestor writes.
        uint256 held = IDeskSettlement(SETTLEMENT).VAULT().deskCapital();
        emit Attested(day, capital, limits.reportCapital(capital, held), reportHash);
    }

    /// @param nextDay Whether the statement is of the day after the last one attested: only then does a lock it
    /// reports follow on from the last one's.
    function _attestSymbol(
        IDeskLimits limits,
        uint256 day,
        uint256 symbolId,
        SymbolReport calldata report,
        bool nextDay
    ) private {
        if (report.symbolId != symbolId) revert WrongSymbols();
        // Against the count as it stood when the day ended, not as it stands in this block: a statement is
        // built from a reading, and a fill that lands after the reading must not keep the statement out.
        int256 atDayEnd = IDeskSettlement(SETTLEMENT).clientNetAtEndOf(symbolId, day);
        if (report.clientNet != atDayEnd) revert ClientNetMismatch(symbolId, report.clientNet, atDayEnd);
        if (report.hedgeNet - report.clientNet != report.deskInventory) revert IdentityBroken(symbolId);
        (uint256 low, uint256 high) = limits.bandOf(symbolId);
        if (report.mark < low || report.mark > high) revert MarkOutsideBand(symbolId);

        uint256 lockedDays = 0;
        if (report.closedLocked != Lock.None) {
            if (limits.kindOf(symbolId) != Kind.Stock) revert LockOnlyForAStock(symbolId);
            Close memory before = _closes[symbolId];
            lockedDays = nextDay && before.locked == report.closedLocked ? 2 : 1;
        }
        // Written anew by every statement: a line of an older one says nothing of today's close.
        _closes[symbolId] = Close(report.mark.toUint128(), report.closedLocked, lockedDays.toUint8());
        emit SymbolAttested(
            day,
            symbolId,
            report.clientNet,
            report.hedgeNet,
            report.deskInventory,
            coverageBps(report.clientNet, report.hedgeNet),
            report.budgetUsedLong,
            report.budgetUsedShort,
            report.mark,
            report.closedLocked
        );
    }

    /// @notice How much of the clients' net position the desk's hedges cover, in basis points.
    /// @dev 10,000 means fully covered. With no client position there is nothing to cover.
    function coverageBps(int256 clientNet, int256 hedgeNet) public pure returns (int256) {
        if (clientNet == 0) return BPS;
        return (hedgeNet * BPS) / clientNet;
    }

    /// @inheritdoc IReconAttestor
    /// @dev A position can be opened on a day only if the day before has been attested. The statement of
    /// a day can only be posted once that day is over, so the mark is never older than the last close when
    /// a position is opened. One missed statement stops new positions at the next day's start, a whole
    /// simulated day before the escape hatch opens.
    function upToDate() external view returns (bool) {
        return IDeskLimits(LIMITS).currentDay() <= openThrough;
    }

    /// @inheritdoc IReconAttestor
    function alive() external view returns (bool) {
        return block.timestamp <= lastAttestedAt + HEARTBEAT_TIMEOUT;
    }

    /// @inheritdoc IReconAttestor
    function markOf(uint256 symbolId) external view returns (uint256) {
        return _closes[symbolId].mark;
    }

    /// @inheritdoc IReconAttestor
    function closedLockedOf(uint256 symbolId) external view returns (Lock locked, uint256 lockedDays) {
        Close memory close = _closes[symbolId];
        return (close.locked, close.lockedDays);
    }
}
