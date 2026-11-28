import type { Scheduler } from '@desk/runtime'
import {
  LOCK,
  SYMBOL_STATE,
  timelockAbi,
  type DeskCalls,
  type Deployment,
  type TxOutcome,
  type TxSender,
} from '@desk/sdk'
import { keccak256, toHex, type Hex, type PublicClient } from 'viem'

/**
 * Reopening what automation closed.
 *
 * Automation only tightens. A symbol that the risk kernel closed or froze stays that way
 * until a person reopens it, with the admin key and through the timelock's delay. This is
 * that person's tool: it says what is closed and why, refuses what would only be closed
 * again, and does the rest.
 */

/** What is asked of the desk's status to decide: only what the open API shows to anybody. */
export interface StatusSeen {
  readonly services: {
    readonly engine: boolean
    readonly riskKernel: boolean
    readonly relayer: boolean
  }
  readonly symbols: readonly {
    readonly symbolId: number
    readonly name: string
    readonly state: 'open' | 'closeOnly' | 'frozen'
    readonly lock: 'up' | 'down' | null
    readonly stress: number
    readonly closedFor: string | null
  }[]
}

/** The prices the open API shows for each symbol. A price is a string there, or null. */
export interface PricesSeen {
  readonly symbols: readonly {
    readonly id: number
    readonly mark: unknown
    readonly bid: unknown
    readonly ask: unknown
  }[]
}

/** A symbol that is not open, with why, and whether it can be reopened now. */
export interface Closed {
  readonly symbolId: number
  readonly name: string
  readonly state: 'closeOnly' | 'frozen'
  /** Why it is closed, in words. */
  readonly why: string
  /** Why reopening it now would not last. Null: its cause is over. */
  readonly stillBecause: string | null
}

const FX_SYMBOL = 1

/** Every symbol that is not open, with why, and with what still stands in the way of reopening it. */
export function closedSymbols(status: StatusSeen, prices: PricesSeen): Closed[] {
  const priceOf = (symbolId: number) => prices.symbols.find((one) => one.id === symbolId)
  const { services } = status
  const down = !services.riskKernel
    ? 'the risk kernel is not running'
    : !services.relayer
      ? 'the relayer is not running'
      : !services.engine
        ? 'the engine is not running'
        : null
  const noRate = priceOf(FX_SYMBOL)?.mark == null
  const closed: Closed[] = []
  for (const symbol of status.symbols) {
    if (symbol.state === 'open') continue
    const price = priceOf(symbol.symbolId)
    const why = symbol.lock
      ? `locked at its ${symbol.lock === 'up' ? 'upper' : 'lower'} limit`
      : (symbol.closedFor ?? 'closed by the guardian or the risk signer')
    let stillBecause = down
    if (stillBecause === null && symbol.lock && symbol.stress >= 3) {
      stillBecause = 'it still sits at its limit with nobody on the other side'
    }
    if (stillBecause === null && noRate) {
      stillBecause = 'no rate is shown for the currency pair, which everything converts at'
    }
    if (stillBecause === null && price?.mark == null) stillBecause = 'no price is shown for it'
    if (
      stillBecause === null &&
      symbol.closedFor === 'no hedge channel' &&
      price?.bid == null &&
      price?.ask == null
    ) {
      stillBecause = 'no liquidity provider shows a price to hedge it at'
    }
    closed.push({
      symbolId: symbol.symbolId,
      name: symbol.name,
      state: symbol.state,
      why,
      stillBecause,
    })
  }
  return closed
}

export interface ReopenOptions {
  readonly client: PublicClient
  /** Sends with the admin key, which proposes to the timelock and executes on it. */
  readonly admin: TxSender
  readonly calls: DeskCalls
  readonly deployment: Deployment
  readonly scheduler: Scheduler
  readonly symbolIds: readonly number[]
  /** Called when the changes are scheduled, with how long the timelock makes everybody wait. */
  readonly onScheduled?: (delaySeconds: bigint, scheduled: readonly TxOutcome[]) => void
}

/**
 * Reopens symbols: every change is scheduled on the timelock, the delay is waited out once,
 * and every change is executed.
 */
export async function reopenSymbols(options: ReopenOptions): Promise<{
  readonly operations: {
    readonly symbolId: number
    readonly scheduled: TxOutcome
    readonly executed: TxOutcome
  }[]
  readonly delaySeconds: bigint
}> {
  const { client, admin, calls, deployment, scheduler } = options
  const { timelock, limits } = deployment.contracts
  const delaySeconds = await client.readContract({
    address: timelock,
    abi: timelockAbi,
    functionName: 'getMinDelay',
  })
  const pending: { symbolId: number; data: Hex; salt: Hex; scheduled: TxOutcome }[] = []
  for (const [index, symbolId] of options.symbolIds.entries()) {
    const data = calls.setStateData(BigInt(symbolId), SYMBOL_STATE.open, LOCK.none)
    // No two operations of the timelock may be the same: the moment and the place in the list make each one its own.
    const salt = keccak256(toHex(`reopen ${scheduler.now()} ${index} ${symbolId}`))
    const scheduled = await admin.sendAndWait(
      calls.timelockSchedule(limits, data, salt, delaySeconds),
    )
    pending.push({ symbolId, data, salt, scheduled })
  }
  options.onScheduled?.(
    delaySeconds,
    pending.map((one) => one.scheduled),
  )
  await scheduler.sleep(Number(delaySeconds) * 1_000 + 2_000)
  const operations: { symbolId: number; scheduled: TxOutcome; executed: TxOutcome }[] = []
  for (const { symbolId, data, salt, scheduled } of pending) {
    const executed = await admin.sendAndWait(calls.timelockExecute(limits, data, salt))
    operations.push({ symbolId, scheduled, executed })
  }
  return { operations, delaySeconds }
}
