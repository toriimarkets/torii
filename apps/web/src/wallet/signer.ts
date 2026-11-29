import {
  createWalletClient,
  custom,
  getAddress,
  numberToHex,
  type Address,
  type Chain,
  type EIP1193Provider,
} from 'viem'
import { short } from '../format.ts'
import { codeOf, Plain } from './problems.ts'
import {
  configDiffers,
  typedDataDiffers,
  type SignedData,
  type SigningConfig,
} from './published.ts'

/** As much of a wallet's provider as signing needs: its requests, and the events of one that has them. */
export type Provider = Pick<EIP1193Provider, 'request'> &
  Partial<Pick<EIP1193Provider, 'on' | 'removeListener'>>

/** How long the page waits for a wallet to say that it stands on the network it was asked to move to. */
const MOVE_WAIT_MS = 10_000
/** How long the page waits for a wallet that has just added a network to move to it by itself. */
const ADD_WAIT_MS = 1_500
/** How long a wallet that has just moved is left to settle before it is asked anything more. */
const SETTLE_MS = 400

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/** The network the wallet says it stands on. */
const chainOf = async (provider: Provider): Promise<number> =>
  Number(await provider.request({ method: 'eth_chainId' }))

/**
 * Waits until the wallet says that it stands on `chainId`, by its `chainChanged` event or by `eth_chainId` asked again,
 * whichever comes first, for `waitMs` at the most, and then lets it settle. A wallet app can answer a request to
 * switch before it has moved, and a signature asked of it in that moment is refused.
 */
async function arrivedOn(provider: Provider, chainId: number, waitMs: number): Promise<boolean> {
  // Set by the wallet's event, read by the loop below.
  const event = { heard: false }
  const changed = (value: string): void => {
    if (Number(value) === chainId) event.heard = true
  }
  provider.on?.('chainChanged', changed)
  try {
    for (const until = Date.now() + waitMs; ;) {
      if (event.heard || (await chainOf(provider)) === chainId) {
        await pause(SETTLE_MS)
        return (await chainOf(provider)) === chainId
      }
      if (Date.now() >= until) return false
      await pause(250)
    }
  } finally {
    provider.removeListener?.('chainChanged', changed)
  }
}

/**
 * The account the wallet signs with, asked of the wallet itself right before it signs.
 *
 * A wallet app's browser can reload the page and leave the page believing it is connected while the wallet has not
 * given the reloaded page its account: a signature that names the account the page remembers is then refused, as
 * MetaMask's app does with "Invalid parameters: must provide an Ethereum address". So the wallet is asked for its
 * accounts (`eth_requestAccounts`), which a wallet that has given them answers at once and one that has not asks its
 * owner for. The account must be the one the page shows: the page never signs for another.
 */
export async function walletAccount(provider: Provider, shown: Address): Promise<Address> {
  const accounts = await provider.request({ method: 'eth_requestAccounts' })
  const account = accounts.find((one) => one.toLowerCase() === shown.toLowerCase())
  if (account) return getAddress(account)
  if (accounts.length === 0) {
    throw new Plain(
      'The wallet gave this page no account. Connect the wallet again, then try again.',
    )
  }
  throw new Plain(
    `The wallet now signs with another account than ${short(shown)}, the one this page shows. Choose that account in the wallet, or connect again, then try again.`,
  )
}

/** Of a signature that names a network the page does not sign on. */
const NOT_OURS =
  'A signature names a network this page does not sign on, so this page asks your wallet for nothing. Load the page again later.'

/**
 * Puts the wallet on the network a signature names, as a wallet signs a desk's typed data only on the network it names.
 * A wallet that does not know the network is asked to add it. The page then waits until the wallet says it stands there,
 * and asks a wallet that added the network without moving to it once more to switch.
 */
export async function walletOnChain(
  provider: Provider,
  chainId: number,
  chains: ReadonlyMap<number, Chain>,
): Promise<void> {
  if (!chains.has(chainId)) throw new Plain(NOT_OURS)
  if ((await chainOf(provider)) === chainId) return
  const id = numberToHex(chainId)
  const chain = chains.get(chainId)
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: id }] })
  } catch (error) {
    if (codeOf(error) !== 4902 || !chain) throw error
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: id,
          chainName: chain.name,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: [...chain.rpcUrls.default.http],
          ...(chain.blockExplorers
            ? { blockExplorerUrls: [chain.blockExplorers.default.url] }
            : {}),
        },
      ],
    })
    // A wallet that adds a network does not always move to it: one that has not, soon, is asked to.
    if (!(await arrivedOn(provider, chainId, ADD_WAIT_MS))) {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: id }] })
    }
  }
  if (await arrivedOn(provider, chainId, MOVE_WAIT_MS)) return
  throw new Plain(
    `The wallet has not moved to ${chain?.name ?? "the desk's network"} yet. Choose it in the wallet, then try again.`,
  )
}

/**
 * A client that signs with the wallet's own account, named in every request, on the network given. Built anew for each
 * signature: nothing the page remembers of the wallet is taken for its word.
 */
export async function walletSigner(
  provider: Provider,
  shown: Address,
  chainId: number | undefined,
  chains: ReadonlyMap<number, Chain>,
) {
  // A network that is not one of the page's own is refused before the wallet is asked anything.
  if (chainId !== undefined && !chains.has(chainId)) throw new Plain(NOT_OURS)
  const signer = (account: Address) =>
    createWalletClient({ account, transport: custom(provider, { retryCount: 0 }) })
  const account = await walletAccount(provider, shown)
  if (chainId === undefined || (await chainOf(provider)) === chainId) return signer(account)
  await walletOnChain(provider, chainId, chains)
  // A wallet gives a page its account network by network: after a move the page reads the accounts again, and asks for
  // the account again where the wallet does not give it on the new network. Then the network once more.
  const given = await provider.request({ method: 'eth_accounts' })
  const again = given.some((one) => one.toLowerCase() === account.toLowerCase())
    ? account
    : await walletAccount(provider, shown)
  if ((await chainOf(provider)) !== chainId) {
    throw new Plain(
      `The wallet has moved away from ${chains.get(chainId)?.name ?? "the desk's network"}. Choose it in the wallet, then try again.`,
    )
  }
  return signer(again)
}

/** Typed data as the page has a wallet sign it. */
export interface WalletTypedData extends SignedData {
  readonly types: Record<string, readonly { readonly name: string; readonly type: string }[]>
  readonly primaryType: string
  readonly message: Record<string, unknown>
}

/**
 * Whether a wallet refused a signature because the page's connection to it has gone stale: it no longer gives the page
 * the account it signs with, while the page and the wallet both still show them connected. MetaMask's app says so with
 * "must provide an Ethereum address", and a wallet may say so as a request it has not authorised (4100).
 */
export function connectionStale(error: unknown): boolean {
  const code = codeOf(error)
  if (code === 4100) return true
  return (
    code === -32602 &&
    error instanceof Error &&
    /must provide an Ethereum address/i.test(error.message)
  )
}

/**
 * A signature, asked for once more where the connection has gone stale: the wallet is asked for the page's permission to
 * its accounts again (`wallet_requestPermissions`), as disconnecting the site in the wallet and connecting it again
 * would, and then for the signature again. Anything else, and a second refusal, is the caller's to tell.
 */
export async function withConnectionRenewed<T>(
  provider: Provider,
  sign: () => Promise<T>,
): Promise<T> {
  try {
    return await sign()
  } catch (error) {
    if (!connectionStale(error)) throw error
    await provider.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] })
    return sign()
  }
}

/** What a wallet's signature is held to before the wallet is asked anything. */
export interface Holds {
  /** The open API's configuration; undefined until it has been read. */
  readonly config: SigningConfig | undefined
  /** Whether the page is built for a desk on one's own machine. */
  readonly local: boolean
  /** The page's own networks. */
  readonly chains: ReadonlyMap<number, Chain>
}

/** Why the page asks no wallet anything just now, or null: the configuration is unread, or not the published one. */
export function holdsNot(holds: Holds): string | null {
  if (!holds.config) return "The desk's settings have not been read yet. Try again in a moment."
  return configDiffers(holds.config, holds.local)
}

/**
 * Typed data signed by the wallet, the way the page has every such signature made: the configuration and the typed data
 * are held to the published deployment first, and where either differs the wallet is asked nothing. Then the wallet is
 * asked for its account and put on the network the typed data names, and signs.
 */
export async function walletSignTypedData(
  provider: Provider,
  shown: Address,
  data: WalletTypedData,
  holds: Holds,
) {
  const why = holdsNot(holds) ?? typedDataDiffers(data, holds.local)
  if (why !== null) throw new Plain(why)
  const chainId = data.domain.chainId === undefined ? undefined : Number(data.domain.chainId)
  return withConnectionRenewed(provider, async () => {
    const signer = await walletSigner(provider, shown, chainId, holds.chains)
    return signer.signTypedData(data)
  })
}

/** A personal message signed by the wallet, once the configuration is held to the published deployment. */
export async function walletSignMessage(
  provider: Provider,
  shown: Address,
  message: string,
  holds: Holds,
) {
  const why = holdsNot(holds)
  if (why !== null) throw new Plain(why)
  return withConnectionRenewed(provider, async () => {
    const signer = await walletSigner(provider, shown, undefined, holds.chains)
    return signer.signMessage({ message })
  })
}
