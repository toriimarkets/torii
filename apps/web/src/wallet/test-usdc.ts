import { useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import type { Address } from 'viem'
import { useAccountView } from '../api/hooks.ts'
import type { AccountView, ConfigView, Wire } from '../types.ts'
import { Plain, problemOf } from './problems.ts'
import { depositAll, takeFaucet } from './session.ts'
import { useWallet } from './wallet.tsx'

/** What getting test USDC needs of the desk and the wallet: the faucet, a fresh read of the account, a deposit. */
export interface TestUsdcDeps {
  readonly faucet: (trader: Address) => Promise<unknown>
  readonly account: () => Promise<Wire<AccountView> | undefined>
  /** Deposits what the wallet holds, with one permit the wallet signs. */
  readonly deposit: (amount: bigint, permitNonce: bigint) => Promise<unknown>
}

/** What a visitor is told whose address has had the faucet's grant and whose wallet holds none of it. */
export const PAID_ONCE = 'This address has had its test USDC: the faucet pays each address once.'

/** What is said where the account's balance is not known yet: nothing is asked of the faucet until it is. */
export const STILL_LOADING = 'Your balance is still loading. Try again in a moment.'

/**
 * Brings test USDC into the account: the faucet's grant where the address has not had it, then whatever the wallet holds,
 * deposited with one permit that the wallet signs. The token's faucet pays an address once, whoever asks; after that the
 * button deposits what the wallet holds, or says that the grant was had.
 */
export async function getTestUsdc(
  trader: Address,
  before: Wire<AccountView> | undefined,
  deps: TestUsdcDeps,
): Promise<void> {
  // An account that is not read yet is not known to have had the grant, nor to hold none: nothing is asked of the
  // faucet for it, nor deposited, until its balance is known.
  if (!before) throw new Plain(STILL_LOADING)
  if (!before.faucetClaimed) await deps.faucet(trader)
  const now = await deps.account()
  if (!now) throw new Plain(STILL_LOADING)
  if (BigInt(now.wallet) === 0n) throw new Plain(PAID_ONCE)
  await deps.deposit(BigInt(now.wallet), BigInt(now.permitNonce))
}

/** Whether test USDC is being got, and why it could not be, the last time: one for the page, wherever it was asked. */
interface Getting {
  readonly busy: boolean
  readonly problem: string | null
}
let getting: Getting = { busy: false, problem: null }
const listeners = new Set<() => void>()
function setGetting(next: Getting): void {
  getting = next
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * "Get test USDC", for the ticket's button and for the link beside the balance: the same action, one at a time, and
 * its outcome shown wherever the visitor looks.
 */
export function useGetTestUsdc(config: ConfigView | undefined): {
  readonly run: () => void
  readonly dismiss: () => void
  readonly busy: boolean
  readonly problem: string | null
} {
  const wallet = useWallet()
  const account = useAccountView(wallet.address)
  const queryClient = useQueryClient()
  const shown = useSyncExternalStore(subscribe, () => getting)
  const run = (): void => {
    const trader = wallet.address
    if (!trader || !config || getting.busy) return
    setGetting({ busy: true, problem: null })
    getTestUsdc(trader, account.data, {
      faucet: takeFaucet,
      account: async () => (await account.refetch()).data,
      deposit: (amount, permitNonce) => depositAll(wallet, config, amount, permitNonce),
    })
      .then(
        () => {
          setGetting({ busy: false, problem: null })
        },
        (error: unknown) => {
          setGetting({ busy: false, problem: problemOf(error) })
        },
      )
      .finally(() => {
        void queryClient.invalidateQueries({ queryKey: ['account'] })
      })
  }
  return {
    run,
    dismiss: () => {
      setGetting({ busy: getting.busy, problem: null })
    },
    busy: shown.busy,
    problem: shown.problem,
  }
}
