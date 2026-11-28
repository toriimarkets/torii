import { localAccount } from '@desk/localchain'
import {
  hashCloseRequest,
  hashMarginAdd,
  hashOrder,
  hashSessionRevoke,
  hashWithdraw,
  type Order,
  type SendRequest,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { expect } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import { startWorld, type World } from './world.ts'

export const FX = 1
export const INDEX = 2
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }
export const MINUTE_OF_THE_TRADER = /^The trader's address was refused 5 times within a minute/
export const MINUTE_OF_THE_ADDRESS =
  /^The address this came from was refused 5 times within a minute/
export const TEN_MINUTES = 10 * 60_000

/**
 * What the tests of every kind of request need of their world: signed requests of each kind, what the node was asked,
 * what the operator's list counts, and the words of a refusal.
 */
export class Harness {
  world!: World
  api!: DeskApi
  #nonce = 90_000n

  async start(): Promise<void> {
    this.world = await startWorld({ volatility: STILL })
    this.api = apiOf(this.world.stack)
    await this.world.goTo(this.world.at(0, 0.05))
    await this.api.symbols()
  }

  async stop(): Promise<void> {
    await this.world.stop()
  }

  /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
  asked(): number {
    let sum = 0
    for (const [who, methods] of this.world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients') continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }

  /** What the operator's list counts against an account or a network address. */
  countOf(whose: 'trader' | 'caller', address: string): number {
    return (
      this.api
        .visitors()
        .heaviest.find((one) => one.whose === whose && one.address === address.toLowerCase())
        ?.requests ?? 0
    )
  }

  nonce(): bigint {
    return (this.#nonce += 1n)
  }

  deadline(): bigint {
    return BigInt(Math.floor(this.world.chain.scheduler.now() / 1_000) + 600)
  }

  asJson(value: unknown): unknown {
    return JSON.parse(toJson(value))
  }

  async opened(client: DeskClient, from: string, size = 20_000n, symbolId = FX): Promise<void> {
    const how =
      symbolId === FX ? { isBuy: true, size } : { isBuy: true, size, symbolId, marginBps: 2_000n }
    const result = await this.world.during(
      this.api.order(await this.orderOf(client.account, how), from),
      3_000,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  }

  async orderOf(
    account: PrivateKeyAccount,
    how: {
      readonly isBuy: boolean
      readonly size?: bigint
      readonly reduceOnly?: boolean
      /** The worst price as a share of the quote, in basis points. */
      readonly worstBps?: bigint
      readonly signer?: PrivateKeyAccount
      /** The currency pair unless said. */
      readonly symbolId?: number
      readonly marginBps?: bigint
    },
  ): Promise<unknown> {
    const config = this.api.config()
    const symbolId = how.symbolId ?? FX
    const quote = (await this.api.quotes({ symbolId })).quotes[0]?.quote
    const quoted = (how.isBuy ? quote?.ask : quote?.bid) ?? 0n
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(symbolId),
      isBuy: how.isBuy,
      size: how.size ?? 1_000n,
      worstPrice: (quoted * (how.worstBps ?? (how.isBuy ? 10_100n : 9_900n))) / 10_000n,
      marginBps: how.marginBps ?? 400n,
      reduceOnly: how.reduceOnly ?? false,
      expiry: BigInt(
        Math.floor((this.world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: this.nonce(),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await (how.signer ?? account).sign({
      hash: hashOrder(config.domains.settlement, order),
    })
    return this.asJson({ order, signature })
  }

  async withdrawalOf(
    client: DeskClient,
    amount: bigint,
    signer: PrivateKeyAccount = client.account,
  ): Promise<{ readonly body: unknown; readonly direct: SendRequest }> {
    const request = {
      trader: client.address,
      amount,
      nonce: this.nonce(),
      deadline: this.deadline(),
    }
    const signature = await signer.sign({
      hash: hashWithdraw(this.world.stack.domains.vault, request),
    })
    return {
      body: this.asJson({ request, signature }),
      direct: this.world.stack.calls.requestWithdrawFor(request, signature),
    }
  }

  async closeRequestOf(
    client: DeskClient,
    symbolId: number,
    close: boolean,
    signer: PrivateKeyAccount = client.account,
  ): Promise<unknown> {
    const request = {
      trader: client.address,
      symbolId: BigInt(symbolId),
      close,
      nonce: this.nonce(),
      deadline: this.deadline(),
    }
    const signature = await signer.sign({
      hash: hashCloseRequest(this.world.stack.domains.settlement, request),
    })
    return this.asJson({ request, signature })
  }

  async topUpOf(
    client: DeskClient,
    amount: bigint,
    how: { readonly symbolId?: number; readonly signer?: PrivateKeyAccount } = {},
  ): Promise<{ readonly body: unknown; readonly direct: SendRequest }> {
    const request = {
      trader: client.address,
      symbolId: BigInt(how.symbolId ?? FX),
      amount,
      nonce: this.nonce(),
      deadline: this.deadline(),
    }
    const signature = await (how.signer ?? client.account).sign({
      hash: hashMarginAdd(this.world.stack.domains.settlement, request),
    })
    return {
      body: this.asJson({ request, signature }),
      direct: this.world.stack.calls.addMarginFor(request, signature),
    }
  }

  /**
   * A session key that the client registered and then retired on the settlement contract itself: the desk knows it as
   * live until the engine reads the chain's events, and the contracts refuse what it signs from now on. Its requests
   * are the account's own, and refused in their trial for a reason of their own, as no copy is.
   */
  async retiredKeyOf(client: DeskClient, label: string): Promise<PrivateKeyAccount> {
    const key = localAccount(label)
    const started = await this.world.during(client.startSession(key, 10n ** 12n), 3_000)
    expect(started.status).toBe('success')
    const revocation = { trader: client.address, key: key.address }
    const signature = await key.sign({
      hash: hashSessionRevoke(this.world.stack.domains.settlement, revocation),
    })
    expect(await this.direct(this.world.stack.calls.revokeSessionFor(revocation, signature))).toBe(
      'success',
    )
    expect(this.world.stack.engine.sessionOf(client.address, key.address)).toBe('live')
    return key
  }

  /** Sends what a client signed to the contract itself, with gas of its own: the open API knows nothing of it. */
  async direct(call: SendRequest): Promise<string> {
    const outcome = await this.world.during(
      this.world.stack.relayer.submit(call).then((sent) => sent.wait()),
      1_500,
    )
    return outcome.status
  }

  /** What became of a request: `taken`, or the words it was refused with. */
  async outcome(work: Promise<{ readonly status: string }>, ms = 1_500): Promise<string> {
    try {
      const result = await this.world.during(work, ms)
      return result.status === 'success' ? 'taken' : result.status
    } catch (error) {
      return (error as Error).message
    }
  }

  /** The words of a refusal that is answered 429. */
  async turnedAway(work: () => Promise<unknown>): Promise<string> {
    const error = await work().then(
      () => null,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(TurnedAwayError)
    return (error as Error).message
  }

  /** The words of a refusal that asked the node nothing. */
  async noCost(work: () => Promise<unknown>): Promise<string> {
    const before = this.asked()
    const error = await work().then(
      () => null,
      (thrown: unknown) => thrown,
    )
    expect(this.asked()).toBe(before)
    expect(error).not.toBeNull()
    return (error as Error).message
  }
}
