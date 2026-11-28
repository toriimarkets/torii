import type { OrderResult } from '@desk/engine'
import { minMarginBps, STARTING_VALUES } from '@desk/params'
import { marginTermsOf } from '@desk/risk'
import {
  hashCloseRequest,
  hashMarginAdd,
  hashOrder,
  hashPermit,
  hashSession,
  hashSessionRevoke,
  hashWithdraw,
  InvalidRequestError,
  type Order,
  type Session,
  type TxOutcome,
} from '@desk/sdk'
import { keccak256, toHex, type Address, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import type { Stack } from './stack.ts'

export interface OrderParams {
  readonly symbolId: number
  readonly isBuy: boolean
  readonly size: bigint
  /** Margin in basis points of notional. Default: the least the margin rule allows, which is full leverage. */
  readonly marginBps?: bigint
  /** How far past the indicated price the order may fill, in basis points. Default 30. */
  readonly slippageBps?: bigint
  readonly reduceOnly?: boolean
  /** Overrides the worst price that slippage would give. */
  readonly worstPrice?: bigint
}

/**
 * A client of the desk, as a front end would act for one: it signs, and the relayer pays
 * the gas. The tests and the terminal demo trade through it.
 */
export class DeskClient {
  readonly account: PrivateKeyAccount
  readonly #stack: Stack
  readonly #originId: Hex
  #nonce = 0n
  #sessionKey: PrivateKeyAccount | undefined

  constructor(stack: Stack, account: PrivateKeyAccount, origin = 'terminal') {
    this.#stack = stack
    this.account = account
    this.#originId = keccak256(toHex(origin))
  }

  get address(): Address {
    return this.account.address
  }

  /** Takes the faucet's grant of test collateral and deposits all of it, with a permit: no gas. */
  async onboard(): Promise<{ faucet: TxOutcome; deposit: TxOutcome }> {
    const { relayer, reader } = this.#stack
    const faucet = await (await relayer.faucet(this.address)).wait()
    const deposit = await this.deposit(await reader.balanceOf(this.address))
    return { faucet, deposit }
  }

  /** Deposits collateral the wallet holds, with a signed permit that the relayer submits. */
  async deposit(amount: bigint): Promise<TxOutcome> {
    const { relayer, reader, calls, domains, scheduler, chain } = this.#stack
    const deadline = BigInt(Math.floor(scheduler.now() / 1_000) + 600)
    const permit = {
      owner: this.address,
      spender: chain.deployment.contracts.vault,
      value: amount,
      nonce: await reader.permitNonce(this.address),
      deadline,
    }
    const signature = await this.account.sign({ hash: hashPermit(domains.collateral, permit) })
    return (
      await relayer.submit(calls.depositWithPermit(this.address, amount, deadline, signature))
    ).wait()
  }

  /**
   * Lets a session key sign orders for this client from now on: one signature of the wallet,
   * and no wallet prompt per order after that. The relayer registers it.
   * @param maxNotionalPerOrder The most one order may carry, in collateral units.
   */
  async startSession(
    key: PrivateKeyAccount,
    maxNotionalPerOrder: bigint,
    seconds = 3_600,
  ): Promise<TxOutcome> {
    const { relayer, calls, domains, scheduler } = this.#stack
    const session: Session = {
      trader: this.address,
      key: key.address,
      validUntil: BigInt(Math.floor(scheduler.now() / 1_000) + seconds),
      maxNotionalPerOrder,
    }
    const signature = await this.account.sign({ hash: hashSession(domains.settlement, session) })
    const outcome = await (await relayer.submit(calls.registerSession(session, signature))).wait()
    if (outcome.status === 'success') {
      this.#sessionKey = key
      // As the open API does when a registration went through it: the engine takes this key's orders.
      this.#stack.engine.noteSession(this.address, key.address, session.validUntil)
    }
    return outcome
  }

  /** Retires the session key with a revocation the key itself signs. The client needs no gas for it. */
  async endSession(): Promise<TxOutcome> {
    const { relayer, calls, domains } = this.#stack
    const key = this.#sessionKey
    if (!key) throw new InvalidRequestError('there is no session to end')
    const revocation = { trader: this.address, key: key.address }
    const signature = await key.sign({ hash: hashSessionRevoke(domains.settlement, revocation) })
    const outcome = await (
      await relayer.submit(calls.revokeSessionFor(revocation, signature))
    ).wait()
    if (outcome.status === 'success') this.#stack.engine.forgetSession(this.address, key.address)
    return outcome
  }

  /**
   * Moves free collateral into the margin of a position, so that it reaches further. The
   * session key signs if there is one, and the relayer submits: no gas, no wallet prompt.
   */
  async addMargin(symbolId: number, amount: bigint): Promise<TxOutcome> {
    const { relayer, calls, domains, scheduler } = this.#stack
    const request = {
      trader: this.address,
      symbolId: BigInt(symbolId),
      amount,
      nonce: (this.#nonce += 1n),
      deadline: BigInt(Math.floor(scheduler.now() / 1_000) + 600),
    }
    const signer = this.#sessionKey ?? this.account
    const signature = await signer.sign({ hash: hashMarginAdd(domains.settlement, request) })
    return (await relayer.submit(calls.addMarginFor(request, signature))).wait()
  }

  /**
   * Asks the desk to close the position in a symbol, or takes the request back. A client asks when
   * an order cannot do it. The session key signs if there is one, and the relayer submits: no gas.
   */
  async requestClose(symbolId: number, close = true): Promise<TxOutcome> {
    const { relayer, calls, domains, scheduler } = this.#stack
    const request = {
      trader: this.address,
      symbolId: BigInt(symbolId),
      close,
      nonce: (this.#nonce += 1n),
      deadline: BigInt(Math.floor(scheduler.now() / 1_000) + 600),
    }
    const signer = this.#sessionKey ?? this.account
    const signature = await signer.sign({ hash: hashCloseRequest(domains.settlement, request) })
    return (await relayer.submit(calls.requestCloseFor(request, signature))).wait()
  }

  /** Asks to withdraw free collateral. The vault pays it after its delay, when anyone calls for it. */
  async requestWithdraw(amount: bigint): Promise<TxOutcome> {
    const { relayer, calls, domains, scheduler } = this.#stack
    const request = {
      trader: this.address,
      amount,
      nonce: (this.#nonce += 1n),
      deadline: BigInt(Math.floor(scheduler.now() / 1_000) + 600),
    }
    const signature = await this.account.sign({ hash: hashWithdraw(domains.vault, request) })
    return (await relayer.submit(calls.requestWithdrawFor(request, signature))).wait()
  }

  /** Has the relayer pay out a withdrawal whose delay has passed. */
  async executeWithdraw(): Promise<TxOutcome> {
    const { relayer, calls } = this.#stack
    return (await relayer.submit(calls.executeWithdraw(this.address))).wait()
  }

  /** Signs an order around the desk's indicated price and sends it to the engine. */
  async order(params: OrderParams): Promise<OrderResult> {
    const { engine, reader, domains, scheduler } = this.#stack
    const indicated = engine.indicate(params.symbolId, params.isBuy, params.size)
    const slippage = params.slippageBps ?? 30n
    let worstPrice = params.worstPrice
    if (worstPrice === undefined) {
      if (indicated === null)
        throw new InvalidRequestError('the desk shows no price for this size right now')
      worstPrice = params.isBuy
        ? (indicated * (10_000n + slippage)) / 10_000n
        : (indicated * (10_000n - slippage)) / 10_000n + 1n
    }
    let marginBps = params.marginBps
    if (marginBps === undefined) {
      const terms = await reader.terms(BigInt(params.symbolId))
      const fx =
        params.symbolId === 1 ? worstPrice : (engine.indicate(1, true, 1_000n) ?? terms.fxHigh)
      // Enough at the worst price the order allows, so that a fill inside it never falls short.
      marginBps =
        minMarginBps(
          params.isBuy ? 'long' : 'short',
          params.size,
          worstPrice,
          fx,
          marginTermsOf(terms),
        ) + 5n
    }
    const order: Order = {
      trader: this.address,
      symbolId: BigInt(params.symbolId),
      isBuy: params.isBuy,
      size: params.size,
      worstPrice,
      marginBps,
      reduceOnly: params.reduceOnly ?? false,
      expiry: BigInt(
        Math.floor(scheduler.now() / 1_000) + Math.ceil(STARTING_VALUES.orderValidityMs / 1_000),
      ),
      nonce: (this.#nonce += 1n),
      originId: this.#originId,
    }
    // With a session open, the session key signs. The wallet is not asked again.
    const signer = this.#sessionKey ?? this.account
    const signature = await signer.sign({ hash: hashOrder(domains.settlement, order) })
    return engine.submitOrder(order, signature)
  }

  position(symbolId: number) {
    return this.#stack.reader.position(this.address, BigInt(symbolId))
  }

  free(): Promise<bigint> {
    return this.#stack.reader.free(this.address)
  }
}
