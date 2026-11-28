import {
  encodeAbiParameters,
  hashTypedData,
  keccak256,
  type Address,
  type Hex,
  type TypedDataDomain,
} from 'viem'
import type {
  CloseRequest,
  Fill,
  Forced,
  InterestItem,
  MarginAdd,
  Order,
  OrderLock,
  Permit,
  Quote,
  Session,
  SessionRevoke,
  Withdraw,
} from './types.ts'

/**
 * The EIP-712 typed data of the protocol.
 *
 * Three contracts check signatures, each under its own domain: the settlement contract
 * (orders, fills, sessions, margin requests, forced instructions, interest), the vault
 * (withdrawal requests) and the collateral token (permits). The settlement contract and
 * the vault share the product name clients see when they sign.
 *
 * Every type here is written out as the contracts hash it. A test checks each hash
 * against the contract's own.
 */

export const ORDER_TYPES = {
  Order: [
    { name: 'trader', type: 'address' },
    { name: 'symbolId', type: 'uint256' },
    { name: 'isBuy', type: 'bool' },
    { name: 'size', type: 'uint256' },
    { name: 'worstPrice', type: 'uint256' },
    { name: 'marginBps', type: 'uint256' },
    { name: 'reduceOnly', type: 'bool' },
    { name: 'expiry', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'originId', type: 'bytes32' },
  ],
} as const

/**
 * A quote is signed under the settlement contract's domain, so that it names the desk it
 * came from. No contract reads it: whoever holds one checks the signature against the desk
 * signer that the limits contract names.
 */
export const QUOTE_TYPES = {
  Quote: [
    { name: 'symbolId', type: 'uint256' },
    { name: 'size', type: 'uint256' },
    { name: 'bid', type: 'uint256' },
    { name: 'ask', type: 'uint256' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'quoteId', type: 'uint256' },
  ],
} as const

export const FILL_TYPES = {
  Fill: [
    { name: 'orderHash', type: 'bytes32' },
    { name: 'price', type: 'uint256' },
    { name: 'size', type: 'uint256' },
    { name: 'fxRate', type: 'uint256' },
    { name: 'path', type: 'uint8' },
    { name: 'hedgeRef', type: 'bytes32' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

export const ORDER_LOCK_TYPES = {
  OrderLock: [
    { name: 'orderHash', type: 'bytes32' },
    { name: 'size', type: 'uint256' },
    { name: 'price', type: 'uint256' },
    { name: 'fxRate', type: 'uint256' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

export const LOCK_RELEASE_TYPES = {
  LockRelease: [{ name: 'lockHash', type: 'bytes32' }],
} as const

export const SESSION_TYPES = {
  Session: [
    { name: 'trader', type: 'address' },
    { name: 'key', type: 'address' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'maxNotionalPerOrder', type: 'uint256' },
  ],
} as const

export const SESSION_REVOKE_TYPES = {
  SessionRevoke: [
    { name: 'trader', type: 'address' },
    { name: 'key', type: 'address' },
  ],
} as const

export const MARGIN_ADD_TYPES = {
  MarginAdd: [
    { name: 'trader', type: 'address' },
    { name: 'symbolId', type: 'uint256' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

export const CLOSE_REQUEST_TYPES = {
  CloseRequest: [
    { name: 'trader', type: 'address' },
    { name: 'symbolId', type: 'uint256' },
    { name: 'close', type: 'bool' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

export const FORCED_TYPES = {
  Forced: [
    { name: 'action', type: 'uint8' },
    { name: 'account', type: 'address' },
    { name: 'symbolId', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const

export const INTEREST_TYPES = {
  Interest: [
    { name: 'day', type: 'uint256' },
    { name: 'itemsHash', type: 'bytes32' },
  ],
} as const

export const WITHDRAW_TYPES = {
  Withdraw: [
    { name: 'trader', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

export const PERMIT_TYPES = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

/** The name the collateral token signs permits under. It is fixed in the contract. */
export const COLLATERAL_NAME = 'Test USD Collateral'

/** The three signing domains of one deployment. */
export interface Domains {
  readonly settlement: TypedDataDomain
  readonly vault: TypedDataDomain
  readonly collateral: TypedDataDomain
}

/**
 * @param name The product name the contracts were deployed with. Clients see it when they sign.
 */
export function domainsOf(deployment: {
  readonly chainId: number
  readonly name: string
  readonly contracts: {
    readonly settlement: Address
    readonly vault: Address
    readonly collateral: Address
  }
}): Domains {
  const { chainId, name, contracts } = deployment
  return {
    settlement: { name, version: '1', chainId, verifyingContract: contracts.settlement },
    vault: { name, version: '1', chainId, verifyingContract: contracts.vault },
    collateral: {
      name: COLLATERAL_NAME,
      version: '1',
      chainId,
      verifyingContract: contracts.collateral,
    },
  }
}

export function hashOrder(domain: TypedDataDomain, order: Order): Hex {
  return hashTypedData({ domain, types: ORDER_TYPES, primaryType: 'Order', message: order })
}

export function hashQuote(domain: TypedDataDomain, quote: Quote): Hex {
  return hashTypedData({ domain, types: QUOTE_TYPES, primaryType: 'Quote', message: quote })
}

export function hashFill(domain: TypedDataDomain, fill: Fill): Hex {
  return hashTypedData({ domain, types: FILL_TYPES, primaryType: 'Fill', message: fill })
}

/** The hash of a lock, as the desk signer and the risk signer sign it. A release names it. */
export function hashOrderLock(domain: TypedDataDomain, lock: OrderLock): Hex {
  return hashTypedData({
    domain,
    types: ORDER_LOCK_TYPES,
    primaryType: 'OrderLock',
    message: lock,
  })
}

/** What the desk signer signs to end a lock before its time is over: its hedge did not trade. */
export function hashLockRelease(domain: TypedDataDomain, lockHash: Hex): Hex {
  return hashTypedData({
    domain,
    types: LOCK_RELEASE_TYPES,
    primaryType: 'LockRelease',
    message: { lockHash },
  })
}

export function hashSession(domain: TypedDataDomain, session: Session): Hex {
  return hashTypedData({ domain, types: SESSION_TYPES, primaryType: 'Session', message: session })
}

export function hashSessionRevoke(domain: TypedDataDomain, revocation: SessionRevoke): Hex {
  return hashTypedData({
    domain,
    types: SESSION_REVOKE_TYPES,
    primaryType: 'SessionRevoke',
    message: revocation,
  })
}

export function hashMarginAdd(domain: TypedDataDomain, request: MarginAdd): Hex {
  return hashTypedData({
    domain,
    types: MARGIN_ADD_TYPES,
    primaryType: 'MarginAdd',
    message: request,
  })
}

export function hashCloseRequest(domain: TypedDataDomain, request: CloseRequest): Hex {
  return hashTypedData({
    domain,
    types: CLOSE_REQUEST_TYPES,
    primaryType: 'CloseRequest',
    message: request,
  })
}

/** The order hash a forced fill must carry. */
export function hashForced(domain: TypedDataDomain, forced: Forced): Hex {
  return hashTypedData({ domain, types: FORCED_TYPES, primaryType: 'Forced', message: forced })
}

/** The hash of an interest batch's items, as the contract computes it: `keccak256(abi.encode(items))`. */
export function hashInterestItems(items: readonly InterestItem[]): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        {
          type: 'tuple[]',
          components: [
            { name: 'account', type: 'address' },
            { name: 'symbolId', type: 'uint256' },
            { name: 'amount', type: 'int256' },
          ],
        },
      ],
      [items],
    ),
  )
}

export function hashInterest(
  domain: TypedDataDomain,
  day: bigint,
  items: readonly InterestItem[],
): Hex {
  return hashTypedData({
    domain,
    types: INTEREST_TYPES,
    primaryType: 'Interest',
    message: { day, itemsHash: hashInterestItems(items) },
  })
}

/** @param domain The vault's domain, not the settlement contract's. */
export function hashWithdraw(domain: TypedDataDomain, request: Withdraw): Hex {
  return hashTypedData({ domain, types: WITHDRAW_TYPES, primaryType: 'Withdraw', message: request })
}

/** @param domain The collateral token's domain. */
export function hashPermit(domain: TypedDataDomain, permit: Permit): Hex {
  return hashTypedData({ domain, types: PERMIT_TYPES, primaryType: 'Permit', message: permit })
}

/** A key that can sign a 32-byte hash, such as viem's account for a private key. */
export interface HashSigner {
  readonly address: Address
  readonly sign: (parameters: { hash: Hex }) => Promise<Hex>
}

/**
 * Signs a hash that one of the functions above produced. The hash already carries the
 * domain, so this is a plain signature over 32 bytes.
 */
export function signHash(signer: HashSigner, hash: Hex): Promise<Hex> {
  return signer.sign({ hash })
}
