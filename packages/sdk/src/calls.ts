import {
  encodeFunctionData,
  multicall3Abi,
  parseSignature,
  toFunctionSelector,
  type Abi,
  type Address,
  type Hex,
} from 'viem'
import {
  collateralAbi,
  limitsAbi,
  reconAbi,
  settlementAbi,
  timelockAbi,
  vaultAbi,
} from './abis.generated.ts'
import { MULTICALL3_ADDRESS } from './chain.ts'
import type { Deployment } from './deployment.ts'
import type { SendRequest } from './sender.ts'
import type {
  CloseRequest,
  Fill,
  InterestItem,
  LockId,
  MarginAdd,
  Order,
  OrderLock,
  Session,
  SessionRevoke,
  SymbolStateId,
  Withdraw,
} from './types.ts'

/**
 * The gas limit of one side's count. Measured, a count costs about 106,000 gas and 16,200 for each
 * position, so a side that is full, 700 positions, stays under the 16,777,216 one transaction may use.
 */
const recountGas = (positions: number): bigint => 300_000n + 22_000n * BigInt(positions)

/**
 * The gas limits by which a sending key's least balance is worked out: a fill or a forced action, the
 * day's roll and a statement, each of the last two by how many symbols it carries.
 */
export const GAS_OF = {
  fill: 900_000n,
  rollDay: (symbols: number): bigint => 400_000n + 250_000n * BigInt(symbols),
  attest: (symbols: number): bigint => 600_000n + 150_000n * BigInt(symbols),
}

/** One symbol's line of a day roll. */
export interface DayRoll {
  readonly symbolId: bigint
  /** The previous day's close. It must be inside that day's band. */
  readonly close: bigint
  /** What the exchange takes off the close on an ex-dividend day. */
  readonly exDividend: bigint
}

/** One symbol's line of a daily statement. Positions are in units; positive is long. */
export interface SymbolReport {
  readonly symbolId: bigint
  readonly clientNet: bigint
  readonly hedgeNet: bigint
  readonly deskInventory: bigint
  readonly budgetUsedLong: bigint
  readonly budgetUsedShort: bigint
  readonly mark: bigint
  /**
   * A stock that closed locked at a limit: `LOCK.up` or `LOCK.down`, and `LOCK.none` for any other
   * close and for the index and the currency pair. The contract's `Lock`.
   */
  readonly closedLocked: number
}

/** The selectors of the functions of these names. A name that the contract does not have, or has twice, is a mistake here. */
function selectorsOf(abi: Abi, names: readonly string[]): string[] {
  return names.map((name) => {
    const [found, ...others] = abi.filter((item) => item.type === 'function' && item.name === name)
    if (found?.type !== 'function' || others.length > 0) {
      throw new Error(`the contract has not exactly one function ${name}`)
    }
    return toFunctionSelector(found)
  })
}

/** What cuts risk or keeps the day: a forced action, a takeover, a tightening, the day's roll, an announcement. */
const SENT_FIRST = new Set([
  ...selectorsOf(settlementAbi, [
    'lockReduction',
    'forceReduce',
    'lockBudgetReduction',
    'reduceForBudget',
    'takeOver',
    'settleTakeover',
  ]),
  ...selectorsOf(limitsAbi, [
    'rollDay',
    'announceNextBand',
    'setExpandedLimit',
    'tightenState',
    'tightenLimit',
    'pause',
  ]),
])

/**
 * A fill that the desk has hedged before it is sent, and that is not among what cuts risk: the fill of
 * an order that is locked onchain, and the desk's answer to a client's request to close.
 */
const HEDGED_ALREADY = new Set(selectorsOf(settlementAbi, ['settleLocked', 'closeOnRequest']))
/**
 * The desk's answer to a client's request to close, which waits behind the desk's other transactions:
 * anybody can bring one about with a transaction of their own, and the fill of a locked order has seconds.
 */
const ON_REQUEST = new Set(selectorsOf(settlementAbi, ['closeOnRequest']))
/** The lock of a close on request, made before its hedge: an answer to a request, with nothing hedged yet. */
const ON_REQUEST_FIRST = new Set(selectorsOf(settlementAbi, ['lockCloseOnRequest']))

/** What the desk only relays: a client signed it, or anybody may send it for a client. */
const SENT_FOR_A_CLIENT = new Set([
  ...selectorsOf(settlementAbi, [
    'requestCloseFor',
    'addMarginFor',
    'registerSession',
    'revokeSessionFor',
  ]),
  ...selectorsOf(vaultAbi, ['depositWithPermit', 'requestWithdrawFor', 'executeWithdraw']),
  ...selectorsOf(collateralAbi, ['faucet']),
])

/**
 * Whom a transaction is sent for, read from the call itself.
 *
 * What cuts risk or keeps the day is sent first and may pay the higher fee. The fill of an order
 * that is locked, and a close on a client's request, may pay the higher fee too: the desk has hedged
 * them. The fill of a locked order keeps its place among the desk's own, and a close on request waits
 * behind them, its lock as well, which has nothing hedged and pays the ordinary fee. What the desk only
 * relays for a client waits behind all of the desk's transactions.
 * Every transaction that `deskCalls` builds is marked by this, and the relayer marks by it again
 * what reaches it from another service: it does not take a caller's word for which is which.
 */
export function sendingOf(
  data: Hex,
): Pick<SendRequest, 'urgent' | 'hedged' | 'onRequest' | 'forClient'> {
  const selector = data.slice(0, 10).toLowerCase()
  if (SENT_FIRST.has(selector)) return { urgent: true }
  if (ON_REQUEST.has(selector)) return { hedged: true, onRequest: true }
  if (ON_REQUEST_FIRST.has(selector)) return { onRequest: true }
  if (HEDGED_ALREADY.has(selector)) return { hedged: true }
  if (SENT_FOR_A_CLIENT.has(selector)) return { forClient: true }
  return {}
}

/** Marks every transaction that a builder returns with whom it is sent for. Call data for the timelock is left as it is. */
function marked<T extends Record<string, (...args: never[]) => SendRequest | Hex>>(builders: T): T {
  const out: Record<string, unknown> = {}
  for (const [name, build] of Object.entries(builders)) {
    out[name] = (...args: never[]): SendRequest | Hex => {
      const built = build(...args)
      return typeof built === 'string' ? built : { ...built, ...sendingOf(built.data) }
    }
  }
  return out as T
}

/**
 * The transactions of the protocol, ready to send. Each function returns where the call
 * goes, its data, a label for the log and a gas limit that fits it.
 */
export function deskCalls(deployment: Deployment) {
  const { settlement, vault, limits, recon, collateral, timelock } = deployment.contracts
  return marked({
    // ---------------------------------------------------------------- anyone, in practice the relayer
    settle: (
      order: Order,
      clientSig: Hex,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'settle',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'settle',
        args: [order, clientSig, fill, deskSig, riskSig],
      }),
    }),
    /** Locks a part of a client's order before the desk hedges it. */
    lock: (
      order: Order,
      clientSig: Hex,
      orderLock: OrderLock,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'lock',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'lock',
        args: [order, clientSig, orderLock, deskSig, riskSig],
      }),
    }),
    /** Settles the fill of a locked order, after the hedge: the desk's two signatures and nothing of the client. */
    settleLocked: (
      order: Order,
      orderLock: OrderLock,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'settleLocked',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'settleLocked',
        args: [order, orderLock, fill, deskSig, riskSig],
      }),
    }),
    /** Ends a lock before its time is over, with the desk signer's signature over it. */
    releaseLockEarly: (account: Address, symbolId: bigint, deskSig: Hex): SendRequest => ({
      to: settlement,
      label: 'releaseLockEarly',
      gas: 400_000n,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'releaseLockEarly',
        args: [account, symbolId, deskSig],
      }),
    }),
    /** Ends a lock whose time is over. Anyone may. */
    releaseLock: (account: Address, symbolId: bigint): SendRequest => ({
      to: settlement,
      label: 'releaseLock',
      gas: 400_000n,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'releaseLock',
        args: [account, symbolId],
      }),
    }),
    /**
     * Locks a reduction by force before the desk closes its hedge for it: `fill` carries no hedge, the
     * most units the reduction may take, and the price and rate at which the position is under-margined.
     */
    lockReduction: (
      account: Address,
      symbolId: bigint,
      nonce: bigint,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'lockReduction',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'lockReduction',
        args: [account, symbolId, nonce, fill, deskSig, riskSig],
      }),
    }),
    /**
     * Locks a reduction for the budget before the desk closes its hedge for it: `fill` carries no hedge
     * and the most units the reduction may take, which is no more than the position's share.
     */
    lockBudgetReduction: (
      account: Address,
      symbolId: bigint,
      nonce: bigint,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'lockBudgetReduction',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'lockBudgetReduction',
        args: [account, symbolId, nonce, fill, deskSig, riskSig],
      }),
    }),
    /**
     * Locks a close on request before the desk closes its hedge for it, while the request stands: `fill`
     * carries no hedge and the most units the close may take. It waits in the line as an answer to a
     * request does, and nothing is hedged yet, so it pays the ordinary fee.
     */
    lockCloseOnRequest: (
      account: Address,
      symbolId: bigint,
      nonce: bigint,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'lockCloseOnRequest',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'lockCloseOnRequest',
        args: [account, symbolId, nonce, fill, deskSig, riskSig],
      }),
    }),
    forceReduce: (
      account: Address,
      symbolId: bigint,
      nonce: bigint,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'forceReduce',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'forceReduce',
        args: [account, symbolId, nonce, fill, deskSig, riskSig],
      }),
    }),
    /** Closes a position, or part of it, whose owner asked the desk to close it. */
    closeOnRequest: (
      account: Address,
      symbolId: bigint,
      nonce: bigint,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'closeOnRequest',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'closeOnRequest',
        args: [account, symbolId, nonce, fill, deskSig, riskSig],
      }),
    }),
    /** Reduces a position on a side that stands over its budget, by no more than its share. */
    reduceForBudget: (
      account: Address,
      symbolId: bigint,
      nonce: bigint,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'reduceForBudget',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'reduceForBudget',
        args: [account, symbolId, nonce, fill, deskSig, riskSig],
      }),
    }),
    takeOver: (
      account: Address,
      symbolId: bigint,
      nonce: bigint,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'takeOver',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'takeOver',
        args: [account, symbolId, nonce, fill, deskSig, riskSig],
      }),
    }),
    settleTakeover: (
      symbolId: bigint,
      isLong: boolean,
      nonce: bigint,
      fill: Fill,
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'settleTakeover',
      gas: GAS_OF.fill,
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'settleTakeover',
        args: [symbolId, isLong, nonce, fill, deskSig, riskSig],
      }),
    }),
    chargeInterest: (
      day: bigint,
      items: readonly InterestItem[],
      deskSig: Hex,
      riskSig: Hex,
    ): SendRequest => ({
      to: settlement,
      label: 'chargeInterest',
      gas: 300_000n + 120_000n * BigInt(items.length),
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'chargeInterest',
        args: [day, items, deskSig, riskSig],
      }),
    }),
    /** Asks the desk to close a position, or takes the request back, with the client's signature. */
    requestCloseFor: (request: CloseRequest, signature: Hex): SendRequest => ({
      to: settlement,
      label: 'requestCloseFor',
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'requestCloseFor',
        args: [request, signature],
      }),
    }),
    addMarginFor: (request: MarginAdd, signature: Hex): SendRequest => ({
      to: settlement,
      label: 'addMarginFor',
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'addMarginFor',
        args: [request, signature],
      }),
    }),
    registerSession: (session: Session, traderSig: Hex): SendRequest => ({
      to: settlement,
      label: 'registerSession',
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'registerSession',
        args: [session, traderSig],
      }),
    }),
    revokeSessionFor: (revocation: SessionRevoke, signature: Hex): SendRequest => ({
      to: settlement,
      label: 'revokeSessionFor',
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'revokeSessionFor',
        args: [revocation, signature],
      }),
    }),
    depositWithPermit: (
      owner: Address,
      amount: bigint,
      deadline: bigint,
      permitSig: Hex,
    ): SendRequest => {
      // A wallet writes the recovery byte as 27 or 28, or as 0 or 1. The token takes 27 or 28.
      const { r, s, yParity } = parseSignature(permitSig)
      return {
        to: vault,
        label: 'depositWithPermit',
        data: encodeFunctionData({
          abi: vaultAbi,
          functionName: 'depositWithPermit',
          args: [owner, amount, deadline, 27 + yParity, r, s],
        }),
      }
    },
    requestWithdrawFor: (request: Withdraw, signature: Hex): SendRequest => ({
      to: vault,
      label: 'requestWithdrawFor',
      data: encodeFunctionData({
        abi: vaultAbi,
        functionName: 'requestWithdrawFor',
        args: [request, signature],
      }),
    }),
    executeWithdraw: (trader: Address): SendRequest => ({
      to: vault,
      label: 'executeWithdraw',
      data: encodeFunctionData({ abi: vaultAbi, functionName: 'executeWithdraw', args: [trader] }),
    }),

    // ---------------------------------------------------------------- the relayer, as the faucet's operator
    faucet: (to: Address): SendRequest => ({
      to: collateral,
      label: 'faucet',
      data: encodeFunctionData({ abi: collateralAbi, functionName: 'faucet', args: [to] }),
    }),

    // ---------------------------------------------------------------- the risk signer
    rollDay: (day: bigint, rolls: readonly DayRoll[]): SendRequest => ({
      to: limits,
      label: 'rollDay',
      gas: GAS_OF.rollDay(rolls.length),
      data: encodeFunctionData({ abi: limitsAbi, functionName: 'rollDay', args: [day, rolls] }),
    }),
    /** `exDividend`: what the exchange takes off the close if tomorrow is an ex-dividend day. Zero otherwise. */
    announceNextBand: (
      items: readonly { symbolId: bigint; provisionalClose: bigint; exDividend: bigint }[],
    ): SendRequest => ({
      to: limits,
      label: 'announceNextBand',
      gas: 300_000n + 120_000n * BigInt(items.length),
      data: encodeFunctionData({ abi: limitsAbi, functionName: 'announceNextBand', args: [items] }),
    }),
    /**
     * Has a symbol counted from the price of the moment: the sides of a stock that the scenario
     * from it is worse for are due, and the settlement contract opens nothing further out before
     * they are counted. For the index it raises the price its notional is taken at, and for the
     * currency pair it lowers the rate that every loss in yen is counted at.
     */
    markStep: (symbolId: bigint, price: bigint): SendRequest => ({
      to: limits,
      label: 'markStep',
      data: encodeFunctionData({
        abi: limitsAbi,
        functionName: 'markStep',
        args: [symbolId, price],
      }),
    }),
    setExpandedLimit: (symbolId: bigint, upSide: boolean): SendRequest => ({
      to: limits,
      label: 'setExpandedLimit',
      data: encodeFunctionData({
        abi: limitsAbi,
        functionName: 'setExpandedLimit',
        args: [symbolId, upSide],
      }),
    }),
    tightenState: (symbolId: bigint, state: SymbolStateId, lock: LockId): SendRequest => ({
      to: limits,
      label: 'tightenState',
      data: encodeFunctionData({
        abi: limitsAbi,
        functionName: 'tightenState',
        args: [symbolId, state, lock],
      }),
    }),
    /** Lowers the capital the budgets are a share of. The risk signer may do that at once. */
    tightenCapital: (capital: bigint): SendRequest => ({
      to: limits,
      label: 'tightenLimit(capital)',
      // The first of the limits the contract names is capital.
      data: encodeFunctionData({
        abi: limitsAbi,
        functionName: 'tightenLimit',
        args: [0, 0n, capital],
      }),
    }),
    pause: (): SendRequest => ({
      to: limits,
      label: 'pause',
      data: encodeFunctionData({ abi: limitsAbi, functionName: 'pause' }),
    }),

    // ---------------------------------------------------------------- anyone
    /**
     * Has positions of one side of a symbol counted against the count of the moment, and the
     * side held against its caps. A stock's side takes no opening until every position of it
     * is counted. A side holds no more positions than one call can count: about 104,000 gas
     * and 16,200 for each position.
     */
    recount: (symbolId: bigint, isLong: boolean, accounts: readonly Address[]): SendRequest => ({
      to: settlement,
      label: 'recount',
      gas: recountGas(accounts.length),
      data: encodeFunctionData({
        abi: settlementAbi,
        functionName: 'recount',
        args: [symbolId, isLong, accounts],
      }),
    }),
    /**
     * The count of several sides in one transaction, through the contract that aggregates calls:
     * anyone may count, so it does not matter who the settlement contract sees calling. An
     * announcement starts a count in every stock at once, and one transaction for all of them
     * is one request to send where each side by itself would be one.
     */
    recountSides: (
      sides: readonly { symbolId: bigint; isLong: boolean; accounts: readonly Address[] }[],
    ): SendRequest => ({
      to: MULTICALL3_ADDRESS,
      label: 'recount',
      gas: 100_000n + sides.reduce((sum, side) => sum + recountGas(side.accounts.length), 0n),
      data: encodeFunctionData({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        args: [
          sides.map(({ symbolId, isLong, accounts }) => ({
            target: settlement,
            allowFailure: false,
            callData: encodeFunctionData({
              abi: settlementAbi,
              functionName: 'recount',
              args: [symbolId, isLong, accounts],
            }),
          })),
        ],
      }),
    }),

    // ---------------------------------------------------------------- the attestor
    attest: (
      day: bigint,
      capital: bigint,
      perSymbol: readonly SymbolReport[],
      reportHash: Hex,
    ): SendRequest => ({
      to: recon,
      label: 'attest',
      gas: GAS_OF.attest(perSymbol.length),
      data: encodeFunctionData({
        abi: reconAbi,
        functionName: 'attest',
        args: [day, capital, perSymbol, reportHash],
      }),
    }),

    // ---------------------------------------------------------------- the admin, through the timelock
    /** What the timelock is to do with the limits contract: reopen a symbol. */
    setStateData: (symbolId: bigint, state: SymbolStateId, lock: LockId): Hex =>
      encodeFunctionData({
        abi: limitsAbi,
        functionName: 'setState',
        args: [symbolId, state, lock],
      }),
    unpauseData: (): Hex => encodeFunctionData({ abi: limitsAbi, functionName: 'unpause' }),
    /** What the timelock is to do with the limits contract: give the four roles their keys. */
    setRolesData: (roles: {
      readonly riskSigner: Address
      readonly deskSigner: Address
      readonly attestor: Address
      readonly guardian: Address
    }): Hex => encodeFunctionData({ abi: limitsAbi, functionName: 'setRoles', args: [roles] }),
    /**
     * What the timelock is to do with the limits contract: set the capital the budgets are a
     * share of. This is the only way to raise it.
     */
    setCapitalData: (capital: bigint): Hex =>
      encodeFunctionData({
        abi: limitsAbi,
        functionName: 'setLimit',
        // The first of the limits the contract names is capital.
        args: [0, 0n, capital],
      }),
    timelockSchedule: (
      target: Address,
      data: Hex,
      salt: Hex,
      delaySeconds: bigint,
    ): SendRequest => ({
      to: timelock,
      label: 'timelock.schedule',
      data: encodeFunctionData({
        abi: timelockAbi,
        functionName: 'schedule',
        args: [target, 0n, data, `0x${'00'.repeat(32)}`, salt, delaySeconds],
      }),
    }),
    timelockExecute: (target: Address, data: Hex, salt: Hex): SendRequest => ({
      to: timelock,
      label: 'timelock.execute',
      data: encodeFunctionData({
        abi: timelockAbi,
        functionName: 'execute',
        args: [target, 0n, data, `0x${'00'.repeat(32)}`, salt],
      }),
    }),
    /** Several changes that the timelock makes in one step, in the order given: all of them or none. */
    timelockScheduleBatch: (
      steps: readonly { readonly target: Address; readonly data: Hex }[],
      salt: Hex,
      delaySeconds: bigint,
    ): SendRequest => ({
      to: timelock,
      label: 'timelock.scheduleBatch',
      data: encodeFunctionData({
        abi: timelockAbi,
        functionName: 'scheduleBatch',
        args: [
          steps.map((step) => step.target),
          steps.map(() => 0n),
          steps.map((step) => step.data),
          `0x${'00'.repeat(32)}`,
          salt,
          delaySeconds,
        ],
      }),
    }),
    timelockExecuteBatch: (
      steps: readonly { readonly target: Address; readonly data: Hex }[],
      salt: Hex,
    ): SendRequest => ({
      to: timelock,
      label: 'timelock.executeBatch',
      data: encodeFunctionData({
        abi: timelockAbi,
        functionName: 'executeBatch',
        args: [
          steps.map((step) => step.target),
          steps.map(() => 0n),
          steps.map((step) => step.data),
          `0x${'00'.repeat(32)}`,
          salt,
        ],
      }),
    }),
  })
}

export type DeskCalls = ReturnType<typeof deskCalls>
