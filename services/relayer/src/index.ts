import type { Logger, Scheduler } from '@desk/runtime'
import {
  InvalidRequestError,
  NotSentError,
  sendingOf,
  type DeskCalls,
  type DeskReader,
  type SendRequest,
  type SentTransaction,
  type TxSender,
} from '@desk/sdk'
import type { Address } from 'viem'

/** What the other services may ask of the relayer. */
export interface RelayApi {
  /** Whether the relayer is running. If it is not, nothing reaches the chain. */
  readonly alive: () => boolean
  /**
   * Submits a transaction that anyone may submit: a settlement, a signed client request. Only a call to
   * the settlement contract or the vault is taken, and only one that a trial lets through.
   */
  readonly submit: (request: SendRequest) => Promise<SentTransaction>
  /** Gives an address its test collateral, once. */
  readonly faucet: (to: Address) => Promise<SentTransaction>
}

export interface RelayerOptions {
  readonly sender: TxSender
  readonly reader: DeskReader
  readonly calls: DeskCalls
  /** The contracts whose calls the relayer sends for another service: the settlement contract and the vault. */
  readonly relaysTo: readonly Address[]
  readonly scheduler: Scheduler
  readonly logger: Logger
  /** The fewest milliseconds between two faucet requests for one address. */
  readonly faucetCooldownMs?: number
}

/**
 * The most gas a transaction may ask for that another service hands over. The largest the engine has
 * is an interest charge for a full batch of forty accounts, at 5,100,000.
 */
const MOST_GAS_RELAYED = 6_000_000n

/**
 * The relayer: it pays the gas, so that clients only sign.
 *
 * It has no authority. Every transaction it submits either carries the signatures the
 * contracts ask for, or is one that anyone may send. The one thing it alone may do is run
 * the faucet of the test collateral, which the token itself caps at one grant per address.
 */
export class Relayer implements RelayApi {
  readonly #o: RelayerOptions
  readonly #lastFaucet = new Map<string, number>()
  #running = true

  constructor(options: RelayerOptions) {
    this.#o = options
  }

  start(): void {
    this.#running = true
  }

  /** Stops submitting. To everything else this looks like the process being gone. */
  stop(): void {
    this.#running = false
    this.#o.logger.warn('relayer stopped')
  }

  readonly alive = (): boolean => this.#running

  get address(): Address {
    return this.#o.sender.address
  }

  submit = (request: SendRequest): Promise<SentTransaction> =>
    this.#running
      ? this.#o.sender.send(request)
      : Promise.reject(new NotSentError(request.label, 'the relayer is not running'))

  /**
   * Sends what another service hands over.
   *
   * The relayer's key pays for it, and the service that asks may be in other hands. So the relayer takes
   * the call and little else from the request: it sends only to the contracts it relays to, with a gas
   * limit of the size such a call has, it reads from the call itself whom the transaction is sent for,
   * and it forces nothing. What a trial refuses is not sent, whoever asks.
   */
  relay = (request: SendRequest): Promise<SentTransaction> => {
    const { to, data, label, gas } = request
    const refuse = (why: string): Promise<SentTransaction> => {
      this.#o.logger.warn('the relayer was handed a transaction it does not send', {
        label,
        to,
        why,
      })
      return Promise.reject(new NotSentError(label, why))
    }
    if (!this.#o.relaysTo.some((contract) => contract.toLowerCase() === to.toLowerCase())) {
      return refuse('the relayer sends to the settlement contract and the vault only')
    }
    if (gas !== undefined && gas > MOST_GAS_RELAYED) {
      return refuse(`the relayer sends nothing that asks for more than ${MOST_GAS_RELAYED} gas`)
    }
    return this.submit({
      to,
      data,
      label,
      ...(gas === undefined ? {} : { gas }),
      ...sendingOf(data),
    })
  }

  faucet = async (to: Address): Promise<SentTransaction> => {
    const { scheduler, reader, calls, sender } = this.#o
    if (!this.#running) throw new Error('the relayer is not running')
    const key = to.toLowerCase()
    const last = this.#lastFaucet.get(key)
    const cooldown = this.#o.faucetCooldownMs ?? 10_000
    if (last !== undefined && scheduler.now() - last < cooldown) {
      throw new InvalidRequestError('the faucet was asked for this address a moment ago')
    }
    this.#lastFaucet.set(key, scheduler.now())
    if (await reader.faucetClaimed(to)) {
      throw new InvalidRequestError(
        'this address has had its test collateral: the faucet gives once',
      )
    }
    return sender.send(calls.faucet(to))
  }
}
