import { secp256k1 } from '@noble/curves/secp256k1'
import type { Address, Hex } from 'viem'
import { publicKeyToAddress } from 'viem/accounts'

/**
 * The address whose key signed a digest.
 *
 * It answers at once. The client library's own function for this loads its curve code when
 * it is called and waits for that, so two checks that run side by side could finish in
 * either order, and a run in virtual time would not be repeatable. A service that takes its
 * time from a scheduler has no business waiting for anything the scheduler does not know.
 *
 * It takes exactly the signatures the contracts take, and no other: the contracts' library
 * refuses a recovery byte other than 27 or 28 and an `s` in the upper half of the curve's
 * order. A service that read more forms than the contract would check an order, hedge it,
 * and then see the contract refuse it.
 *
 * @param signature 65 bytes: r, s and the recovery byte, 27 or 28.
 * @throws {RangeError} If the signature has another length, another recovery byte or a high `s`.
 * @throws If no key can be recovered from it.
 */
export function signerOf(digest: Hex, signature: Hex): Address {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new RangeError('a signature is 65 bytes')
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(digest)) throw new RangeError('a digest is 32 bytes')
  const v = Number.parseInt(signature.slice(130), 16)
  if (v !== 27 && v !== 28) throw new RangeError('the recovery byte of a signature is 27 or 28')
  const parsed = secp256k1.Signature.fromCompact(signature.slice(2, 130))
  if (parsed.hasHighS()) throw new RangeError('the s of a signature is in the lower half')
  const key = parsed.addRecoveryBit(v - 27).recoverPublicKey(digest.slice(2))
  return publicKeyToAddress(`0x${key.toHex(false)}`)
}
