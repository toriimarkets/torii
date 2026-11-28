import type { OrderResult } from '@desk/engine'
import {
  ApiError,
  hashOrder,
  hashPermit,
  hashSession,
  type Order,
  type Session,
  type Wire,
} from '@desk/sdk'
import { keccak256, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import {
  domainOf,
  type AccountView,
  type ConfigView,
  type PositionView,
  type RemoteDesk,
} from './remote.ts'

export interface RemoteOrder {
  readonly symbolId: number
  readonly isBuy: boolean
  readonly size: bigint
  /** Margin in basis points of notional. Default: the least the margin rule allows now, and a little more. */
  readonly marginBps?: bigint
  /** How far past the quoted price the order may fill, in basis points. Default 30. */
  readonly slippageBps?: bigint
  readonly reduceOnly?: boolean
}

/** What a client was told about a request that the relayer sent for it. */
export interface Relayed {
  readonly txHash: Hex
}

/**
 * A client of the open API that holds a key: what the web app does for a wallet, done in
 * Node. It signs, the open API takes what it signed, and the relayer pays the gas.
 *
 * The drills and the walk-through trade through it with the labelled bot accounts.
 */
export class RemoteClient {
  readonly desk: RemoteDesk
  readonly account: PrivateKeyAccount
  readonly #config: ConfigView
  readonly #originId: Hex
  readonly #sleep: (ms: number) => Promise<void>
  #nonce = BigInt(Date.now()) * 1_000n
  #sessionKey: PrivateKeyAccount | undefined

  constructor(
    desk: RemoteDesk,
    config: ConfigView,
    account: PrivateKeyAccount,
    options: { origin?: string; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.desk = desk
    this.account = account
    this.#config = config
    this.#originId = keccak256(toHex(options.origin ?? 'walk-through'))
    this.#sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms)
        }))
  }

  get address(): Address {
    return this.account.address
  }

  /** The API limits requests by the caller's address. One that came too soon is sent again a second later. */
  async #paced<T>(ask: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await ask()
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 429 || attempt >= 20) throw error
        await this.#sleep(1_100)
      }
    }
  }

  view(): Promise<Wire<AccountView>> {
    return this.#paced(() => this.desk.account(this.address))
  }

  /** The client's position in a symbol, or null if it holds none. */
  async position(symbolId: number): Promise<Wire<PositionView> | null> {
    return (await this.view()).positions.find((one) => one.symbolId === symbolId) ?? null
  }

  /**
   * Takes the faucet's grant, if the address has not had it, and deposits whatever the
   * wallet holds, with a permit. An address is paid once, so a second run finds nothing to
   * take, and nothing to deposit once the first deposit is in.
   */
  async onboard(): Promise<{
    faucet: Relayed | null
    deposit: (Relayed & { amount: bigint }) | null
  }> {
    let account = await this.view()
    let faucet: Relayed | null = null
    if (!account.faucetClaimed) {
      // The faucet is limited by the caller's address. A refusal for asking too often is waited out.
      for (let attempt = 0; ; attempt += 1) {
        try {
          faucet = { txHash: (await this.desk.faucet(this.address)).txHash }
          break
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 429 || attempt >= 10) throw error
          await this.#sleep(31_000)
        }
      }
      // The grant is in the wallet once the open API has read the block that carries it.
      for (let look = 0; look < 20 && BigInt(account.wallet) === 0n; look += 1) {
        await this.#sleep(500)
        account = await this.view()
      }
    }
    const amount = BigInt(account.wallet)
    if (amount === 0n) return { faucet, deposit: null }
    const deadline = BigInt(Math.floor(Date.now() / 1_000) + 600)
    const signature = await this.account.sign({
      hash: hashPermit(domainOf(this.#config, 'collateral'), {
        owner: this.address,
        spender: this.#config.contracts.vault,
        value: amount,
        nonce: BigInt(account.permitNonce),
        deadline,
      }),
    })
    const sent = await this.#paced(() =>
      this.desk.deposit({ owner: this.address, amount, deadline, signature }),
    )
    return { faucet, deposit: { txHash: sent.txHash, amount } }
  }

  /**
   * Lets a new key sign orders for this client: one signature of the wallet, and from then
   * on a click is an order. The key lives as long as this object.
   */
  async startSession(maxNotionalPerOrder: bigint, seconds = 3_600): Promise<Relayed> {
    const key = privateKeyToAccount(generatePrivateKey())
    const session: Session = {
      trader: this.address,
      key: key.address,
      validUntil: BigInt(Math.floor(Date.now() / 1_000) + seconds),
      maxNotionalPerOrder,
    }
    const signature = await this.account.sign({
      hash: hashSession(domainOf(this.#config, 'settlement'), session),
    })
    const sent = await this.#paced(() => this.desk.session({ session, signature }))
    this.#sessionKey = key
    return { txHash: sent.txHash }
  }

  /** The price the desk shows for a size right now, on the side an order would take. Null: none. */
  async shown(symbolId: number, isBuy: boolean, size: bigint): Promise<bigint | null> {
    const { quotes } = await this.#paced(() => this.desk.quotes(symbolId, size))
    const quote = quotes.find((one) => one.quote.size === size)?.quote
    return (isBuy ? quote?.ask : quote?.bid) ?? null
  }

  /**
   * Signs an order and sends it: with the session key if there is one, with the wallet
   * otherwise. The worst price is the quoted one and a little past it.
   *
   * Without a margin of the caller's choosing, the order carries the least the margin rule
   * allows. That least moves with the price, so the desk may answer that it is a little
   * more by now: the order is then signed again with what the desk said, and sent once more.
   */
  async order(params: RemoteOrder): Promise<Wire<OrderResult>> {
    const { symbolId, isBuy, size } = params
    let least = 0n
    for (let attempt = 0; ; attempt += 1) {
      const shown = await this.shown(symbolId, isBuy, size)
      if (shown === null) {
        return {
          status: 'rejected',
          reason: 'HEDGE_UNAVAILABLE',
          detail: 'The desk shows no price for that size right now.',
        } as Wire<OrderResult>
      }
      const slippage = params.slippageBps ?? 30n
      let marginBps = params.marginBps
      if (marginBps === undefined) {
        if (params.reduceOnly) marginBps = 0n
        else {
          const symbol = (await this.#paced(() => this.desk.symbols())).symbols.find(
            (one) => one.id === symbolId,
          )
          const atMark = isBuy ? symbol?.minMarginBps?.long : symbol?.minMarginBps?.short
          // The price moves between asking and filling, and the least margin with it.
          const wanted = BigInt(atMark ?? '0') + 30n
          marginBps = wanted > least ? wanted : least
        }
      }
      const order: Order = {
        trader: this.address,
        symbolId: BigInt(symbolId),
        isBuy,
        size,
        worstPrice: isBuy
          ? (shown * (10_000n + slippage)) / 10_000n
          : (shown * (10_000n - slippage)) / 10_000n,
        marginBps,
        reduceOnly: params.reduceOnly ?? false,
        expiry: BigInt(Math.floor((Date.now() + this.#config.orderValidityMs) / 1_000) + 1),
        nonce: (this.#nonce += 1n),
        originId: this.#originId,
      }
      const signer = this.#sessionKey ?? this.account
      const signature = await signer.sign({
        hash: hashOrder(domainOf(this.#config, 'settlement'), order),
      })
      const result = await this.#paced(() => this.desk.order(order, signature))
      const moved =
        result.status === 'rejected' &&
        result.reason === 'MARGIN_INSUFFICIENT' &&
        result.minMarginBps !== undefined &&
        params.marginBps === undefined &&
        !params.reduceOnly
      if (!moved || attempt >= 2) return result
      least = BigInt(result.minMarginBps ?? '0') + 20n
    }
  }
}
