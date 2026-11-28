// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice What the settlement contract asks of the vault. Only the settlement contract may call these.
interface IMarginVault {
    function SETTLEMENT() external view returns (address);

    function LIMITS() external view returns (address);

    function RECON() external view returns (address);

    function WITHDRAW_DELAY() external view returns (uint256);

    /// @notice What the desk holds here to pay winning clients.
    function deskCapital() external view returns (uint256);

    /// @notice Moves `amount` of a client's free collateral into margin.
    function lock(address trader, uint256 amount) external;

    /// @notice Moves `amount` of a client's locked collateral back into free collateral, as it is: what a
    /// lock held for an order and the order's fill did not need.
    function unlock(address trader, uint256 amount) external;

    /// @notice Releases `margin` of a client's locked collateral and settles a profit or a loss against it.
    /// @param pnl The client's profit (paid by the desk) or loss (paid to the desk, up to `margin`).
    /// @param fee Taken from what is left for the client and paid to the insurance fund.
    /// @return badDebt The part of a loss that `margin` did not cover.
    /// @return fromInsurance The part of `badDebt` the insurance fund paid. The desk bears the rest.
    /// @return feePaid The fee actually taken.
    function release(address trader, uint256 margin, int256 pnl, uint256 fee)
        external
        returns (uint256 badDebt, uint256 fromInsurance, uint256 feePaid);

    /// @notice Charges a desk loss to the insurance fund as far as it reaches.
    /// @return fromInsurance What the insurance fund paid. The desk bears the rest.
    function coverBadDebt(uint256 amount) external returns (uint256 fromInsurance);

    /// @notice Takes overnight interest from a client: from free collateral first, then from margin.
    /// @return fromMargin What came out of margin. Never more than `maxFromMargin`.
    function chargeInterest(address trader, uint256 amount, uint256 maxFromMargin) external returns (uint256 fromMargin);

    /// @notice Pays a client interest out of desk capital. The desk pays what it has.
    /// @return paid What was paid. Nothing if the payment does not fit under the ceiling on what desk
    /// capital may become clients' in an hour: it is then to be sent again later.
    function payInterest(address trader, uint256 amount) external returns (uint256 paid);

    /// @notice Counts `amount` against the ceiling on what desk capital may become clients' in an hour,
    /// for a fill that is about to be hedged and may pay that much profit. Reverts past the ceiling.
    /// @return slot Names the entry, for `giveBackCredit`.
    function holdCredit(uint256 amount) external returns (uint256 slot);

    /// @notice Gives back what `holdCredit` counted and no fill paid.
    function giveBackCredit(uint256 slot, uint256 amount) external;
}
