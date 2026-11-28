// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {DeskMath} from "./DeskMath.sol";
import {Kind, Lock, State, Terms} from "./DeskTypes.sol";
import {LimitTable} from "./LimitTable.sol";
import {IDeskLimits} from "./interfaces/IDeskLimits.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title DeskLimits
/// @notice Every limit a fill is judged by: each symbol's daily price band and state, the loss budgets and
/// the caps, the keys that must sign, and the pause switch.
///
/// The rule for changing them is the same everywhere. Tightening is instant: the risk signer may lower any
/// limit and tighten any state, and the guardian may pause. Loosening is slow: only the admin may do it, and
/// the admin is a timelock.
///
/// @dev The settlement contract reads this contract and writes nothing here. Prices are JPY x 1e4. Time is
/// `block.timestamp` throughout: the chain produces several blocks per second, so nothing counts blocks.
contract DeskLimits is IDeskLimits {
    using SafeCast for uint256;

    // ------------------------------------------------------------------ types

    /// @notice The limits that the risk signer may lower at once and only the admin may raise.
    enum Limit {
        Capital,
        GlobalNotional,
        PerSecondNotional,
        AccountShare,
        MaxInterest,
        SymbolBudget,
        // The least margin a position carries after a client's fill. A higher one is the tighter.
        MinMargin,
        // The most positions one side of a stock holds.
        SidePositions
    }

    struct SymbolConfig {
        Kind kind;
        // Stocks: which tick table the limit prices sit on.
        LimitTable.TickTable tickTable;
        // Percent kind: initial margin, band half-width and scenario move, in basis points. A stock's
        // values come from its base price each day.
        uint32 imBps;
        uint32 bandBps;
        uint32 scenarioBps;
        // A position whose equity falls below this share of its notional may be force-reduced. 0 is none.
        uint32 mmBps;
        // The symbol's loss budget per side, in basis points of capital.
        uint32 budgetBps;
    }

    /// @notice What the risk signer sets for a symbol at each day roll.
    struct SymbolDay {
        uint32 day;
        uint64 base;
        uint64 low;
        uint64 high;
        // The band announced for the next day from a provisional close. Zero if none.
        uint64 nextLow;
        uint64 nextHigh;
        uint32 imBps;
        // How far the scenario takes the price from the base, either way, in price units.
        uint64 scenarioMove;
        // Consecutive days that closed at the upper and at the lower limit.
        uint8 upStreak;
        uint8 downStreak;
        // The base that was announced for the next day, and whether it was announced after a stock's close:
        // from then on it is the close itself, and the roll is held to it.
        uint64 nextBase;
        bool nextIsFinal;
    }

    /// @notice What the positions of a symbol are counted against for its budget.
    /// @dev A stock: the scenario that starts from `base`. Each side's use of the budget is the sum over
    /// its positions, and a position's figure depends on its own entry price and margin, so it is counted
    /// position by position, by `recount` in the settlement contract. A count is made again when the base
    /// it must be made from changes: with an announcement, with a roll to another base, and with a step of
    /// the price by day. Only a side whose own scenario prices have become worse is counted again:
    /// `sinceLong` and `sinceShort` name the count from which each side's positions have to carry a new
    /// figure. The other side keeps its figures, which overstate it.
    ///
    /// The index: `base` is the price its notional is taken at. Its use of the budget is a straight line
    /// in the size, so nothing is counted position by position.
    ///
    /// The currency pair: `base` is the rate at which a loss in yen is counted in dollars, for every stock
    /// and for the index. Its own use needs no price: a dollar of it is a dollar at every rate.
    ///
    /// Every count takes its number from one clock for all symbols, so that a fall of that rate, which
    /// makes every stock's figures too small at once, is one number that all of them are held against.
    struct Count {
        uint64 base;
        // How far the single-symbol scenario takes the price from the base, either way.
        uint64 move;
        // The prices of the disaster scenario, for the second cap.
        uint64 disasterLow;
        uint64 disasterHigh;
        // The close, or the price by day, that the count was made from.
        uint64 close;
        uint32 number;
        uint32 sinceLong;
        uint32 sinceShort;
    }

    /// @dev The four prices of a stock's two scenarios from one base.
    struct Scenarios {
        uint256 low;
        uint256 high;
        uint256 disasterLow;
        uint256 disasterHigh;
    }

    /// @dev The rules of the count that are one figure for every symbol, in one word of storage.
    struct CountRules {
        // The allowance for the cost of closing at a scenario price, in basis points of the notional there:
        // a stock's, and the index's and the currency pair's.
        uint32 stockClosingBps;
        uint32 rateClosingBps;
        // The second cap of each side of a stock, against the disaster scenario, in basis points of capital.
        uint32 secondCapBps;
        // The most positions one side of a stock holds: what one count can take in one transaction.
        uint32 sidePositions;
        // The least margin a position carries after a client's fill, in collateral.
        uint96 minPositionMargin;
    }

    struct Symbol {
        SymbolConfig config;
        State state;
        Lock lock;
        SymbolDay day;
    }

    struct DayRoll {
        uint256 symbolId;
        // The previous day's close. It must be inside that day's band.
        uint256 close;
        // What the exchange takes off the close to get the base price on an ex-dividend day.
        uint256 exDividend;
    }

    struct NextBand {
        uint256 symbolId;
        uint256 provisionalClose;
        // What the exchange takes off the close if tomorrow is an ex-dividend day: the same amount the
        // roll will carry, so that the band announced is the band the roll sets.
        uint256 exDividend;
    }

    struct Roles {
        address riskSigner;
        address deskSigner;
        address attestor;
        address guardian;
    }

    struct Settings {
        // Unix time at which simulated day 0 opens its morning session.
        uint256 epoch;
        // Real seconds one simulated day takes.
        uint256 daySeconds;
        uint256 capital;
        uint256 globalNotionalCap;
        uint256 perSecondNotionalCap;
        uint256 maxAccountShareBps;
        uint256 liquidationFeeBps;
        uint256 maxInterestBps;
        uint256 stockClosingBps;
        uint256 rateClosingBps;
        uint256 secondCapBps;
        uint256 sidePositions;
        uint256 minPositionMargin;
    }

    struct Listing {
        SymbolConfig config;
        uint256 base;
    }

    // ------------------------------------------------------------------ constants and immutables

    /// @notice The symbol whose band bounds every fill's FX rate: the currency pair.
    uint256 public constant FX_SYMBOL = 1;
    /// @notice The most an ex-dividend adjustment may take off a close, in basis points.
    uint256 public constant MAX_EX_DIVIDEND_BPS = 1000;
    /// @notice The most one statement lowers the capital by, in basis points of the figure it finds.
    uint256 public constant CAPITAL_STEP_BPS = 500;
    uint256 internal constant BPS = 10_000;

    /// @notice May loosen. A timelock.
    address public immutable ADMIN;
    /// @notice The attestor contract, which reports the capital.
    address public immutable RECON;
    /// @notice Unix time at which simulated day 0 opens its morning session.
    uint256 public immutable EPOCH;
    /// @notice Real seconds one simulated day takes.
    uint256 public immutable DAY_SECONDS;

    // ------------------------------------------------------------------ storage

    /// @notice Signs fills with the desk signer, and may tighten any state or limit at once.
    address public riskSigner;
    /// @notice The engine's key. Signs fills with the risk signer.
    address public deskSigner;
    /// @notice The key that posts attestations.
    address public attestor;
    /// @notice May pause, and may tighten a symbol's state.
    address public guardian;

    /// @notice While set, nothing settles and no withdrawal is paid.
    bool public paused;

    /// @notice Symbols are numbered from 1 in listing order.
    uint256 public symbolCount;
    mapping(uint256 symbolId => Symbol) internal _symbols;

    /// @notice The desk capital that budgets are a share of, in collateral.
    /// @dev A statement and the risk signer can lower it. Only the admin can raise it.
    uint256 public capital;
    /// @notice The last capital figure the admin set. A statement can bring the capital back up to it, and
    /// no further.
    uint256 public capitalCeiling;
    /// @notice The most notional that may be open over all symbols, at entry prices.
    uint256 public globalNotionalCap;
    /// @notice The most notional that client fills may carry in one second.
    uint256 public perSecondNotionalCap;
    /// @notice The most of a symbol's budget one account may use, in basis points.
    uint256 public maxAccountShareBps;
    /// @notice The fee on a forced reduction, in basis points of its notional. It goes to the insurance fund.
    uint256 public liquidationFeeBps;
    /// @notice The most interest one charge may take or pay, in basis points of the position's notional.
    uint256 public maxInterestBps;
    /// @notice The rules of the count that are one figure for every symbol.
    CountRules public countRules;
    mapping(uint256 symbolId => Count) internal _counts;
    /// @notice The number of the last count of any symbol.
    uint32 public countClock;
    /// @notice The count at which the rate that converts yen into dollars last fell. Every stock position
    /// that was counted before it has to be counted again.
    uint32 public fxSince;

    // ------------------------------------------------------------------ events

    event SymbolListed(uint256 indexed symbolId, SymbolConfig config);
    event SymbolConfigSet(uint256 indexed symbolId, SymbolConfig config);
    event BandSet(
        uint256 indexed symbolId,
        uint256 indexed day,
        uint256 base,
        uint256 low,
        uint256 high,
        uint256 imBps,
        uint256 scenarioMove
    );
    event NextBandAnnounced(
        uint256 indexed symbolId, uint256 indexed day, uint256 provisionalClose, uint256 low, uint256 high
    );
    /// @notice A stock's positions are to be counted against the scenario from a new base: those of the
    /// sides named.
    event CountStarted(
        uint256 indexed symbolId, uint256 indexed number, uint256 base, uint256 close, bool longs, bool shorts
    );
    /// @notice The price at which the index's notional is counted.
    event ReferenceSet(uint256 indexed symbolId, uint256 price);
    event StateChanged(uint256 indexed symbolId, State state, Lock lock);
    event LimitTightened(Limit indexed limit, uint256 indexed symbolId, uint256 oldValue, uint256 newValue);
    event LimitSet(Limit indexed limit, uint256 indexed symbolId, uint256 oldValue, uint256 newValue);
    event CapitalReported(uint256 reported, uint256 oldCapital, uint256 newCapital);
    event LiquidationFeeSet(uint256 oldBps, uint256 newBps);
    event RolesSet(address riskSigner, address deskSigner, address attestor, address guardian);
    event Paused(address indexed by);
    event Unpaused();

    // ------------------------------------------------------------------ errors

    error OnlyAdmin();
    error OnlyRiskSigner();
    error OnlyRiskSignerOrGuardian();
    error OnlyAttestorContract();
    error BadSettings();
    error BadConfig();
    error BadRoles();
    error UnknownSymbol(uint256 symbolId);
    error DayNotStarted();
    error DayAlreadyRolled();
    error RollNotAsAnnounced();
    error BandNotCurrent();
    error CloseOutsideBand();
    error BadExDividend();
    error NotAStock();
    error NoTwoLimitDays();
    error NotTighter();
    error LockNeedsFrozenStock();
    error ZeroAddress();

    // ------------------------------------------------------------------ modifiers

    modifier onlyAdmin() {
        if (msg.sender != ADMIN) revert OnlyAdmin();
        _;
    }

    modifier onlyRisk() {
        if (msg.sender != riskSigner) revert OnlyRiskSigner();
        _;
    }

    modifier onlyRiskOrGuardian() {
        if (msg.sender != riskSigner && msg.sender != guardian) revert OnlyRiskSignerOrGuardian();
        _;
    }

    // ------------------------------------------------------------------ construction

    /// @param listings The symbols, numbered from 1 in this order. The first must be the currency pair.
    constructor(address admin, address recon, Roles memory roles, Settings memory settings, Listing[] memory listings) {
        if (admin == address(0) || recon == address(0)) revert ZeroAddress();
        if (settings.epoch > block.timestamp || settings.daySeconds == 0) revert BadSettings();
        if (settings.maxAccountShareBps > BPS || settings.liquidationFeeBps > BPS) revert BadSettings();
        if (settings.secondCapBps > BPS || settings.stockClosingBps > BPS) revert BadSettings();
        ADMIN = admin;
        RECON = recon;
        EPOCH = settings.epoch;
        DAY_SECONDS = settings.daySeconds;

        _setRoles(roles);
        capital = settings.capital;
        capitalCeiling = settings.capital;
        globalNotionalCap = settings.globalNotionalCap;
        perSecondNotionalCap = settings.perSecondNotionalCap;
        maxAccountShareBps = settings.maxAccountShareBps;
        liquidationFeeBps = settings.liquidationFeeBps;
        maxInterestBps = settings.maxInterestBps;
        countRules = CountRules({
            stockClosingBps: settings.stockClosingBps.toUint32(),
            rateClosingBps: settings.rateClosingBps.toUint32(),
            secondCapBps: settings.secondCapBps.toUint32(),
            sidePositions: settings.sidePositions.toUint32(),
            minPositionMargin: settings.minPositionMargin.toUint96()
        });

        for (uint256 i = 0; i < listings.length; ++i) {
            _list(listings[i].config, listings[i].base);
        }
        if (_symbols[FX_SYMBOL].config.kind != Kind.Percent) revert BadSettings();
    }

    // ------------------------------------------------------------------ bands (risk signer)

    /// @notice Sets each symbol's band for a simulated day from the previous close.
    /// @dev The close must be inside the band it closed in, so a base moves by at most one limit a day, and
    /// on an ex-dividend day by the dividend as well, which is bounded at a tenth of the close.
    /// After days without a roll, the missed days are rolled one after another.
    function rollDay(uint256 day, DayRoll[] calldata rolls) external onlyRisk {
        if (day > currentDay()) revert DayNotStarted();
        for (uint256 i = 0; i < rolls.length; ++i) {
            _roll(day, rolls[i]);
        }
    }

    function _roll(uint256 day, DayRoll calldata roll) private {
        Symbol storage symbol = _listed(roll.symbolId);
        SymbolDay storage previous = symbol.day;
        if (day <= previous.day) revert DayAlreadyRolled();
        if (roll.close < previous.low || roll.close > previous.high) revert CloseOutsideBand();

        uint256 base = _baseFrom(symbol.config, roll.close, roll.exDividend);
        // The positions were counted, and reduced, against the base announced after the close. A day that
        // began from another base would begin on a scenario that nobody counted. Another base is the admin's.
        if (previous.nextIsFinal && base != previous.nextBase) revert RollNotAsAnnounced();
        // A streak counts consecutive days. A skipped day breaks it.
        bool consecutive = day == uint256(previous.day) + 1;
        uint8 upStreak = roll.close == previous.high ? _next(consecutive ? previous.upStreak : 0) : 0;
        uint8 downStreak = roll.close == previous.low ? _next(consecutive ? previous.downStreak : 0) : 0;
        _setBand(roll.symbolId, symbol, day, base, upStreak, downStreak);
        _count(roll.symbolId, symbol, base, roll.close, false);
    }

    /// @dev Has a symbol counted from a new base.
    ///
    /// A stock whose base has not changed keeps its count: nothing is counted twice for one scenario. If it
    /// has, each side whose own scenario prices are worse than before is counted again: the shorts when a
    /// price above the base rose, the longs when a price below it fell. That is not always the side the
    /// base moved against, because the exchange's limits step with the price: a base that rises past such
    /// a step widens the scenario on both sides. Until the settlement contract has counted every position
    /// of a side that is due, nothing opens on it. A side that is not due keeps its figures.
    /// @param close The close, or the price by day, that the risk signer named. A reduction for the budget
    /// trades near it.
    function _count(uint256 symbolId, Symbol storage symbol, uint256 base, uint256 close, bool byDay) private {
        Count storage count = _counts[symbolId];
        uint256 old = count.base;
        count.close = close.toUint64();
        if (base == old) return;
        if (symbol.config.kind != Kind.Stock) {
            _countByRate(symbolId, count, base, old, byDay);
            return;
        }
        Scenarios memory before = _scenariosOf(count);
        Scenarios memory after_ = _scenariosFrom(base, symbol.config.tickTable);
        count.base = base.toUint64();
        count.move = (after_.high - base).toUint64();
        count.disasterLow = after_.disasterLow.toUint64();
        count.disasterHigh = after_.disasterHigh.toUint64();
        uint32 number = ++countClock;
        count.number = number;
        // The first count of a symbol is of both sides: there is nothing to keep.
        bool shorts = old == 0 || after_.high > before.high || after_.disasterHigh > before.disasterHigh;
        bool longs = old == 0 || after_.low < before.low || after_.disasterLow < before.disasterLow;
        if (shorts) count.sinceShort = number;
        if (longs) count.sinceLong = number;
        emit CountStarted(symbolId, number, base, close, longs, shorts);
    }

    /// @dev The index and the currency pair are not counted position by position. What is kept is the
    /// price a side's use is worked out at, and by day the risk signer's steps can only make that use
    /// larger.
    ///
    /// The index: the price its notional is taken at. By day it never falls.
    ///
    /// The currency pair: the rate at which a loss in yen is counted in dollars. A lower rate makes the
    /// same loss more dollars, so by day it never rises. When it falls, every stock position that was
    /// counted at the higher rate is counted for too little: `fxSince` takes the number of this count, and
    /// both sides of every stock are due.
    function _countByRate(uint256 symbolId, Count storage count, uint256 base, uint256 old, bool byDay) private {
        bool isPair = symbolId == FX_SYMBOL;
        if (byDay && old != 0 && (isPair ? base > old : base < old)) return;
        count.base = base.toUint64();
        uint32 number = ++countClock;
        count.number = number;
        if (isPair && base < old) fxSince = number;
        emit ReferenceSet(symbolId, base);
    }

    /// @dev The two scenarios of a stock from a base. In the single-symbol scenario long and short share
    /// one move, the larger of the two in yen. The disaster scenario has a move of its own each way.
    function _scenariosFrom(uint256 base, LimitTable.TickTable table) private pure returns (Scenarios memory s) {
        (uint256 up, uint256 down) = LimitTable.singleSymbolMove(base, table);
        uint256 move = up > down ? up : down;
        s.low = base > move ? base - move : 0;
        s.high = base + move;
        (up, down) = LimitTable.disasterMove(base, table);
        s.disasterLow = base - down;
        s.disasterHigh = base + up;
    }

    /// @dev The scenario prices a stock is counted against now.
    function _scenariosOf(Count storage count) private view returns (Scenarios memory s) {
        s.low = count.base > count.move ? count.base - count.move : 0;
        s.high = uint256(count.base) + count.move;
        s.disasterLow = count.disasterLow;
        s.disasterHigh = count.disasterHigh;
    }

    /// @dev The base price of the day after a close: the close, less what the exchange takes off on an
    /// ex-dividend day. That is the exchange's own base, and the market opens there: a band from any other
    /// base would not be the exchange's band, and what trades outside the desk's band cannot be closed.
    ///
    /// The amount is the risk signer's word. It is bounded at a tenth of the close, so on such a day a base
    /// moves by one limit and the dividend, and by no more.
    function _baseFrom(SymbolConfig storage config, uint256 close, uint256 exDividend) private view returns (uint256) {
        if (exDividend == 0) return close;
        bool allowed = config.kind == Kind.Stock && exDividend * BPS <= close * MAX_EX_DIVIDEND_BPS;
        if (!allowed) revert BadExDividend();
        return close - exDividend;
    }

    function _next(uint8 streak) private pure returns (uint8) {
        return streak == type(uint8).max ? streak : streak + 1;
    }

    /// @notice Announces tomorrow's band from a provisional close, so that positions which would be
    /// under-margined tomorrow can be reduced today.
    /// @dev On the eve of an ex-dividend day the announcement carries the amount, and the band is worked
    /// out exactly as the roll will work it out. The margin rule tests a position against the announced
    /// band, so a band announced without the amount would test the wrong one.
    function announceNextBand(NextBand[] calldata items) external onlyRisk {
        uint256 today = currentDay();
        for (uint256 i = 0; i < items.length; ++i) {
            Symbol storage symbol = _listed(items[i].symbolId);
            SymbolDay storage day = symbol.day;
            uint256 close = items[i].provisionalClose;
            if (day.day != today) revert BandNotCurrent();
            if (close < day.low || close > day.high) revert CloseOutsideBand();
            uint256 base = _baseFrom(symbol.config, close, items[i].exDividend);
            (uint256 low, uint256 high,,) = _bandFor(symbol.config, base);
            day.nextLow = low.toUint64();
            day.nextHigh = high.toUint64();
            day.nextBase = base.toUint64();
            // After a stock's close the close is known: the roll is held to what is announced from here on.
            day.nextIsFinal = symbol.config.kind == Kind.Stock && !inDaySession();
            emit NextBandAnnounced(items[i].symbolId, today, close, low, high);
            // From the announcement on, the positions are counted against tomorrow's scenario.
            _count(items[i].symbolId, symbol, base, close, true);
        }
    }

    /// @notice Has a symbol counted from the price of the moment.
    /// @dev The count of a stock's side is good while the price stays near the base it was made from. When
    /// the price has moved a quarter of the limit, or past a step of the exchange's limits, the risk kernel
    /// names the price here and the sides that the scenario from it is worse for are counted again. The
    /// settlement contract opens nothing further out than that before they are. So a side that fills late
    /// in a day that has moved cannot take the room its older positions will need at the next announcement.
    ///
    /// For the index the price named can only raise what a side counts, and for the currency pair it can
    /// only lower the rate at which a loss in yen is counted. For both it is also the price near which a
    /// reduction for the budget has to trade.
    function markStep(uint256 symbolId, uint256 price) external onlyRisk {
        Symbol storage symbol = _listed(symbolId);
        SymbolDay storage day = symbol.day;
        if (day.day != currentDay()) revert BandNotCurrent();
        if (price < day.low || price > day.high) revert CloseOutsideBand();
        _count(symbolId, symbol, price, price, true);
    }

    /// @notice Applies the exchange's rule for a stock that closed at the same limit on two consecutive
    /// days: that side's limit is four times as wide today.
    function setExpandedLimit(uint256 symbolId, bool upSide) external onlyRisk {
        Symbol storage symbol = _listed(symbolId);
        SymbolDay storage day = symbol.day;
        if (symbol.config.kind != Kind.Stock) revert NotAStock();
        if (day.day != currentDay()) revert BandNotCurrent();
        if ((upSide ? day.upStreak : day.downStreak) < 2) revert NoTwoLimitDays();
        (uint256 low, uint256 high) = LimitTable.bandExpanded(day.base, symbol.config.tickTable, upSide);
        day.low = low.toUint64();
        day.high = high.toUint64();
        emit BandSet(symbolId, day.day, day.base, low, high, day.imBps, day.scenarioMove);
    }

    function _setBand(
        uint256 symbolId,
        Symbol storage symbol,
        uint256 day,
        uint256 base,
        uint8 upStreak,
        uint8 downStreak
    ) private {
        (uint256 low, uint256 high, uint256 imBps, uint256 scenarioMove) = _bandFor(symbol.config, base);
        symbol.day = SymbolDay({
            day: day.toUint32(),
            base: base.toUint64(),
            low: low.toUint64(),
            high: high.toUint64(),
            nextLow: 0,
            nextHigh: 0,
            imBps: imBps.toUint32(),
            scenarioMove: scenarioMove.toUint64(),
            upStreak: upStreak,
            downStreak: downStreak,
            nextBase: 0,
            nextIsFinal: false
        });
        emit BandSet(symbolId, day, base, low, high, imBps, scenarioMove);
    }

    /// @dev A stock's band, margin rate and scenario move come from the exchange's limit table. Long and
    /// short share one scenario move, the larger of the two in yen, so that both sides get the same cap:
    /// the scenario prices of the day are the base plus it and the base minus it.
    function _bandFor(SymbolConfig storage config, uint256 base)
        private
        view
        returns (uint256 low, uint256 high, uint256 imBps, uint256 scenarioMove)
    {
        if (config.kind == Kind.Stock) {
            (low, high) = LimitTable.band(base, config.tickTable);
            imBps = LimitTable.imBps(base);
            (uint256 up, uint256 down) = LimitTable.singleSymbolMove(base, config.tickTable);
            scenarioMove = up > down ? up : down;
        } else {
            (low, high) = DeskMath.percentBand(base, config.bandBps);
            imBps = config.imBps;
            scenarioMove = DeskMath.share(base, config.scenarioBps);
        }
    }

    // ------------------------------------------------------------------ tightening (at once)

    /// @notice Tightens a symbol's state. With a frozen stock goes the limit it is locked at, if any.
    function tightenState(uint256 symbolId, State state, Lock lock) external onlyRiskOrGuardian {
        Symbol storage symbol = _listed(symbolId);
        if (uint8(state) < uint8(symbol.state)) revert NotTighter();
        _setState(symbolId, symbol, state, lock);
    }

    /// @notice Lowers a limit. `symbolId` matters for the symbol budget only.
    function tightenLimit(Limit limit, uint256 symbolId, uint256 value) external onlyRisk {
        uint256 old = _writeLimit(limit, symbolId, value);
        // A higher least margin is the tighter one. Of everything else, the lower figure is.
        if (limit == Limit.MinMargin ? value < old : value > old) revert NotTighter();
        emit LimitTightened(limit, symbolId, old, value);
    }

    /// @notice Stops all settlement and all withdrawals.
    function pause() external onlyRiskOrGuardian {
        paused = true;
        emit Paused(msg.sender);
    }

    /// @inheritdoc IDeskLimits
    /// @dev Every budget is a share of the capital, so a higher figure loosens every budget at once, and
    /// loosening is never one key's. A lower one puts sides over their budgets, and the desk reduces its
    /// clients on a side that stands over. A statement is the attestor's word alone. So:
    ///
    /// - A lower figure applies at once, by `CAPITAL_STEP_BPS` of the figure at the most. A real loss does
    ///   not wait for statements: the risk kernel lowers the figure itself from its own reading of the
    ///   vault, the providers and the positions. A statement lowers it a step a simulated day.
    /// - A higher figure brings the capital back up only as far as two things that the attestor's key does
    ///   not write allow: the desk capital the vault itself holds, which the attestor contract reads and
    ///   passes here, and the last figure the admin set. Without that, a figure that fell for a day would
    ///   stay down until a person raised it through the timelock.
    function reportCapital(uint256 reported, uint256 heldInTheVault) external returns (uint256 applied) {
        if (msg.sender != RECON) revert OnlyAttestorContract();
        uint256 old = capital;
        applied = reported;
        if (reported > old) {
            if (applied > heldInTheVault) applied = heldInTheVault;
            if (applied > capitalCeiling) applied = capitalCeiling;
            if (applied < old) applied = old;
        } else {
            uint256 floor = old - (old * CAPITAL_STEP_BPS) / BPS;
            if (applied < floor) applied = floor;
        }
        capital = applied;
        emit CapitalReported(reported, old, applied);
    }

    // ------------------------------------------------------------------ loosening (admin, a timelock)

    /// @notice Sets a symbol's state. This is the only way to loosen one.
    function setState(uint256 symbolId, State state, Lock lock) external onlyAdmin {
        _setState(symbolId, _listed(symbolId), state, lock);
    }

    /// @notice Sets a limit to any value. This is the only way to raise one.
    function setLimit(Limit limit, uint256 symbolId, uint256 value) external onlyAdmin {
        emit LimitSet(limit, symbolId, _writeLimit(limit, symbolId, value), value);
        // The admin's figure is also as far as a statement can bring the capital back up.
        if (limit == Limit.Capital) capitalCeiling = value;
    }

    function unpause() external onlyAdmin {
        paused = false;
        emit Unpaused();
    }

    function setRoles(Roles calldata roles) external onlyAdmin {
        _setRoles(roles);
    }

    function setLiquidationFee(uint256 bps) external onlyAdmin {
        if (bps > BPS) revert BadSettings();
        emit LiquidationFeeSet(liquidationFeeBps, bps);
        liquidationFeeBps = bps;
    }

    /// @notice Lists a new symbol with its base price for today.
    function listSymbol(SymbolConfig calldata config, uint256 base) external onlyAdmin returns (uint256) {
        return _list(config, base);
    }

    /// @notice Changes a symbol's parameters. Its kind stays.
    function setSymbolConfig(uint256 symbolId, SymbolConfig calldata config) external onlyAdmin {
        Symbol storage symbol = _listed(symbolId);
        if (config.kind != symbol.config.kind) revert BadConfig();
        _checkConfig(config);
        symbol.config = config;
        emit SymbolConfigSet(symbolId, config);
    }

    /// @notice Sets today's band from any base price: for a listing error or an event the daily roll
    /// cannot follow.
    function resetBand(uint256 symbolId, uint256 base) external onlyAdmin {
        Symbol storage symbol = _listed(symbolId);
        _setBand(symbolId, symbol, currentDay(), base, 0, 0);
        _count(symbolId, symbol, base, base, false);
    }

    function _setState(uint256 symbolId, Symbol storage symbol, State state, Lock lock) private {
        if (lock != Lock.None && (state != State.Frozen || symbol.config.kind != Kind.Stock)) {
            revert LockNeedsFrozenStock();
        }
        symbol.state = state;
        symbol.lock = lock;
        emit StateChanged(symbolId, state, lock);
    }

    function _setRoles(Roles memory roles) private {
        bool complete = roles.riskSigner != address(0) && roles.deskSigner != address(0) && roles.attestor != address(0)
            && roles.guardian != address(0);
        // Two keys must agree on every fill, so they cannot be one key.
        if (!complete || roles.riskSigner == roles.deskSigner) revert BadRoles();
        riskSigner = roles.riskSigner;
        deskSigner = roles.deskSigner;
        attestor = roles.attestor;
        guardian = roles.guardian;
        emit RolesSet(roles.riskSigner, roles.deskSigner, roles.attestor, roles.guardian);
    }

    /// @dev Writes a limit and returns what it was.
    function _writeLimit(Limit limit, uint256 symbolId, uint256 value) private returns (uint256 old) {
        if (limit == Limit.Capital) {
            (old, capital) = (capital, value);
        } else if (limit == Limit.GlobalNotional) {
            (old, globalNotionalCap) = (globalNotionalCap, value);
        } else if (limit == Limit.PerSecondNotional) {
            (old, perSecondNotionalCap) = (perSecondNotionalCap, value);
        } else if (limit == Limit.AccountShare) {
            if (value > BPS) revert BadSettings();
            (old, maxAccountShareBps) = (maxAccountShareBps, value);
        } else if (limit == Limit.MaxInterest) {
            (old, maxInterestBps) = (maxInterestBps, value);
        } else if (limit == Limit.MinMargin) {
            old = countRules.minPositionMargin;
            countRules.minPositionMargin = value.toUint96();
        } else if (limit == Limit.SidePositions) {
            old = countRules.sidePositions;
            countRules.sidePositions = value.toUint32();
        } else {
            if (value > BPS) revert BadSettings();
            SymbolConfig storage config = _listed(symbolId).config;
            old = config.budgetBps;
            config.budgetBps = value.toUint32();
        }
    }

    function _list(SymbolConfig memory config, uint256 base) private returns (uint256 symbolId) {
        _checkConfig(config);
        symbolId = ++symbolCount;
        Symbol storage symbol = _symbols[symbolId];
        symbol.config = config;
        emit SymbolListed(symbolId, config);
        _setBand(symbolId, symbol, currentDay(), base, 0, 0);
        _count(symbolId, symbol, base, base, false);
    }

    function _checkConfig(SymbolConfig memory config) private pure {
        if (config.kind == Kind.None || config.budgetBps > BPS || config.mmBps >= BPS) revert BadConfig();
        if (config.kind == Kind.Percent && (config.bandBps == 0 || config.bandBps >= BPS || config.imBps == 0)) {
            revert BadConfig();
        }
    }

    function _listed(uint256 symbolId) private view returns (Symbol storage symbol) {
        symbol = _symbols[symbolId];
        if (symbol.config.kind == Kind.None) revert UnknownSymbol(symbolId);
    }

    // ------------------------------------------------------------------ the simulated day

    /// @inheritdoc IDeskLimits
    function currentDay() public view returns (uint256) {
        return (block.timestamp - EPOCH) / DAY_SECONDS;
    }

    /// @notice Whether the stock market's day session is on: the first three fifths of a simulated day,
    /// which hold the morning session, the lunch break and the afternoon session.
    /// @dev Outside it a stock position can only be reduced.
    function inDaySession() public view returns (bool) {
        // A position in the simulated day, not a source of randomness.
        // forge-lint: disable-next-line(weak-prng)
        return ((block.timestamp - EPOCH) % DAY_SECONDS) * 5 < DAY_SECONDS * 3;
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IDeskLimits
    function terms(uint256 symbolId) external view returns (Terms memory t) {
        Symbol storage symbol = _listed(symbolId);
        SymbolDay storage day = symbol.day;
        SymbolDay storage fx = _symbols[FX_SYMBOL].day;

        t.deskSigner = deskSigner;
        t.riskSigner = riskSigner;
        t.paused = paused;
        t.today = currentDay();
        t.daySession = inDaySession();
        t.kind = symbol.config.kind;
        t.state = symbol.state;
        t.lock = symbol.lock;
        t.isCurrencyPair = symbolId == FX_SYMBOL;
        t.bandDay = day.day;
        t.low = day.low;
        t.high = day.high;
        t.nextLow = day.nextLow;
        t.nextHigh = day.nextHigh;
        t.imBps = day.imBps;
        t.mmBps = symbol.config.mmBps;
        t.scenarioLow = day.base > day.scenarioMove ? day.base - day.scenarioMove : 0;
        t.scenarioHigh = uint256(day.base) + day.scenarioMove;
        t.scenarioBps = symbol.config.scenarioBps;
        t.budget = (capital * symbol.config.budgetBps) / BPS;
        t.accountBudget = (t.budget * maxAccountShareBps) / BPS;
        t.fxDay = fx.day;
        t.fxLow = fx.low;
        t.fxHigh = fx.high;
        t.fxFloor = fx.nextLow != 0 && fx.nextLow < fx.low ? fx.nextLow : fx.low;
        t.globalNotionalCap = globalNotionalCap;
        t.perSecondNotionalCap = perSecondNotionalCap;
        t.liquidationFeeBps = liquidationFeeBps;
        t.maxInterestBps = maxInterestBps;
        _countTerms(t, symbol, _counts[symbolId]);
    }

    /// @dev What the settlement contract counts a symbol's positions against.
    function _countTerms(Terms memory t, Symbol storage symbol, Count storage count) private view {
        CountRules memory rules = countRules;
        uint256 fxFell = fxSince;
        t.minMargin = rules.minPositionMargin;
        t.sidePositions = rules.sidePositions;
        t.countBase = count.base;
        t.countClose = count.close;
        t.countNumber = count.number > fxFell ? count.number : fxFell;
        // A loss in yen is counted at the lowest rate the risk signer has named for the pair since its roll:
        // its base of the day, tomorrow's once that is announced and lower, or a lower price by day.
        t.fxCount = _counts[FX_SYMBOL].base;
        if (symbol.config.kind != Kind.Stock) {
            t.closingBps = rules.rateClosingBps;
            t.quarterLimit = (uint256(symbol.day.high) - symbol.day.low) / 8;
            return;
        }
        t.closingBps = rules.stockClosingBps;
        t.secondBudget = (capital * rules.secondCapBps) / BPS;
        // A fall of that rate is a count that every position of every stock has to carry.
        t.sinceLong = count.sinceLong > fxFell ? count.sinceLong : fxFell;
        t.sinceShort = count.sinceShort > fxFell ? count.sinceShort : fxFell;
        t.ownSinceLong = count.sinceLong;
        t.ownSinceShort = count.sinceShort;
        t.countLow = count.base > count.move ? count.base - count.move : 0;
        t.countHigh = uint256(count.base) + count.move;
        t.disasterLow = count.disasterLow;
        t.disasterHigh = count.disasterHigh;
        t.quarterLimit = LimitTable.limit(symbol.day.base) / 4;
        // After two closes at a limit that side's limit is four times as wide today.
        t.wideUp = symbol.day.upStreak >= 2;
        t.wideDown = symbol.day.downStreak >= 2;
    }

    /// @inheritdoc IDeskLimits
    function scenarioFrom(uint256 symbolId, uint256 price, bool lowSide)
        external
        view
        returns (uint256 single, uint256 disaster)
    {
        Scenarios memory s = _scenariosFrom(price, _listed(symbolId).config.tickTable);
        return lowSide ? (s.low, s.disasterLow) : (s.high, s.disasterHigh);
    }

    /// @notice What a symbol's positions are counted against.
    function countOf(uint256 symbolId) external view returns (Count memory) {
        return _counts[symbolId];
    }

    /// @inheritdoc IDeskLimits
    function limitFrom(uint256 symbolId, uint256 base, bool lowSide, bool wide) external view returns (uint256) {
        LimitTable.TickTable table = _listed(symbolId).config.tickTable;
        (uint256 low, uint256 high) =
            wide ? LimitTable.bandExpanded(base, table, !lowSide) : LimitTable.band(base, table);
        return lowSide ? low : high;
    }

    /// @inheritdoc IDeskLimits
    /// @dev Until the day is rolled the band is still the one the statement's day closed in; after it, the
    /// roll has counted that close. A band rolled from a false close can end at a stock's true price.
    function closedAtTheLimit(uint256 symbolId, bool lowSide, uint256 mark) external view returns (bool) {
        SymbolDay storage day = _listed(symbolId).day;
        if ((lowSide ? day.downStreak : day.upStreak) != 0) return true;
        return mark != 0 && mark == (lowSide ? day.low : day.high);
    }

    /// @inheritdoc IDeskLimits
    function kindOf(uint256 symbolId) external view returns (Kind) {
        return _listed(symbolId).config.kind;
    }

    function symbolOf(uint256 symbolId) external view returns (Symbol memory) {
        return _symbols[symbolId];
    }

    /// @inheritdoc IDeskLimits
    function bandOf(uint256 symbolId) external view returns (uint256 low, uint256 high) {
        SymbolDay storage day = _symbols[symbolId].day;
        return (day.low, day.high);
    }

    /// @notice A symbol's loss budget per side, in collateral.
    function budgetOf(uint256 symbolId) external view returns (uint256) {
        return (capital * _symbols[symbolId].config.budgetBps) / BPS;
    }
}
