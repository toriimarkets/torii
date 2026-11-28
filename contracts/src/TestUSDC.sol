// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title TestUSDC
/// @notice The test collateral of the simulation, with the symbol tUSDC. It has no value.
/// @dev Supply comes from two places only: a fixed amount minted to the treasury at deployment, and the
/// faucet, which gives each address a fixed amount once. Nothing else can mint.
contract TestUSDC is ERC20, ERC20Permit, AccessControl {
    /// @notice May run the faucet.
    bytes32 public constant FAUCET_ROLE = keccak256("FAUCET_ROLE");
    /// @notice What the faucet gives an address, once: 5,000 tokens.
    uint256 public constant FAUCET_AMOUNT = 5_000e6;

    /// @notice Whether the faucet has already paid this address.
    mapping(address account => bool) public claimed;

    event FaucetClaimed(address indexed account);

    /// @notice The faucet pays an address only once.
    error AlreadyClaimed(address account);
    error ZeroAddress();

    /// @param admin May grant and revoke the faucet role.
    /// @param faucetOperator Runs the faucet from the start.
    /// @param treasury Receives the fixed supply that funds the desk's own accounts.
    constructor(address admin, address faucetOperator, address treasury, uint256 treasurySupply)
        ERC20("Test USD Collateral", "tUSDC")
        ERC20Permit("Test USD Collateral")
    {
        if (admin == address(0) || faucetOperator == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(FAUCET_ROLE, faucetOperator);
        _mint(treasury, treasurySupply);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Mints the faucet amount to `to`. An address is paid once, whoever asks.
    function faucet(address to) external onlyRole(FAUCET_ROLE) {
        if (claimed[to]) revert AlreadyClaimed(to);
        claimed[to] = true;
        _mint(to, FAUCET_AMOUNT);
        emit FaucetClaimed(to);
    }
}
