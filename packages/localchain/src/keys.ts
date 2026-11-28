import { keccak256, toHex, type Hex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'

/**
 * Keys for a local chain. Each is derived from its label, so every run has the same
 * addresses. They are public by construction and are refused everywhere but on a local
 * chain: nothing here may ever be funded on a real network.
 */
export function localKey(label: string): Hex {
  return keccak256(toHex(`desk local chain key: ${label}`))
}

export function localAccount(label: string): PrivateKeyAccount {
  return privateKeyToAccount(localKey(label))
}

export const OPERATOR_LABELS = [
  'deployer',
  'admin',
  'riskSigner',
  'deskSigner',
  'attestor',
  'guardian',
  'relayer',
] as const
export type OperatorLabel = (typeof OPERATOR_LABELS)[number]

/** The operator keys of a local deployment. */
export function localOperators(): Record<OperatorLabel, PrivateKeyAccount> {
  return Object.fromEntries(OPERATOR_LABELS.map((label) => [label, localAccount(label)])) as Record<
    OperatorLabel,
    PrivateKeyAccount
  >
}
