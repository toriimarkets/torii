import type { Logger, Scheduler, Slot, Store } from '@desk/runtime'
import {
  BaseError,
  FeeCapTooHighError,
  FeeCapTooLowError,
  InsufficientFundsError,
  keccak256,
  TipAboveFeeCapError,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { STARTING_VALUES } from '@desk/params'
import { assertTestnet, blockTimeMs } from './chain.ts'
import { decodeRefusal, refusalText, revertDataOf, type ContractRefusal } from './errors.ts'

/** A transaction to send. */
export interface SendRequest {
  readonly to: Address
  readonly data: Hex
  /** What the transaction does, for the log. */
  readonly label: string
  /** The gas limit. The default is enough for any call of the contracts but a day roll or a statement. */
  readonly gas?: bigint
  /**
   * Send even if a dry run says the transaction will revert. For showing a refusal on
   * the chain: the reverted transaction is the evidence.
   */
  readonly force?: boolean
  /**
   * A transaction that cuts risk or keeps the day: a tightening, a forced action, a takeover,
   * the day's roll, an announcement. It may pay ten times the fee of an ordinary one, and it is
   * sent ahead of whatever waits.
   */
  readonly urgent?: boolean
  /**
   * A fill that the desk has traded for before it is sent: the fill of an order that is locked
   * onchain, and a close on a client's request. A fill that is not sent costs the hedge's way back.
   * It may pay what a transaction that cuts risk may, so that a fee which rose after the hedge does
   * not stop it. It keeps its place in the line, unless it is an answer to a request.
   */
  readonly hedged?: boolean
  /**
   * The desk's answer to a client's request to close. It waits behind the desk's other transactions,
   * the fill of a locked order among them: anybody can ask for one with a transaction of their own, and
   * a lock lasts seconds where a request lasts two simulated days. It goes ahead of what the desk only
   * relays for clients, because its hedge is closed before it is sent too.
   */
  readonly onRequest?: boolean
  /**
   * A request of a client's that the desk only relays: a deposit, a session key, added margin, a
   * withdrawal. It waits behind the desk's own transactions, so that requests which anybody can
   * hand in do not stand in front of a fill that has half a minute to settle.
   */
  readonly forClient?: boolean
}

export interface TxOutcome {
  readonly hash: Hex
  readonly label: string
  readonly status: 'success' | 'reverted'
  readonly blockNumber: bigint
  readonly gasUsed: bigint
}

export interface SentTransaction {
  readonly hash: Hex
  readonly label: string
  /** Resolves when a block has taken the transaction. */
  readonly wait: () => Promise<TxOutcome>
}

/** A dry run said the contracts would refuse the transaction. It was not sent. */
export class WouldRevertError extends Error {
  readonly label: string
  /** The contracts' custom error, if it was one of theirs. */
  readonly refusal: ContractRefusal | undefined

  constructor(label: string, cause: unknown) {
    super(`${label} would revert: ${refusalText(cause)}`, { cause })
    this.name = 'WouldRevertError'
    this.label = label
    this.refusal = decodeRefusal(revertDataOf(cause))
  }
}

/**
 * A transaction was not sent, and it is known that it was not: the key could not sign it,
 * or the node answered that it would not take it. Whoever asked can act on that at once.
 *
 * Any other failure of a send says nothing about the transaction. The node may have it.
 */
export class NotSentError extends Error {
  readonly label: string

  constructor(label: string, cause: unknown) {
    super(
      `${label} was not sent: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)}`,
      { cause },
    )
    this.name = 'NotSentError'
    this.label = label
  }
}

/** Whether the node itself answered a request with an error, as against no answer having come at all. */
function nodeRefused(error: unknown): boolean {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (typeof (cause as { code?: unknown }).code === 'number') return true
  }
  return false
}

/** Whether a node refused a trial for what it offers to pay or can pay, which says nothing about the contracts. */
function aboutTheFee(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false
  return (
    error.walk(
      (cause) =>
        cause instanceof FeeCapTooLowError ||
        cause instanceof FeeCapTooHighError ||
        cause instanceof TipAboveFeeCapError ||
        cause instanceof InsufficientFundsError,
    ) !== null
  )
}

/** A transaction was sent and no block took it in time. */
export class NotMinedError extends Error {
  constructor(label: string, hash: Hex) {
    super(`${label} (${hash}) was not taken into a block in time`)
    this.name = 'NotMinedError'
  }
}

/** What the network asks for a transaction right now is more than this key may pay for it. */
export class FeeAboveCapError extends Error {
  constructor(label: string, baseFee: bigint, cap: bigint) {
    super(`the base fee of ${baseFee} wei is above the ${cap} wei that ${label} may pay`)
    this.name = 'FeeAboveCapError'
  }
}

export interface TxSenderOptions {
  readonly public: PublicClient
  readonly account: PrivateKeyAccount
  readonly chain: Chain
  readonly scheduler: Scheduler
  readonly logger: Logger
  /**
   * Where the sender writes down each transaction, with its number, before it hands it to the node. A
   * sender of the same key that starts with what an earlier one wrote carries on the transactions that no
   * block has taken yet, and numbers its own after them: the node may hold them still, and one of them may
   * be a fill whose hedge is done. Without it, a new sender takes their numbers. One name in it is taken:
   * `sent-` and the key's address.
   */
  readonly store?: Store
}

/** The gas limit of a transaction that names none. */
export const DEFAULT_GAS = 1_200_000n
/** Fees are asked for again after this long. The limit sent is twice the base fee, so a rise in between is covered. */
const FEE_TTL_MS = 15_000
const RECEIPT_TIMEOUT_MS = 120_000
/** The least a transaction tips. An empty block tells of no tip at all. */
const MIN_TIP_WEI = 1_000_000n
/**
 * A transaction that no block has taken after this long is handed to the node again: the same one
 * if its fee is still what the network asks, and one with a higher fee if not. A node forgets a
 * transaction now and then, and every later one of the key then waits behind the gap.
 */
const SEND_AGAIN_AFTER_MS = 20_000
/**
 * The same, sooner, for a transaction that may pay what one which cuts risk may, or that stands in
 * front of one that may: a tightening, or a fill that the desk has hedged already, whose lock has
 * twenty seconds. A block comes every 200 ms, so one that no block took in this long is held up.
 */
const SEND_PRESSING_AGAIN_AFTER_MS = 3_000
/** The most numbers of a gap in the key's count that are filled at one look. */
const MOST_FILLED_AT_ONCE = 4
/**
 * How many numbers a transaction is tried at, where the node refuses it because another transaction of the
 * key holds the number: another sender of the key that is alive as well takes numbers from the same count.
 */
const MOST_TRIES_AT_A_NUMBER = 3

/** One transaction that was sent and that no block is known to have taken yet. */
interface Pending {
  readonly request: SendRequest
  readonly nonce: number
  /** Every hash it was sent under: a higher fee makes a new one. A block takes one of them. */
  readonly hashes: Hex[]
  serialized: Hex
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
}

/** A transaction as the sender writes it down before it hands it to the node. */
interface KeptSent {
  readonly request: SendRequest
  readonly nonce: number
  readonly hashes: readonly Hex[]
  readonly serialized: Hex
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
}

interface Fees {
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
}

/**
 * Who is served first: what cuts risk, then the desk's own, then its answers to requests to close, then
 * what the desk relays for clients.
 */
const rankOf = (request: SendRequest): number =>
  request.urgent ? 0 : request.forClient ? 3 : request.onRequest ? 2 : 1
/** The most a transaction offers for a unit of gas. */
const capOf = (request: SendRequest): bigint =>
  request.urgent || request.hedged
    ? STARTING_VALUES.feeCapWei.urgent
    : STARTING_VALUES.feeCapWei.ordinary
const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b)
const smaller = (a: bigint, b: bigint): bigint => (a < b ? a : b)

/**
 * Sends the transactions of one key, one after another.
 *
 * Every key that sends has one of these: the relayer, the risk signer, the attestor. It
 * numbers the transactions itself, so that several can be on their way at once, and it
 * tries each one first as it will be sent, so that a transaction the contracts would refuse
 * costs no gas and comes back with the reason.
 *
 * It signs here and hands the node a finished transaction, so that a transaction is three
 * requests to the node: the trial, the sending, and the receipt once a block has it.
 *
 * What cuts risk leaves first and may pay more for gas, and no transaction offers more than
 * its cap. A transaction that no block takes is handed to the node again, so that one which
 * the node forgot does not hold every later one of the key behind it, for more if the network
 * asks more, and soon if something that may pay more waits behind it. And a gap in the key's
 * numbers, which a count that the node gave too high leaves, is filled. With a store it writes
 * down each transaction before the node has it, and a sender of the same key that starts with that
 * store carries on what no block took. A transaction that the node refuses because another of the
 * key holds its number, as one of another sender of the key that is alive as well may, is numbered
 * after that one and handed in again, at three numbers at the most.
 *
 * It refuses any chain but Base Sepolia and a local one.
 */
export class TxSender {
  readonly address: Address
  readonly #options: TxSenderOptions
  /** What waits to be sent, with who asked. One is sent at a time: each takes the number after the last. */
  readonly #line: {
    readonly request: SendRequest
    readonly order: number
    readonly resolve: (sent: SentTransaction) => void
    readonly reject: (error: unknown) => void
  }[] = []
  #handedIn = 0
  #serving = false
  #nonce: number | undefined
  #fees: { readonly at: number; readonly baseFee: bigint; readonly tip: bigint } | undefined
  /** Every transaction that was sent and that no block is known to have taken. */
  readonly #pending = new Set<Pending>()
  /** The numbers that a gap in the key's count was filled at, until the chain has gone past them. */
  readonly #gapsFilled = new Set<number>()
  #gapLook: Promise<void> | undefined
  /** The caps that the base fee stands above right now, as last said in the log. */
  readonly #heldBack = new Set<bigint>()
  readonly #minedListeners: ((outcome: TxOutcome) => void)[] = []
  /** Where every transaction that no block is known to have taken is written down, if anywhere. */
  readonly #keptSlot: Slot<readonly KeptSent[]> | undefined
  /** Done once what an earlier sender of the key left waiting is carried on. Nothing is numbered before. */
  readonly #carriedOn: Promise<void>

  constructor(options: TxSenderOptions) {
    assertTestnet(options.chain.id)
    this.#options = options
    this.address = options.account.address
    this.#keptSlot = options.store?.slot<readonly KeptSent[]>(
      `sent-${options.account.address.toLowerCase()}`,
    )
    const left = this.#keptSlot?.read() ?? []
    this.#carriedOn =
      left.length === 0
        ? Promise.resolve()
        : this.#carryOn(left).catch((error: unknown) => {
            options.logger.error(
              'what an earlier sender of this key left waiting is not carried on',
              {
                error: error instanceof Error ? error.message : String(error),
              },
            )
          })
  }

  /**
   * Carries on the transactions that an earlier sender of this key wrote down and that no block has taken:
   * each is watched as if this sender had sent it, handed in again with a higher fee where the network
   * asks more, and this sender's own are numbered after the highest. Without that, a sender that starts
   * again takes the number of the first of them, and a fill whose hedge is done is given up.
   */
  async #carryOn(left: readonly KeptSent[]): Promise<void> {
    const { scheduler, public: client, account, logger } = this.#options
    let taken: number
    try {
      taken = await scheduler.track(
        client.getTransactionCount({ address: account.address, blockTag: 'latest' }),
      )
    } catch (error) {
      // The node cannot be asked. The first send asks it for the count, as a sender without a store does.
      logger.warn('what an earlier sender of this key left waiting could not be looked at', {
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    const waiting = left.filter((one) => one.nonce >= taken)
    const carried: Pending[] = waiting.map((one) => ({
      request: one.request,
      nonce: one.nonce,
      hashes: [...one.hashes],
      serialized: one.serialized,
      maxFeePerGas: one.maxFeePerGas,
      maxPriorityFeePerGas: one.maxPriorityFeePerGas,
    }))
    for (const pending of carried) void this.#follow(pending)
    this.#keep()
    if (carried.length === 0) return
    this.#nonce = Math.max(...carried.map((one) => one.nonce)) + 1
    // Handed in again at once: the node may have forgotten them with the sender, or never had the last.
    for (const pending of carried) await this.#sendAgain(pending)
    logger.warn('transactions that an earlier sender of this key left waiting are carried on', {
      labels: waiting.map((one) => one.request.label),
      nonces: waiting.map((one) => one.nonce),
      from: account.address,
    })
  }

  /** Watches a sent transaction from now on, and forgets it once a block has it or it is given up. */
  #follow(pending: Pending): Promise<TxOutcome> {
    this.#pending.add(pending)
    // Watched from this moment, whether or not anybody waits for it: a transaction that the node forgets
    // would hold every later one of this key behind it.
    const outcome = this.#watch(pending).finally(() => {
      this.#pending.delete(pending)
      this.#keep()
    })
    outcome.catch(() => undefined)
    return outcome
  }

  /** Writes down every transaction that no block is known to have taken. Before it is handed to the node. */
  #keep(): void {
    this.#keptSlot?.write(
      [...this.#pending].map((one) => ({
        request: one.request,
        nonce: one.nonce,
        hashes: [...one.hashes],
        serialized: one.serialized,
        maxFeePerGas: one.maxFeePerGas,
        maxPriorityFeePerGas: one.maxPriorityFeePerGas,
      })),
    )
  }

  /**
   * Sends a transaction and returns once the node has it.
   *
   * Transactions leave one at a time, the most pressing first: what cuts risk, then the desk's
   * own, then its answers to requests to close, then what it relays for clients. Among equals the
   * first handed in goes first.
   * @throws {WouldRevertError} if a dry run says the contracts would refuse it, unless forced.
   * @throws {NotSentError} if it is known not to have been sent, as when the network's fee is
   *   above what this transaction may pay.
   */
  send(request: SendRequest): Promise<SentTransaction> {
    return new Promise<SentTransaction>((resolve, reject) => {
      this.#line.push({ request, order: (this.#handedIn += 1), resolve, reject })
      this.#serve()
    })
  }

  /** Serves the line until it is empty. Whatever is handed in at the same moment is in it before the first is picked. */
  #serve(): void {
    if (this.#serving) return
    this.#serving = true
    queueMicrotask(() => {
      void this.#serveAll()
    })
  }

  async #serveAll(): Promise<void> {
    try {
      for (;;) {
        let next = 0
        for (const [index, one] of this.#line.entries()) {
          const best = this.#line[next]
          if (!best) break
          const before =
            rankOf(one.request) < rankOf(best.request) ||
            (rankOf(one.request) === rankOf(best.request) && one.order < best.order)
          if (before) next = index
        }
        const [waiting] = this.#line.splice(next, 1)
        if (!waiting) return
        try {
          waiting.resolve(await this.#sendNow(waiting.request))
        } catch (error) {
          waiting.reject(error)
        }
      }
    } finally {
      this.#serving = false
    }
  }

  /**
   * Calls `listener` whenever a block has taken a transaction of this key. A service keeps
   * what it has read of the contracts' state, and its own transaction is the commonest
   * reason for that to be out of date.
   */
  onMined(listener: (outcome: TxOutcome) => void): void {
    this.#minedListeners.push(listener)
  }

  /** Sends a transaction and waits for the block that takes it. */
  async sendAndWait(request: SendRequest): Promise<TxOutcome> {
    return (await this.send(request)).wait()
  }

  /**
   * The fee a transaction will offer, once a trial of the transaction at that fee has gone through.
   * @throws {WouldRevertError} if the contracts would refuse it, unless it is forced.
   * @throws {NotSentError} if the network asks more than it may pay, or the node did not say.
   */
  async #feesAfterTrial(request: SendRequest): Promise<Fees> {
    const { public: client, account, scheduler } = this.#options
    for (let readAgain = false; ; readAgain = true) {
      let fees: Fees
      try {
        fees = await this.#feesFor(request.label, capOf(request), 0n)
      } catch (error) {
        // Nothing has left this process yet.
        throw new NotSentError(request.label, error)
      }
      if (request.force) return fees
      try {
        // Tried as the transaction will be: from this key, with its gas limit and at its fee. A contract
        // that is asked for a signature cannot tell this call from the transaction by the gas it is
        // handed or by the price of gas, and what the block would refuse is not sent.
        await scheduler.track(
          client.call({
            account: account.address,
            to: request.to,
            data: request.data,
            gas: request.gas ?? DEFAULT_GAS,
            ...fees,
          }),
        )
        return fees
      } catch (error) {
        // A node that did not answer said nothing about the contracts, and neither did one that will not
        // have the fee or finds the key short of gas. Nothing was sent, and that is all that is known.
        if (!nodeRefused(error)) throw new NotSentError(request.label, error)
        if (!aboutTheFee(error)) throw new WouldRevertError(request.label, error)
        // The fee was read up to a quarter of a minute ago and the network asks more by now. Read again, once.
        if (readAgain) throw new NotSentError(request.label, error)
        this.#fees = undefined
      }
    }
  }

  async #sendNow(request: SendRequest): Promise<SentTransaction> {
    const { account, logger } = this.#options
    // Each step is told to the scheduler as a whole. The client library does work of its own around a
    // request, such as loading code the first time a call reverts, and virtual time must wait for that too.
    const fees = await this.#feesAfterTrial(request)
    // What an earlier sender of the key left waiting keeps its numbers.
    await this.#carriedOn
    for (let tries = 1; ; tries += 1) {
      const handed = await this.#handIn(request, fees)
      if ('hash' in handed) {
        const { pending, hash } = handed
        logger.info('transaction sent', { label: request.label, hash, from: account.address })
        const outcome = this.#follow(pending)
        return { hash, label: request.label, wait: () => outcome }
      }
      if (!handed.numberTaken || tries >= MOST_TRIES_AT_A_NUMBER) {
        throw new NotSentError(request.label, handed.refusal)
      }
      // Another transaction of the key holds the number: one of another sender of this key that is alive as
      // well, or one of this sender's own that the count did not hold. It is numbered after them.
      logger.warn('the node refused a transaction because another of this key holds its number', {
        label: request.label,
        nonce: handed.nonce,
        from: account.address,
      })
    }
  }

  /**
   * Numbers a transaction, signs it, writes it down and hands it to the node, once.
   * @returns What the node took. Or that the node refused it, and whether another transaction of the key
   *   holds its number: then the number after them is the one to try.
   * @throws {NotSentError} if the key's count cannot be had or the key cannot sign.
   * @throws whatever a node that did not answer at all says: the node may have the transaction.
   */
  async #handIn(
    request: SendRequest,
    fees: Fees,
  ): Promise<
    | { readonly pending: Pending; readonly hash: Hex }
    | { readonly refusal: unknown; readonly nonce: number; readonly numberTaken: boolean }
  > {
    const { public: client, account, scheduler } = this.#options
    try {
      this.#nonce ??= this.#after(
        await scheduler.track(
          client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
        ),
      )
    } catch (error) {
      throw new NotSentError(request.label, error)
    }
    const nonce = this.#nonce
    let serialized: Hex
    try {
      serialized = await scheduler.track(this.#sign(request, nonce, fees))
    } catch (error) {
      this.#nonce = undefined
      throw new NotSentError(request.label, error)
    }
    // Written down before it is handed to the node: a sender of this key that starts again carries it on.
    const pending: Pending = {
      request,
      nonce,
      hashes: [keccak256(serialized)],
      serialized,
      ...fees,
    }
    this.#pending.add(pending)
    this.#keep()
    let hash: Hex
    try {
      hash = await scheduler.track(client.sendRawTransaction({ serializedTransaction: serialized }))
    } catch (error) {
      // A node that answered "no" did not take it, unless what it has already is this very transaction. No
      // answer at all says nothing: the node may have it.
      const refused = nodeRefused(error) ? await this.#refusedAt(nonce, serialized) : 'refused'
      if (refused === 'held') {
        hash = keccak256(serialized)
      } else {
        this.#pending.delete(pending)
        this.#keep()
        // The count may be off after a failure. Ask the node again next time, unless it was just asked.
        if (refused !== 'taken') this.#nonce = undefined
        if (!nodeRefused(error)) throw error
        return { refusal: error, nonce, numberTaken: refused === 'taken' }
      }
    }
    if (!pending.hashes.includes(hash)) pending.hashes.push(hash)
    // The next one takes the number after this, unless a transaction that no block took has had the count
    // forgotten meanwhile: then the node is asked.
    if (this.#nonce === nonce) this.#nonce = nonce + 1
    return { pending, hash }
  }

  /**
   * What a refusal of the node at `nonce` was about. The key's count is asked, one request: where it is
   * past the number, another transaction holds it, unless the node holds this very one, which its hash
   * says, one more. A sender of the same key that is alive as well numbers its own from the same count, and
   * one of them is refused at each number they both take.
   * @returns `held` where the node has this transaction already, `taken` where another holds its number,
   *   with the count past it the next to try, and `refused` where the refusal was about something else.
   */
  async #refusedAt(nonce: number, serialized: Hex): Promise<'held' | 'taken' | 'refused'> {
    const { public: client, account, scheduler } = this.#options
    let count: number
    try {
      count = await scheduler.track(
        client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
      )
    } catch {
      return 'refused'
    }
    if (count <= nonce) return 'refused'
    const held = await scheduler.track(
      client.getTransaction({ hash: keccak256(serialized) }).then(
        () => true,
        () => false,
      ),
    )
    if (held) return 'held'
    this.#nonce = this.#after(count)
    return 'taken'
  }

  /**
   * The number to give the next transaction, from the node's count of the key: after every number the node
   * counts, and after every one of this sender's own that no block is known to have taken. A node need not
   * count a transaction that the fee has outgrown, and one that it forgot it cannot: either is handed in
   * again at its own number, and the next takes none of theirs.
   */
  #after(count: number): number {
    let next = count
    for (const one of this.#pending) if (one.nonce >= next) next = one.nonce + 1
    return next
  }

  #sign(request: SendRequest, nonce: number, fees: Fees): Promise<Hex> {
    const { account, chain } = this.#options
    return account.signTransaction({
      type: 'eip1559',
      chainId: chain.id,
      to: request.to,
      data: request.data,
      value: 0n,
      gas: request.gas ?? DEFAULT_GAS,
      nonce,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    })
  }

  /**
   * The fee a transaction offers: twice the base fee and a tip, and never more than a cap.
   *
   * The cap is a parameter: so much for an ordinary transaction, ten times that for one that cuts
   * risk or keeps the day. It bounds what a key can spend in a day, and it bounds the tip: what
   * half of the last block's gas tipped is somebody else's choice, and one transaction in a quiet
   * block would otherwise set what the desk's keys pay.
   * @param atLeast What an earlier sending of the same transaction offered. A node replaces a
   *   transaction only for more.
   * @throws {FeeAboveCapError} if the base fee alone is above the cap: sent all the same, the
   *   transaction would wait, and every later one of the key behind it.
   */
  async #feesFor(label: string, cap: bigint, atLeast: bigint): Promise<Fees> {
    const { scheduler, public: client, logger } = this.#options
    if (!this.#fees || scheduler.now() - this.#fees.at > FEE_TTL_MS) {
      // One request: the base fee of the next block, and what half of the last block's transactions tipped.
      const history = await scheduler.track(
        client.getFeeHistory({ blockCount: 1, rewardPercentiles: [50] }),
      )
      this.#fees = {
        at: scheduler.now(),
        baseFee: history.baseFeePerGas[history.baseFeePerGas.length - 1] ?? 0n,
        tip: history.reward?.[0]?.[0] ?? 0n,
      }
    }
    const { baseFee, tip } = this.#fees
    // Said when it begins and when it is over, and not for every transaction in between.
    const held = baseFee > cap
    if (held !== this.#heldBack.has(cap)) {
      if (held) {
        this.#heldBack.add(cap)
        logger.error('the network asks more for gas than a transaction of this key may pay', {
          baseFeeWei: baseFee,
          capWei: cap,
          first: label,
        })
      } else {
        this.#heldBack.delete(cap)
        logger.info('the network asks no more for gas than a transaction of this key may pay', {
          baseFeeWei: baseFee,
          capWei: cap,
        })
      }
    }
    if (held) throw new FeeAboveCapError(label, baseFee, cap)
    const wantedTip = larger(tip, MIN_TIP_WEI)
    // Twice the base fee, so that a rising base fee does not strand a transaction.
    const maxFeePerGas = smaller(larger(baseFee * 2n + wantedTip, atLeast), cap)
    return { maxFeePerGas, maxPriorityFeePerGas: smaller(wantedTip, maxFeePerGas) }
  }

  /**
   * Follows a transaction until a block has taken it.
   *
   * A receipt is asked for once a block. A transaction that no block has taken for a while is
   * handed to the node again, with a higher fee if the network asks more by now and its cap
   * allows: the node may have forgotten it, or a base fee that rose may have stranded it. That is
   * after twenty seconds, and after three for one that may pay what a transaction which cuts risk
   * may, or that stands in front of one that may. After three seconds, whatever it may pay, and before
   * it is handed in again, the key's count at the chain is asked, and a gap under it is filled. If no
   * block takes it at all, the key's count is asked of the node again before the next one is sent.
   */
  async #watch(pending: Pending): Promise<TxOutcome> {
    const { scheduler, public: client, chain, logger } = this.#options
    const { label } = pending.request
    const deadline = scheduler.now() + RECEIPT_TIMEOUT_MS
    const watchedFrom = scheduler.now()
    let sentAt = watchedFrom
    /** Whether the key's count was looked at for a gap since this transaction was held up. */
    let gapLooked = false
    // A receipt is asked for once a block: no block has the transaction before the next one is produced.
    const everyMs = blockTimeMs(chain.id)
    for (;;) {
      await scheduler.sleep(everyMs)
      // The latest sending first: after a higher fee that is the one a block takes, as a rule.
      for (const hash of [...pending.hashes].reverse()) {
        const receipt = await scheduler.track(
          client.getTransactionReceipt({ hash }).catch(() => null),
        )
        if (!receipt) continue
        const outcome: TxOutcome = {
          hash,
          label,
          status: receipt.status,
          blockNumber: receipt.blockNumber,
          gasUsed: receipt.gasUsed,
        }
        if (receipt.status === 'reverted') logger.warn('transaction reverted', { label, hash })
        for (const listener of this.#minedListeners) listener(outcome)
        return outcome
      }
      const now = scheduler.now()
      if (now >= deadline) {
        // Nobody can say what number the node counts this key at now.
        this.#nonce = undefined
        throw new NotMinedError(label, pending.hashes[0] ?? '0x')
      }
      const pressing = this.#capOfSent(pending) === STARTING_VALUES.feeCapWei.urgent
      const again = now - sentAt >= (pressing ? SEND_PRESSING_AGAIN_AFTER_MS : SEND_AGAIN_AFTER_MS)
      // A gap under it holds up every transaction of the key, whatever each may pay: it is looked for as soon
      // as a transaction is held up, and again whenever one is handed in again.
      if (again || (!gapLooked && now - watchedFrom >= SEND_PRESSING_AGAIN_AFTER_MS)) {
        gapLooked = true
        await this.#fillGap()
      }
      if (again) {
        sentAt = now
        await this.#sendAgain(pending, pressing)
      }
    }
  }

  /**
   * What a transaction that is already sent may pay. Its own cap, as a rule. One that stands in front of
   * a transaction which may pay more may pay what that one may: a key's transactions are taken in the
   * order of their numbers, and neither a tightening nor a fill that the desk has hedged already, whose
   * lock has seconds, must wait behind one that the network's fee has outgrown.
   */
  #capOfSent(pending: Pending): bigint {
    const { urgent } = STARTING_VALUES.feeCapWei
    if (capOf(pending.request) === urgent) return urgent
    if (this.#line.some((one) => capOf(one.request) === urgent)) return urgent
    for (const other of this.#pending) {
      if (other.nonce > pending.nonce && capOf(other.request) === urgent) return urgent
    }
    return capOf(pending.request)
  }

  /**
   * Fills a gap in the key's numbers. A count that the node gave one too high leaves a number to nobody,
   * and no block takes a transaction of the key above it: each would wait out the two minutes of its
   * receipt, and the key would send nothing that is taken meanwhile. So when a transaction of the key is
   * held up, the chain is asked how many of the key's transactions it has taken, and each number between
   * that and the lowest of those still waiting is taken by a transfer of nothing to the key itself. A
   * number that is the key's own waiting transaction's is never one of them.
   */
  #fillGap(): Promise<void> {
    // Transactions that are held up together share one look.
    this.#gapLook ??= this.#fillGapNow().finally(() => {
      this.#gapLook = undefined
    })
    return this.#gapLook
  }

  async #fillGapNow(): Promise<void> {
    const { scheduler, public: client, account, logger } = this.#options
    let lowest: number | undefined
    // The gap holds up everything above it: it may pay what the most pressing of those may.
    let cap: bigint = STARTING_VALUES.feeCapWei.ordinary
    for (const one of this.#pending) {
      if (lowest === undefined || one.nonce < lowest) lowest = one.nonce
      if (capOf(one.request) > cap) cap = capOf(one.request)
    }
    if (lowest === undefined) return
    let taken: number
    try {
      taken = await scheduler.track(
        client.getTransactionCount({ address: account.address, blockTag: 'latest' }),
      )
    } catch {
      return
    }
    for (const nonce of this.#gapsFilled) if (nonce < taken) this.#gapsFilled.delete(nonce)
    const gap: SendRequest = {
      to: account.address,
      data: '0x',
      label: 'a gap in the count',
      gas: 21_000n,
    }
    for (let nonce = taken; nonce < lowest && nonce < taken + MOST_FILLED_AT_ONCE; nonce += 1) {
      if (this.#gapsFilled.has(nonce)) continue
      try {
        const fees = await this.#feesFor(gap.label, cap, 0n)
        const serialized = await scheduler.track(this.#sign(gap, nonce, fees))
        await scheduler.track(client.sendRawTransaction({ serializedTransaction: serialized }))
        this.#gapsFilled.add(nonce)
        logger.warn('a gap in the numbers of this key was filled', {
          nonce,
          lowestWaiting: lowest,
          from: account.address,
        })
      } catch {
        // The node has a transaction of that number after all, or cannot be asked: the next look says.
      }
    }
  }

  /**
   * Hands a transaction to the node once more, for more if the network asks more and its cap allows.
   * @param pressing It may pay what a transaction which cuts risk may, or stands in front of one: the
   *   fee is read again for it if what was read is older than the wait before it was handed in again.
   */
  async #sendAgain(pending: Pending, pressing = false): Promise<void> {
    const { scheduler, public: client, logger } = this.#options
    const { request } = pending
    try {
      const cap = this.#capOfSent(pending)
      if (
        pressing &&
        this.#fees &&
        scheduler.now() - this.#fees.at > SEND_PRESSING_AGAIN_AFTER_MS
      ) {
        this.#fees = undefined
      }
      const asked = await this.#feesFor(request.label, cap, 0n)
      if (asked.maxFeePerGas > pending.maxFeePerGas) {
        // The network asks more than this transaction offers. A node replaces one only for a tenth more of
        // fee and of tip: an eighth more is offered, if the cap has room for it.
        const eighthMore = (value: bigint): bigint => value + value / 8n + 1n
        const raised = await this.#feesFor(request.label, cap, eighthMore(pending.maxFeePerGas))
        if (raised.maxFeePerGas >= eighthMore(pending.maxFeePerGas)) {
          const tip = larger(raised.maxPriorityFeePerGas, eighthMore(pending.maxPriorityFeePerGas))
          pending.maxFeePerGas = raised.maxFeePerGas
          pending.maxPriorityFeePerGas = smaller(tip, raised.maxFeePerGas)
          pending.serialized = await scheduler.track(
            this.#sign(request, pending.nonce, {
              maxFeePerGas: pending.maxFeePerGas,
              maxPriorityFeePerGas: pending.maxPriorityFeePerGas,
            }),
          )
          // Written down before the node has it, as the first sending was.
          pending.hashes.push(keccak256(pending.serialized))
          this.#keep()
        }
      }
      const hash = await scheduler.track(
        client.sendRawTransaction({ serializedTransaction: pending.serialized }),
      )
      if (!pending.hashes.includes(hash)) pending.hashes.push(hash)
      logger.warn('a transaction that no block had taken was sent again', {
        label: request.label,
        hash,
        maxFeePerGas: pending.maxFeePerGas,
      })
    } catch {
      // The node has it already, or has taken another sending of it into a block, or cannot be asked, or
      // the network asks more than it may pay: the next look at the receipts says which.
    }
  }
}
