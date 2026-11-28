// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Kind, Terms} from "../DeskTypes.sol";

/// @notice What the other contracts read from, and ask of, the limits contract.
interface IDeskLimits {
    function RECON() external view returns (address);

    /// @notice Unix time at which simulated day 0 began, and the seconds one simulated day takes.
    function EPOCH() external view returns (uint256);

    function DAY_SECONDS() external view returns (uint256);

    /// @notice The lower limit, or the upper, that the exchange's table gives a stock from `base`: four times as
    /// wide on that side if `wide`, as after two closes at that limit in a row.
    /// @dev What a position is held to that leaves through the escape hatch from a stock that closed locked
    /// against it, from the attestor's last mark: such a stock has not traded at its mark. No band and no roll
    /// of the risk signer's is asked.
    function limitFrom(uint256 symbolId, uint256 base, bool lowSide, bool wide) external view returns (uint256);

    /// @notice Whether the risk signer's roll counted a close at a limit, or `mark` is a limit price of the
    /// band of the moment. Both are the risk signer's word: the escape hatch does not ask this, and takes the
    /// far end of a band only where the attestor's statement says that the stock closed locked there.
    function closedAtTheLimit(uint256 symbolId, bool lowSide, uint256 mark) external view returns (bool);

    /// @notice What kind of symbol it is: a currency pair, an index, or a stock.
    function kindOf(uint256 symbolId) external view returns (Kind);

    function paused() external view returns (bool);

    function riskSigner() external view returns (address);

    function deskSigner() external view returns (address);

    function attestor() external view returns (address);

    function maxInterestBps() external view returns (uint256);

    function symbolCount() external view returns (uint256);

    function currentDay() external view returns (uint256);

    /// @notice The band a symbol trades in today.
    function bandOf(uint256 symbolId) external view returns (uint256 low, uint256 high);

    /// @notice The prices of a stock's two scenarios on one side, if both started from `price`.
    /// @dev A fill is counted against the worse of these and of the prices its side was last counted
    /// against. The exchange's limits step with the price, so this is not the count's prices moved by the
    /// distance between the two bases.
    /// @param lowSide True for the prices below `price`, which a long loses at.
    /// @return single The price of the single-symbol scenario.
    /// @return disaster The price of the disaster scenario.
    function scenarioFrom(uint256 symbolId, uint256 price, bool lowSide)
        external
        view
        returns (uint256 single, uint256 disaster);

    /// @notice The terms a fill in this symbol is judged by. Reverts for a symbol that is not listed.
    function terms(uint256 symbolId) external view returns (Terms memory);

    /// @notice Takes the capital an attestation reports. Only the attestor contract may call it.
    /// @param reported The attestor's figure.
    /// @param heldInTheVault The desk capital the vault itself holds, as the attestor contract read it.
    /// @return applied The capital behind the budgets from now on: the reported figure if it is lower, and
    /// otherwise no more than the vault holds and no more than the admin last set.
    function reportCapital(uint256 reported, uint256 heldInTheVault) external returns (uint256 applied);
}
