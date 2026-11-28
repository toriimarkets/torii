import { STARTING_VALUES } from '@desk/params'
import type { Logger, Scheduler, Slot } from '@desk/runtime'
import { multicall3Abi, type Address, type PublicClient } from 'viem'
import { GAS_OF } from './calls.ts'
import { MULTICALL3_ADDRESS } from './chain.ts'
import { DEFAULT_GAS } from './sender.ts'

/** The keys that send transactions. */
export const SENDING_ROLES = ['relayer', 'riskSigner', 'attestor', 'guardian', 'admin'] as const
export type SendingRole = (typeof SENDING_ROLES)[number]

/**
 * What a sending key must hold for the node to take its dearest transaction when gas costs the most
 * the desk pays. A node takes a transaction only from a key that holds its whole gas limit at the
 * fee it offers, so a key with less cannot act on the day it matters.
 *
 * The relayer's dearest is a forced action, the risk signer's the day's roll of every symbol, the
 * guardian's a pause: these may pay the higher cap. The attestor's is a statement and the admin's
 * an operation of the timelock, at the ordinary cap.
 * @param symbols How many symbols the desk carries.
 */
export function atTheCapWei(role: SendingRole, symbols: number): bigint {
  const { ordinary, urgent } = STARTING_VALUES.feeCapWei
  switch (role) {
    case 'relayer':
      return GAS_OF.fill * urgent
    case 'riskSigner':
      return GAS_OF.rollDay(symbols) * urgent
    case 'guardian':
      return DEFAULT_GAS * urgent
    case 'attestor':
      return GAS_OF.attest(symbols) * ordinary
    case 'admin':
      return DEFAULT_GAS * ordinary
  }
}

/** A key that sends transactions, and so must hold test ETH. */
export interface GasAccount {
  readonly role: string
  readonly address: Address
  /** What the key must hold at the least, whatever it spends: see `atTheCapWei`. */
  readonly atTheCapWei: bigint
}

export interface GasReading extends GasAccount {
  readonly balanceWei: bigint
  /** What left the key in the last day: every fall of its balance that the watch saw. */
  readonly spentLastDayWei: bigint
  /** Since when the watch has looked at this key, in Unix milliseconds. A day of spending is known a day later. */
  readonly sinceMs: number
  /** Under this the key is low: three times what it spent in the last day, and never less than `atTheCapWei`. */
  readonly floorWei: bigint
  readonly low: boolean
}

/** What the watch keeps of one key through a restart. */
interface KeptKey {
  readonly balanceWei: bigint
  readonly sinceMs: number
  /** What fell in each hour of the last day: the hour since 1970, and the sum of the falls in it. */
  readonly hours: readonly (readonly [hour: number, spentWei: bigint])[]
}

/** What the watch keeps: each key by its address in lower case. */
export type GasKept = Readonly<Record<string, KeptKey>>

export interface GasWatchOptions {
  readonly client: PublicClient
  readonly accounts: readonly GasAccount[]
  readonly scheduler: Scheduler
  readonly logger: Logger
  /** Where the falls of each balance are kept, so that a restart does not forget what a key spends. */
  readonly kept?: Slot<GasKept>
}

/** The contract that aggregates reads: it answers for every key's balance at once. */
const AGGREGATOR: Address = MULTICALL3_ADDRESS
const HOUR_MS = 3_600_000
const HOURS_A_DAY = 24
/** A key is low with less than this many days of its own spending. */
const DAYS_LEFT = 3n

/**
 * Watches the test ETH of every key that sends transactions and warns when one runs low.
 *
 * A guardian without gas cannot pause, a risk signer without gas cannot roll the day, and
 * an attestor without gas lets the escape hatch open. So a low balance is an operator's
 * alarm long before it is an outage: a key is low while it still holds three days of what
 * it spends, and while it can still pay for its dearest transaction at the cap of its fee.
 *
 * What a key spends is read off its balance: every fall between two looks is spending, and
 * a rise is somebody sending it test ETH. That counts the whole of what a transaction
 * costs, with what the network charges for its data, and it needs nothing of the service
 * that holds the key.
 *
 * It reads the network's base fee with the balances, so that the operator hears when gas
 * costs more than the desk's keys may pay.
 */
export class GasWatch {
  readonly #o: GasWatchOptions
  #latest: GasReading[] = []
  #baseFeeWei: bigint | null = null
  #kept: Record<string, KeptKey>

  constructor(options: GasWatchOptions) {
    this.#o = options
    this.#kept = { ...options.kept?.read() }
  }

  /** The balances as last read. */
  get latest(): readonly GasReading[] {
    return this.#latest
  }

  /** The base fee of the next block as last read, in wei for a unit of gas. Null before the first reading. */
  get baseFeeWei(): bigint | null {
    return this.#baseFeeWei
  }

  /** Reads every balance and the base fee once, and warns about each key under its floor. */
  async check(): Promise<readonly GasReading[]> {
    const { client, accounts, scheduler, logger, kept } = this.#o
    // Two requests, however many keys: the base fee, and every balance through the contract that
    // aggregates reads, all of one block.
    const [history, balances] = await Promise.all([
      client.getFeeHistory({ blockCount: 1, rewardPercentiles: [] }),
      client.multicall({
        allowFailure: false,
        multicallAddress: AGGREGATOR,
        contracts: accounts.map((account) => ({
          address: AGGREGATOR,
          abi: multicall3Abi,
          functionName: 'getEthBalance',
          args: [account.address],
        })),
      }) as Promise<bigint[]>,
    ])
    this.#baseFeeWei = history.baseFeePerGas[history.baseFeePerGas.length - 1] ?? null
    const now = scheduler.now()
    const hour = Math.floor(now / HOUR_MS)
    const readings: GasReading[] = []
    for (const [index, account] of accounts.entries()) {
      const balanceWei = balances[index] ?? 0n
      const key = account.address.toLowerCase()
      const before = this.#kept[key]
      const fell = before && before.balanceWei > balanceWei ? before.balanceWei - balanceWei : 0n
      const hours = new Map(
        (before?.hours ?? []).filter(([one]) => one > hour - HOURS_A_DAY && one <= hour),
      )
      if (fell > 0n) hours.set(hour, (hours.get(hour) ?? 0n) + fell)
      const sinceMs = before?.sinceMs ?? now
      this.#kept[key] = { balanceWei, sinceMs, hours: [...hours] }
      let spentLastDayWei = 0n
      for (const spent of hours.values()) spentLastDayWei += spent
      const days = spentLastDayWei * DAYS_LEFT
      const floorWei = days > account.atTheCapWei ? days : account.atTheCapWei
      const low = balanceWei < floorWei
      if (low) {
        logger.warn('a sending key is low on gas', {
          role: account.role,
          address: account.address,
          balanceWei,
          floorWei,
          spentLastDayWei,
        })
      }
      readings.push({ ...account, balanceWei, spentLastDayWei, sinceMs, floorWei, low })
    }
    kept?.write(this.#kept)
    this.#latest = readings
    return readings
  }

  /** Checks now and then every `everyMs`. Returns a function that stops it. */
  start(everyMs: number): () => void {
    const { scheduler, logger } = this.#o
    let stopped = false
    const tick = (): void => {
      if (stopped) return
      scheduler.spawn(async () => {
        try {
          await this.check()
        } catch (error) {
          // A read that failed says nothing about the balances. The next look asks again.
          logger.warn('the balances of the sending keys could not be read', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })
      scheduler.setTimeout(tick, everyMs)
    }
    tick()
    return () => {
      stopped = true
    }
  }
}
