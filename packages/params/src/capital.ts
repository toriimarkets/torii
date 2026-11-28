import { maxOf } from './math.ts'
import { pnlUsd, toUsdDown, toUsdUp } from './settlement.ts'
import type { Px } from './units.ts'

/**
 * The desk's capital, as one identity that every part of the system uses: the daily
 * statement, the budgets, the risk page.
 *
 *   capital = desk capital in the vault
 *           + what the desk's accounts with its liquidity providers are worth at the marks
 *           - what the desk owes its clients at the marks
 *
 * A client's unrealised profit is owed in full. A client's unrealised loss is owed to the
 * desk only up to the client's margin: what lies beyond is the desk's, by the first rule of
 * the product. The insurance fund is not capital. It stands in front of it.
 */

/** The desk's account with one liquidity provider. Amounts are in JPY x 1e4. */
export interface ProviderAccount {
  /** Everything realised so far, less commission and interest. */
  readonly cashPx: bigint
  readonly positions: readonly {
    /** Units. Positive is long. */
    readonly size: bigint
    /** What the open lots cost: price times size, summed. */
    readonly costPx: bigint
    readonly markPx: Px
  }[]
}

export interface ClientPosition {
  /** Units. Positive is long. */
  readonly size: bigint
  readonly entryPx: Px
  readonly margin: bigint
  readonly markPx: Px
  /** The rate the position's profit and loss converts at: for the currency pair its own mark. */
  readonly fxPx: Px
}

export interface CapitalInputs {
  /** Desk capital in the vault, in collateral. */
  readonly inVault: bigint
  readonly providers: readonly ProviderAccount[]
  readonly clients: readonly ClientPosition[]
  /** The mark of the currency pair, for the providers' accounts. */
  readonly fxPx: Px
}

export interface Capital {
  readonly total: bigint
  readonly inVault: bigint
  /** The providers' accounts at the marks, in collateral. Negative if the hedges are under water. */
  readonly atProviders: bigint
  /** Positive: the desk owes its clients. Negative: clients owe the desk, up to their margins. */
  readonly owedToClients: bigint
}

/** What an account with a provider is worth at the marks, in JPY x 1e4. */
export function providerEquityPx(account: ProviderAccount): bigint {
  let equity = account.cashPx
  for (const position of account.positions) {
    const value = (position.size < 0n ? -position.size : position.size) * position.markPx
    equity += position.size >= 0n ? value - position.costPx : position.costPx - value
  }
  return equity
}

export function capitalOf(inputs: CapitalInputs): Capital {
  const equityPx = inputs.providers.reduce((sum, account) => sum + providerEquityPx(account), 0n)
  // Against the desk either way: a credit rounds down and a debit rounds up.
  const atProviders =
    equityPx >= 0n ? toUsdDown(equityPx, inputs.fxPx) : -toUsdUp(-equityPx, inputs.fxPx)
  let owedToClients = 0n
  for (const position of inputs.clients) {
    if (position.size === 0n) continue
    const size = position.size < 0n ? -position.size : position.size
    const pnl = pnlUsd(
      position.size > 0n ? 'long' : 'short',
      size,
      position.entryPx,
      position.markPx,
      position.fxPx,
    )
    owedToClients += maxOf(pnl, -position.margin)
  }
  return {
    total: inputs.inVault + atProviders - owedToClients,
    inVault: inputs.inVault,
    atProviders,
    owedToClients,
  }
}
