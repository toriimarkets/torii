import { BaseError, decodeErrorResult, type Abi, type Hex } from 'viem'
import {
  collateralAbi,
  limitsAbi,
  reconAbi,
  settlementAbi,
  timelockAbi,
  vaultAbi,
} from './abis.generated.ts'

/** Every custom error of the contracts, in one ABI, so that any revert can be named. */
export const errorsAbi = [
  ...settlementAbi,
  ...limitsAbi,
  ...vaultAbi,
  ...reconAbi,
  ...collateralAbi,
  ...timelockAbi,
].filter((item) => item.type === 'error') as Abi

/** The bytes a call reverted with, found anywhere in the error a client threw. */
export function revertDataOf(error: unknown): Hex | undefined {
  if (!(error instanceof BaseError)) return undefined
  const found = error.walk((cause) => typeof (cause as { data?: unknown }).data === 'string') as {
    data?: Hex
  } | null
  return found?.data
}

/** A contract's refusal, as a name and its arguments. */
export interface ContractRefusal {
  readonly name: string
  readonly args: readonly unknown[]
}

/** Names the custom error in revert data. Undefined if it is none of the contracts' errors. */
export function decodeRefusal(data: Hex | undefined): ContractRefusal | undefined {
  if (!data || data === '0x') return undefined
  try {
    const decoded = decodeErrorResult({ abi: errorsAbi, data })
    return { name: decoded.errorName, args: decoded.args ?? [] }
  } catch {
    return undefined
  }
}

/** The custom error a failed call reverted with, as text such as `BudgetFull(60000000000, 61482255293)`. */
export function refusalText(error: unknown): string {
  const refusal = decodeRefusal(revertDataOf(error))
  if (refusal) return `${refusal.name}(${refusal.args.map(String).join(', ')})`
  return error instanceof BaseError ? error.shortMessage : String(error)
}
