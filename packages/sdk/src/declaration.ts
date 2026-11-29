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
