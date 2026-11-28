// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title Signers
/// @notice Whether a client signed: a key's signature is recovered, and a contract is asked, as ERC-1271
/// has it, with a fixed amount of gas.
/// @dev A client's request reaches the chain in a transaction that the desk's relayer pays for. Asked with
/// all the gas of that transaction, a signer that is a contract can burn whatever the relayer gave. And it
/// can tell a trial call from the transaction by the gas it is handed, say yes in the trial and no in the
/// block, and have the relayer pay for a transaction that reverts.
///
/// So the contract is always asked with exactly `SIGNER_GAS`: the call is refused beforehand if the
/// transaction could not hand over that much, and no more is ever handed over. What the signer sees of
/// gas is the same in every call.
library Signers {
    /// @notice The gas a signer that is a contract gets to answer. A smart account that checks a few
    /// owners' signatures or a passkey needs a fraction of it.
    uint256 internal constant SIGNER_GAS = 150_000;

    /// @notice The transaction has too little gas left to ask a signer that is a contract.
    error TooLittleGasForTheSigner();

    function signedBy(address signer, bytes32 digest, bytes calldata signature) internal view returns (bool) {
        if (signer.code.length == 0) {
            (address recovered, ECDSA.RecoverError problem,) = ECDSA.tryRecoverCalldata(digest, signature);
            return problem == ECDSA.RecoverError.NoError && recovered == signer;
        }
        // A call can pass on all but a sixty-fourth of the gas that is left. With less than this the signer
        // would get less than its amount, without anybody being told.
        if (gasleft() < SIGNER_GAS + SIGNER_GAS / 32) revert TooLittleGasForTheSigner();
        bytes memory question = abi.encodeCall(IERC1271.isValidSignature, (digest, signature));
        bool answered;
        bytes32 answer;
        assembly ("memory-safe") {
            answered := staticcall(SIGNER_GAS, signer, add(question, 0x20), mload(question), 0x00, 0x20)
            answered := and(answered, gt(returndatasize(), 0x1f))
            answer := mload(0x00)
        }
        return answered && answer == bytes32(IERC1271.isValidSignature.selector);
    }
}
