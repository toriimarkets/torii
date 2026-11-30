import {
  CLOSE_REQUEST_TYPES,
  declarationText,
  levelsTakenBackText,
  MARGIN_ADD_TYPES,
  PERMIT_TYPES,
  SESSION_REVOKE_TYPES,
  SESSION_TYPES,
  WITHDRAW_TYPES,
  type Order,
  type Wire,
} from '@desk/sdk/client'
import { domainOf, type ConfigView, type OrderResult } from '@desk/stack/client'
import { getAddress, isAddress, keccak256, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import type { Config } from 'wagmi'
import { watchConnection } from 'wagmi/actions'
import { desk } from '../api/desk.ts'
import { wallClock } from '../time.ts'
import { Plain } from './problems.ts'
import type { Wallet } from './wallet.tsx'

/**
 * A session: a key made in this tab that signs orders for the wallet, so that trading is one
 * click and the wallet is asked once. The wallet signs what the key may do: until when, and
 * how large one order may be. The contract holds it to that.
 *
 * The key is kept for this tab only. Closing the tab forgets it, and "Disconnect" ends it
 * before that: the page deletes it at once, and the key signs its own retirement onchain.
 */
export interface Session {
  readonly trader: Address
  readonly key: PrivateKeyAccount
  /** Unix seconds. */
  readonly validUntil: bigint
}

/** How long a session lasts, and the most one order of it may carry, in collateral. */
const SESSION_SECONDS = 3_600
const MAX_NOTIONAL = 250_000n * 1_000_000n
const ORIGIN = keccak256(toHex('web app'))

/** Where the tab keeps a wallet's session key. */
const SLOT = 'desk.session.'
const slot = (trader: Address): string => `${SLOT}${trader.toLowerCase()}`
/** Where the tab keeps the list of the wallets it holds a session key for, so that a disconnect ends each of them. */
const HELD = 'desk.sessions'

/** The wallets this tab holds a session key for: by its list, and by what its storage shows where it says so. */
function heldTraders(): string[] {
  const found = new Set<string>()
  try {
    const listed: unknown = JSON.parse(sessionStorage.getItem(HELD) ?? '[]')
    if (Array.isArray(listed)) {
      for (const one of listed) if (typeof one === 'string') found.add(one.toLowerCase())
    }
  } catch {
    // A list that cannot be read names nobody.
  }
  try {
    // The storage itself says what it holds, a key that an earlier page of this tab kept without a list among them.
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const name = sessionStorage.key(index)
      if (name?.startsWith(SLOT)) found.add(name.slice(SLOT.length))
    }
  } catch {
    // A storage that does not say what it holds.
  }
  return [...found]
}

/** The session of a wallet that this tab still holds, if it has not run out. */
export function loadSession(trader: Address): Session | null {
  try {
    const kept = sessionStorage.getItem(slot(trader))
    if (!kept) return null
    const { key, validUntil } = JSON.parse(kept) as { key: Hex; validUntil: string }
    if (BigInt(validUntil) * 1_000n < BigInt(Date.now()) + 60_000n) return null
    return { trader, key: privateKeyToAccount(key), validUntil: BigInt(validUntil) }
  } catch {
    return null
  }
}

/** Forgets the session of a wallet: it has run out, the chain does not know its key, or the wallet disconnected. */
export function forgetSession(trader: Address): void {
  try {
    sessionStorage.removeItem(slot(trader))
    const rest = heldTraders().filter((one) => one !== trader.toLowerCase())
    if (rest.length === 0) sessionStorage.removeItem(HELD)
    else sessionStorage.setItem(HELD, JSON.stringify(rest))
  } catch {
    // Nothing was kept.
  }
}

/** What became of a session key at a disconnect. Null: the tab held none of the wallet's. */
export type Ended = { readonly retired: true } | { readonly retired: false; readonly until: bigint }

/**
 * Ends one session key of the tab. The key leaves the tab at once, before anything is asked of anybody. Then the key
 * itself signs its retirement, which the desk sends onchain, so that the wallet is not asked. Where the retirement
 * cannot be signed or sent, offline or with the open API away, the key is gone from the tab all the same, and the
 * answer says until when the chain would still take its signature.
 */
async function endOne(trader: Address, config: ConfigView | undefined): Promise<Ended | null> {
  const session = loadSession(trader)
  forgetSession(trader)
  if (session === null) return null
  try {
    if (!config) throw new Error('the desk has not answered with its configuration')
    const revocation = { trader, key: session.key.address }
    const signature = await session.key.signTypedData({
      domain: domainOf(config, 'settlement'),
      types: SESSION_REVOKE_TYPES,
      primaryType: 'SessionRevoke',
      message: revocation,
    })
    const sent = await desk.revokeSession({ revocation, signature })
    return sent.status === 'success'
      ? { retired: true }
      : { retired: false, until: session.validUntil }
  } catch {
    return { retired: false, until: session.validUntil }
  }
}

/**
 * Ends the tab's session keys, as the page does whenever it sees the wallet leave: "Disconnect", a session ended from
 * the wallet app, or an account switched away. That is the wallet's own key and every other key the tab holds, for
 * every account. Each key leaves the tab at once, before anything is asked of anybody, and then signs its own
 * retirement. The answer is null where the tab held no key, retired where every retirement was sent, and otherwise
 * not, with the latest time until which a key that was not retired would still be taken.
 */
export async function endSession(
  trader: Address | undefined,
  config: ConfigView | undefined,
): Promise<Ended | null> {
  // A name under the keys' prefix that is no address names no key: it is passed over, and every key is still ended.
  const traders = new Set<string>(heldTraders().filter((one) => isAddress(one, { strict: false })))
  if (trader !== undefined) traders.add(trader.toLowerCase())
  const endings = [...traders].map((one) => endOne(getAddress(one), config))
  const ended = (await Promise.all(endings)).filter((one): one is Ended => one !== null)
  if (ended.length === 0) return null
  let until: bigint | null = null
  for (const one of ended) {
    if (!one.retired && (until === null || one.until > until)) until = one.until
  }
  return until === null ? { retired: true } : { retired: false, until }
}

/**
 * Has the page end every session key of the tab whenever it sees the wallet leave, however that came about: the page
 * goes from connected to connected as nobody ("Disconnect", the wallet that ended the connection itself, a WalletConnect
 * session that its owner ended in the wallet app, where the page's button is not pressed); the wallet switches the page
 * to another account; or a load after which the wallet does not come back, where the page goes from connecting again
 * to the wallet of the last load to connected as nobody. That is how a page learns of a session ended while it was
 * closed, asleep or offline, and a wallet that is slow to come back signs once more. A page that loads with no wallet
 * of a last load to come back to, and one that connects, end nothing. Answers the function that stops it.
 */
export function endSessionsWhenTheWalletLeaves(
  wagmi: Config,
  deskConfig: () => ConfigView | undefined,
  told: (ended: Ended | null) => void,
): () => void {
  return watchConnection(wagmi, {
    onChange(now, before) {
      if (before.status !== 'connected' && before.status !== 'reconnecting') return
      const gone = now.status === 'disconnected'
      const switched =
        before.status === 'connected' &&
        now.status === 'connected' &&
        now.address.toLowerCase() !== before.address.toLowerCase()
      if (gone || switched) void endSession(before.address, deskConfig()).then(told)
    },
  })
}

/** What the page says where a disconnect deleted the tab's session key and could not retire it onchain. */
export function notRetired(until: bigint): string {
  return `The session key was deleted from this tab, but it could not be retired onchain just now. It stops working by itself at ${wallClock(Number(until) * 1_000)}, your time.`
}

/** Makes a session key, has the wallet sign for it, and has the relayer register it. */
export async function startSession(wallet: Wallet, config: ConfigView): Promise<Session> {
  const trader = wallet.address
  if (!trader) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
  const secret = generatePrivateKey()
  const key = privateKeyToAccount(secret)
  const validUntil = BigInt(Math.floor(Date.now() / 1_000) + SESSION_SECONDS)
  const session = { trader, key: key.address, validUntil, maxNotionalPerOrder: MAX_NOTIONAL }
  const signature = await wallet.signTypedData({
    domain: domainOf(config, 'settlement'),
    types: SESSION_TYPES,
    primaryType: 'Session',
    message: session,
  })
  const registered = await desk.session({ session, signature })
  if (registered.status !== 'success') throw new Plain('The session was not registered. Try again.')
  try {
    sessionStorage.setItem(
      slot(trader),
      JSON.stringify({ key: secret, validUntil: validUntil.toString() }),
    )
    sessionStorage.setItem(
      HELD,
      JSON.stringify([...new Set([...heldTraders(), trader.toLowerCase()])]),
    )
  } catch {
    // A browser that keeps nothing still trades until the tab is reloaded.
  }
  return { trader, key, validUntil }
}

/** Takes the faucet's grant of test collateral, if the address has not had it. */
export async function takeFaucet(trader: Address): Promise<void> {
  const granted = await desk.faucet(trader)
  if (granted.status !== 'success') throw new Plain('The faucet did not pay out. Try again.')
}

/** Deposits test collateral from the wallet into the vault, with a permit the wallet signs: no gas. */
export async function depositAll(
  wallet: Wallet,
  config: ConfigView,
  amount: bigint,
  permitNonce: bigint,
): Promise<void> {
  const owner = wallet.address
  if (!owner) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
  const deadline = BigInt(Math.floor(Date.now() / 1_000) + 600)
  const signature = await wallet.signTypedData({
    domain: domainOf(config, 'collateral'),
    types: PERMIT_TYPES,
    primaryType: 'Permit',
    message: {
      owner,
      spender: config.contracts.vault,
      value: amount,
      nonce: permitNonce,
      deadline,
    },
  })
  const deposited = await desk.deposit({ owner, amount, deadline, signature })
  if (deposited.status !== 'success') throw new Plain('The deposit did not go through. Try again.')
}

/**
 * Asks to take free collateral out of the vault. The wallet itself signs this: a session key
 * may place orders and add margin, and nothing else. The vault pays after its delay.
 */
export async function askToWithdraw(
  wallet: Wallet,
  config: ConfigView,
  amount: bigint,
): Promise<void> {
  const trader = wallet.address
  if (!trader) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
  const request = {
    trader,
    amount,
    nonce: BigInt(Date.now()),
    deadline: BigInt(Math.floor(Date.now() / 1_000) + 600),
  }
  const signature = await wallet.signTypedData({
    domain: domainOf(config, 'vault'),
    types: WITHDRAW_TYPES,
    primaryType: 'Withdraw',
    message: request,
  })
  const asked = await desk.requestWithdraw({ request, signature })
  if (asked.status !== 'success') throw new Plain('The request did not go through. Try again.')
}

/** Has the vault pay a withdrawal whose delay has passed. Nothing is signed: anyone may ask for it. */
export async function takeOut(trader: Address): Promise<void> {
  const paid = await desk.executeWithdraw(trader)
  if (paid.status !== 'success') throw new Plain('The vault did not pay out. Try again.')
}

let counter = 0n

/**
 * Adds margin to a position from the account's free collateral.
 *
 * The session key signs if this tab has one: before a close there is about a minute, and a
 * click is quicker than a wallet's prompt. If the chain does not take the key's word, or the
 * tab has none, the wallet signs.
 */
export async function addMargin(
  wallet: Wallet,
  config: ConfigView,
  symbolId: number,
  amount: bigint,
): Promise<void> {
  const trader = wallet.address
  if (!trader) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
  const request = (): {
    trader: Address
    symbolId: bigint
    amount: bigint
    nonce: bigint
    deadline: bigint
  } => {
    counter += 1n
    return {
      trader,
      symbolId: BigInt(symbolId),
      amount,
      nonce: BigInt(Date.now()) * 1_000n + counter,
      deadline: BigInt(Math.floor(Date.now() / 1_000) + 600),
    }
  }
  const typed = (message: ReturnType<typeof request>) =>
    ({
      domain: domainOf(config, 'settlement'),
      types: MARGIN_ADD_TYPES,
      primaryType: 'MarginAdd',
      message,
    }) as const
  const session = loadSession(trader)
  if (session) {
    const first = request()
    try {
      const signature = await session.key.signTypedData(typed(first))
      const added = await desk.addMargin({ request: first, signature })
      if (added.status === 'success') return
    } catch {
      // The key has run out or was retired. The wallet is asked instead.
    }
    forgetSession(trader)
  }
  const second = request()
  const signature = await wallet.signTypedData(typed(second))
  const added = await desk.addMargin({ request: second, signature })
  if (added.status !== 'success') throw new Plain('The margin was not added. Try again.')
}

/**
 * Asks the desk to close the position in a symbol, or takes that request back.
 *
 * A position is closed with an order. Where an order cannot do it, because the symbol is frozen
 * or the desk takes none, its owner asks: the desk then closes it with a fill of its own, at the
 * price of its hedge and without a fee. The session key signs if this tab has one, and the
 * wallet if not. The relayer pays the gas.
 */
export async function requestClose(
  wallet: Wallet,
  config: ConfigView,
  symbolId: number,
  close: boolean,
): Promise<void> {
  const trader = wallet.address
  if (!trader) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
  const request = (): {
    trader: Address
    symbolId: bigint
    close: boolean
    nonce: bigint
    deadline: bigint
  } => {
    counter += 1n
    return {
      trader,
      symbolId: BigInt(symbolId),
      close,
      nonce: BigInt(Date.now()) * 1_000n + counter,
      deadline: BigInt(Math.floor(Date.now() / 1_000) + 600),
    }
  }
  const typed = (message: ReturnType<typeof request>) =>
    ({
      domain: domainOf(config, 'settlement'),
      types: CLOSE_REQUEST_TYPES,
      primaryType: 'CloseRequest',
      message,
    }) as const
  const failed = close
    ? 'The request was not taken. Try again.'
    : 'The request was not taken back. Try again.'
  const session = loadSession(trader)
  if (session) {
    const first = request()
    try {
      const signature = await session.key.signTypedData(typed(first))
      const asked = await desk.requestClose({ request: first, signature })
      if (asked.status === 'success') return
    } catch {
      // The key has run out or was retired. The wallet is asked instead.
    }
    forgetSession(trader)
  }
  const second = request()
  const signature = await wallet.signTypedData(typed(second))
  const asked = await desk.requestClose({ request: second, signature })
  if (asked.status !== 'success') throw new Plain(failed)
}

/** How long the request a position's take profit and stop loss hold lasts: a day, the most the desk takes. */
const LEVELS_SECONDS = 86_400

/**
 * Sets a position's take profit, stop loss or both. The wallet itself signs a request to close the position for a day:
 * a session key lasts an hour, and the levels are to outlast it. The desk holds the request and sends it when its
 * reference price reaches either level; it then closes the whole position at its own price at that moment.
 */
export async function setLevels(
  wallet: Wallet,
  config: ConfigView,
  symbolId: number,
  levels: { readonly takeProfit: bigint | null; readonly stopLoss: bigint | null },
): Promise<void> {
  const trader = wallet.address
  if (!trader) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
  counter += 1n
  const request = {
    trader,
    symbolId: BigInt(symbolId),
    close: true,
    nonce: BigInt(Date.now()) * 1_000n + counter,
    deadline: BigInt(Math.floor(Date.now() / 1_000) + LEVELS_SECONDS),
  }
  const signature = await wallet.signTypedData({
    domain: domainOf(config, 'settlement'),
    types: CLOSE_REQUEST_TYPES,
    primaryType: 'CloseRequest',
    message: request,
  })
  await desk.setLevels({ request, signature, ...levels })
}

/**
 * Takes a position's take profit and stop loss back. The session key signs if this tab has one, and the wallet if not:
 * a personal message that names the request the levels hold, so that it takes back those and none set later.
 */
export async function takeBackLevels(
  wallet: Wallet,
  config: ConfigView,
  symbolId: number,
  nonce: bigint,
): Promise<void> {
  const account = wallet.address
  if (!account) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
  const message = levelsTakenBackText(account, BigInt(symbolId), nonce, config.chainId)
  const session = loadSession(account)
  const signature = session
    ? await session.key.signMessage({ message })
    : await wallet.signMessage(message)
  await desk.takeBackLevels({ account, symbolId: BigInt(symbolId), nonce, signature })
}

export interface OrderInput {
  readonly symbolId: number
  readonly isBuy: boolean
  readonly size: bigint
  readonly worstPrice: bigint
  readonly marginBps: bigint
  readonly reduceOnly: boolean
}

/**
 * Has the session key sign the declaration that the wallet's owner is not a U.S. person and not in the United
 * States, and gives it to the desk, which keeps it with the wallet's address and the time: the account opens its
 * first position after it. The wallet is not asked again: the key it signed for signs this, as it signs orders.
 */
export async function declare(session: Session, config: ConfigView): Promise<void> {
  const message = declarationText(session.trader, config.chainId)
  const signature = await session.key.signMessage({ message })
  await desk.declare({ account: session.trader, signature })
}

/** Signs an order with the session key and sends it. The answer says what became of it. */
export async function placeOrder(
  session: Session,
  config: ConfigView,
  input: OrderInput,
): Promise<Wire<OrderResult>> {
  counter += 1n
  const order: Order = {
    trader: session.trader,
    symbolId: BigInt(input.symbolId),
    isBuy: input.isBuy,
    size: input.size,
    worstPrice: input.worstPrice,
    marginBps: input.marginBps,
    reduceOnly: input.reduceOnly,
    expiry: BigInt(Math.floor((Date.now() + config.orderValidityMs) / 1_000) + 1),
    nonce: BigInt(Date.now()) * 1_000n + counter,
    originId: ORIGIN,
  }
  return desk.signAndSend(order, session.key, config)
}
