/**
 * What stands between a visitor and an order, in the order it is dealt with, each on the ticket's one button: a wallet
 * to connect, the network to switch to, test USDC to take, and a trading session to start. No panel walks a visitor
 * through them: the button says the next one, and does it.
 *
 * `start` is the session, and before an account's first position its declaration, which the session's key signs: one
 * signature of the wallet's for both. Null: nothing stands in the way, and the button places the order.
 */
export type Step = 'connect' | 'network' | 'collateral' | 'start' | null

/** What the page knows of the visitor that decides the step. */
export interface Standing {
  readonly connected: boolean
  /** The network the wallet stands on, if it says. */
  readonly walletChainId: number | undefined
  /** The network the desk's contracts are on. */
  readonly deskChainId: number
  /** Whether the account holds collateral in the vault, free or as margin. */
  readonly funded: boolean
  /** Whether this tab holds a session key of the account's. */
  readonly session: boolean
  /** Whether the account must still declare before its first position. */
  readonly declares: boolean
}

export function stepOf(standing: Standing): Step {
  if (!standing.connected) return 'connect'
  if (standing.walletChainId !== undefined && standing.walletChainId !== standing.deskChainId) {
    return 'network'
  }
  if (!standing.funded) return 'collateral'
  if (!standing.session || standing.declares) return 'start'
  return null
}

/**
 * What test USDC can be brought into the account: the faucet's grant, while the address has not had it; then a deposit of
 * what the wallet holds, while it holds some; then nothing, since the faucet pays each address once. Undefined while the
 * account is not read: nothing is offered then.
 */
export type Offer = 'get' | 'deposit' | null

export function offerOf(
  account: { readonly faucetClaimed: boolean; readonly wallet: string } | undefined,
): Offer {
  if (!account) return null
  if (!account.faucetClaimed) return 'get'
  return BigInt(account.wallet) > 0n ? 'deposit' : null
}

/** The one line on the faucet: what it gives, and that it gives it once. */
export function onceLine(faucetAmount: string): string {
  return `Each address gets ${faucetAmount} test USDC once.`
}

/** The names of the networks the page signs on, as a button says them. */
const NETWORKS: Readonly<Record<number, string>> = {
  84_532: 'Base Sepolia',
  31_337: 'the local chain',
}

/** What the ticket's button says for a step: for the collateral, "Deposit" once the faucet's grant was had. */
export function stepAction(
  step: Exclude<Step, null>,
  deskChainId: number,
  offer: Offer = 'get',
): string {
  switch (step) {
    case 'connect':
      return 'Connect wallet'
    case 'network':
      return `Switch to ${NETWORKS[deskChainId] ?? 'the desk’s network'}`
    case 'collateral':
      return offer === 'deposit' ? 'Deposit' : 'Get test USDC'
    case 'start':
      return 'Start trading session'
  }
}

/** The one line under "Start trading session": what the session's one signature allows. */
export function startNote(declares: boolean): string {
  return declares
    ? 'Your wallet signs once, for a key that lives in this tab for an hour and may place orders of up to 250,000 each. The key then signs your declaration, which the desk keeps with your wallet address and the time.'
    : 'Your wallet signs once, for a key that lives in this tab for an hour and may place orders of up to 250,000 each.'
}
