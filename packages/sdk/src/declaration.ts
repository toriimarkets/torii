import { APP_NAME } from '@desk/params'
import { getAddress, hashMessage, type Address, type Hex } from 'viem'

/**
 * What the owner of an account declares before the account's first opening. The open API takes no opening of
 * an account that has not, and none from a network address in the United States.
 */
export const DECLARATION = 'I am not a U.S. person and I am not in the United States.'

/**
 * The message a key of the account signs for the declaration, as a personal message (EIP-191): the account's
 * own key, or a session key of it that the desk knows. It names the account and the chain, so that it says
 * nothing of another account, and it is no order: an order is typed data, signed under the settlement
 * contract's domain, and no contract is ever shown this.
 */
export function declarationText(account: Address, chainId: number): string {
  return [
    `${APP_NAME}, a testnet simulation`,
    DECLARATION,
    `Account: ${getAddress(account)}`,
    `Chain: ${String(chainId)}`,
  ].join('\n')
}

/** What a key signs for the declaration of an account: the digest of the personal message. */
export function declarationDigest(account: Address, chainId: number): Hex {
  return hashMessage(declarationText(account, chainId))
}

/**
 * The message a key of the account signs to take back a position's take profit and stop loss, as a personal message
 * (EIP-191): the account's own key, or a session key of it that the desk knows. It names the close request that the
 * levels hold by its nonce, so that it takes back those levels and none set later, and it is no order and no request
 * to close: no contract is ever shown it.
 */
export function levelsTakenBackText(
  account: Address,
  symbolId: bigint,
  nonce: bigint,
  chainId: number,
): string {
  return [
    `${APP_NAME}, a testnet simulation`,
    'Take back the take profit and the stop loss of a position.',
    `Account: ${getAddress(account)}`,
    `Symbol: ${String(symbolId)}`,
    `Close request: ${String(nonce)}`,
    `Chain: ${String(chainId)}`,
  ].join('\n')
}

/** What a key signs to take back a position's levels: the digest of the personal message. */
export function levelsTakenBackDigest(
  account: Address,
  symbolId: bigint,
  nonce: bigint,
  chainId: number,
): Hex {
  return hashMessage(levelsTakenBackText(account, symbolId, nonce, chainId))
}
