import {
  multicall3Abi,
  parseAbi,
  type Abi,
  type Address,
  type ContractFunctionArgs,
  type ContractFunctionName,
  type Hex,
  type PublicClient,
  type ReadContractParameters,
  type ReadContractReturnType,
} from 'viem'
import { collateralAbi, limitsAbi, reconAbi, settlementAbi, vaultAbi } from './abis.generated.ts'
import { MULTICALL3_ADDRESS } from './chain.ts'
import type { Deployment } from './deployment.ts'

/**
 * Tells a scheduler of work that is in flight. A virtual scheduler does not move time on
 * before it is done. The default passes the work through.
 */
export type Track = <T>(work: Promise<T>) => Promise<T>

/** One read of a contract that is waiting to be sent. */
interface Job {
  readonly address: Address
  readonly abi: Abi
  readonly functionName: string
  readonly args: readonly unknown[]
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
}

/**
 * Puts the reads that are asked for together into one request.
 *
 * A provider counts requests, and a decision of the risk kernel needs a dozen facts. Asked
 * for in one go, before the asking code waits for anything, they are one call to the
 * contract that aggregates calls. So they cost one request, and they are all read at the
 * same block: a position and the flag that says whether a fill has settled cannot disagree.
 *
 * Reads that are awaited one after another are still one request each. So whoever needs
 * several asks for all of them first and awaits them afterwards.
 */
class ReadBatcher {
  readonly #client: PublicClient
  readonly #track: Track
  readonly #aggregates: boolean
  #queue: Job[] = []

  constructor(client: PublicClient, track: Track) {
    this.#client = client
    this.#track = track
    this.#aggregates = client.chain?.contracts?.multicall3 !== undefined
  }

  read(job: Omit<Job, 'resolve' | 'reject'>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.#queue.push({ ...job, resolve, reject })
      // Sent once the code that is running now has asked for all it wants: before anything else can happen.
      if (this.#queue.length === 1) {
        queueMicrotask(() => {
          void this.#flush()
        })
      }
    })
  }

  async #flush(): Promise<void> {
    const jobs = this.#queue
    this.#queue = []
    if (!this.#aggregates) {
      for (const job of jobs) {
        this.#track(this.#client.readContract(job)).then(job.resolve, job.reject)
      }
      return
    }
    try {
      // Through the aggregating contract even for one read: a read that reverts comes back as an
      // answer there, and the client library has nothing to load or to look up on the way.
      const results = await this.#track(
        this.#client.multicall({
          contracts: jobs,
          allowFailure: true,
          // One request, however many reads: the provider's bill is per request.
          batchSize: 0,
        }),
      )
      jobs.forEach((job, index) => {
        const result = results[index]
        if (result?.status === 'success') job.resolve(result.result)
        else job.reject(result?.error ?? new Error(`${job.functionName} was not answered`))
      })
    } catch (error) {
      for (const job of jobs) job.reject(error)
    }
  }
}

const keyOf = (address: Address, functionName: string, args: readonly unknown[]): string =>
  `${address}:${functionName}:${args.map(String).join(',')}`

/** What the aggregating contract answers of the block it answers in, beyond what the client library names. */
const blockNumberAbi = parseAbi(['function getBlockNumber() view returns (uint256 blockNumber)'])

/**
 * Reads the contracts' state.
 *
 * The chain is the record of what clients hold. Services read it rather than keep a copy
 * that could drift: a position, a balance or a band is asked for when it is needed. Every
 * read is of the latest block. Reads that are asked for together go out as one request.
 */
export class DeskReader {
  readonly client: PublicClient
  readonly deployment: Deployment
  readonly #batcher: ReadBatcher
  readonly #memo: Map<string, Promise<unknown>> | undefined

  /**
   * @param track A scheduler's `track`. A service hands in its own, so that virtual time
   * waits for each read as a whole.
   */
  constructor(client: PublicClient, deployment: Deployment, track?: Track)
  /** @internal */
  constructor(
    client: PublicClient,
    deployment: Deployment,
    shared: { batcher: ReadBatcher; memo?: Map<string, Promise<unknown>> },
  )
  constructor(
    client: PublicClient,
    deployment: Deployment,
    shared?: Track | { batcher: ReadBatcher; memo?: Map<string, Promise<unknown>> },
  ) {
    this.client = client
    this.deployment = deployment
    if (typeof shared === 'object') {
      this.#batcher = shared.batcher
      this.#memo = shared.memo
    } else {
      this.#batcher = new ReadBatcher(client, shared ?? ((work) => work))
      this.#memo = undefined
    }
  }

  /**
   * A reader for one piece of work, such as the checks of one order. It asks the chain for
   * each fact once: a second ask for the same fact gets the first answer. So the work can
   * name everything it may need at its start, in one request, and then go through its
   * steps as it is written, each step finding its facts already there.
   *
   * It must not outlive the work: its answers are of the moment it was first asked.
   */
  once(): DeskReader {
    return new DeskReader(this.client, this.deployment, {
      batcher: this.#batcher,
      memo: new Map(),
    })
  }

  /**
   * The same reader, without the answers it remembers: what is asked through it now goes into the
   * request that is being made now, and is read anew. Whoever must know of which block an answer is
   * asks for it through this together with `blockOfRead`.
   */
  fresh(): DeskReader {
    return new DeskReader(this.client, this.deployment, { batcher: this.#batcher })
  }

  #read<
    const abi extends Abi,
    name extends ContractFunctionName<abi, 'pure' | 'view'>,
    const args extends ContractFunctionArgs<abi, 'pure' | 'view', name>,
  >(
    parameters: ReadContractParameters<abi, name, args> & { readonly address: Address },
  ): Promise<ReadContractReturnType<abi, name, args>> {
    const { address, abi, functionName } = parameters
    const args = (parameters.args ?? []) as readonly unknown[]
    const ask = (): Promise<unknown> =>
      this.#batcher.read({ address, abi: abi, functionName, args })
    if (!this.#memo) return ask() as Promise<ReadContractReturnType<abi, name, args>>
    const key = keyOf(address, functionName, args)
    let answer = this.#memo.get(key)
    if (!answer) {
      answer = ask()
      this.#memo.set(key, answer)
    }
    return answer as Promise<ReadContractReturnType<abi, name, args>>
  }

  get #limits() {
    return { address: this.deployment.contracts.limits, abi: limitsAbi } as const
  }
  get #settlement() {
    return { address: this.deployment.contracts.settlement, abi: settlementAbi } as const
  }
  get #vault() {
    return { address: this.deployment.contracts.vault, abi: vaultAbi } as const
  }
  get #recon() {
    return { address: this.deployment.contracts.recon, abi: reconAbi } as const
  }
  get #collateral() {
    return { address: this.deployment.contracts.collateral, abi: collateralAbi } as const
  }

  // ------------------------------------------------------------------ limits

  /** Everything a fill in a symbol is judged by, as of the latest block. */
  terms(symbolId: bigint) {
    return this.#read({ ...this.#limits, functionName: 'terms', args: [symbolId] })
  }

  /** A symbol's parameters, state and day. */
  symbol(symbolId: bigint) {
    return this.#read({ ...this.#limits, functionName: 'symbolOf', args: [symbolId] })
  }

  currentDay(): Promise<bigint> {
    return this.#read({ ...this.#limits, functionName: 'currentDay' })
  }

  /** The capital the budgets are a share of. */
  capital(): Promise<bigint> {
    return this.#read({ ...this.#limits, functionName: 'capital' })
  }

  /** The figure the timelock last set for the capital: a statement brings the capital back no higher. */
  capitalCeiling(): Promise<bigint> {
    return this.#read({ ...this.#limits, functionName: 'capitalCeiling' })
  }

  paused(): Promise<boolean> {
    return this.#read({ ...this.#limits, functionName: 'paused' })
  }

  // ------------------------------------------------------------------ settlement

  position(account: Address, symbolId: bigint) {
    return this.#read({
      ...this.#settlement,
      functionName: 'positionOf',
      args: [account, symbolId],
    })
  }

  /**
   * One side of a symbol as the settlement contract keeps it, and whether its count is
   * complete. Nothing opens on a side of a stock whose count is not.
   */
  async side(symbolId: bigint, isLong: boolean) {
    const [side, complete] = await this.#read({
      ...this.#settlement,
      functionName: 'sideOf',
      args: [symbolId, isLong],
    })
    return { ...side, complete }
  }

  /** The lock that stands on an account in a symbol. Its hash is zero if none does. */
  lockOf(account: Address, symbolId: bigint) {
    return this.#read({
      ...this.#settlement,
      functionName: 'lockOf',
      args: [account, symbolId],
    })
  }

  /**
   * What the last lock of a reduction on a position holds: the profit its fill can pay, and the price
   * and FX rate that fill is held to. All zero once it is used or replaced. Whether it still stands,
   * the position says (`reduceUntil`, `reduceUnits`, `lockedFor`).
   */
  reductionHold(account: Address, symbolId: bigint) {
    return this.#read({
      ...this.#settlement,
      functionName: 'reductionHoldOf',
      args: [account, symbolId],
    })
  }

  takeoverBook(symbolId: bigint, isLong: boolean) {
    return this.#read({
      ...this.#settlement,
      functionName: 'takeoverBookOf',
      args: [symbolId, isLong],
    })
  }

  /** The sum of all client positions in a symbol. Positive is long. */
  clientNet(symbolId: bigint): Promise<bigint> {
    return this.#read({
      ...this.#settlement,
      functionName: 'clientNet',
      args: [symbolId],
    })
  }

  /**
   * The clients' net position in a symbol as it stood when a simulated day ended. The daily
   * statement of a day is held against this, so a fill of a later day cannot keep it out.
   */
  clientNetAtEndOf(symbolId: bigint, day: bigint): Promise<bigint> {
    return this.#read({
      ...this.#settlement,
      functionName: 'clientNetAtEndOf',
      args: [symbolId, day],
    })
  }

  /**
   * Budget in use on one side of a symbol, by the contract's count, with what standing locks
   * hold. A stock's side while it is being counted again: the part that is counted so far.
   */
  budgetUsed(symbolId: bigint, side: 'long' | 'short'): Promise<bigint> {
    return this.#read({
      ...this.#settlement,
      functionName: 'budgetUsed',
      args: [symbolId, side === 'long' ? 0n : 1n],
    })
  }

  openNotional(): Promise<bigint> {
    return this.#read({ ...this.#settlement, functionName: 'openNotional' })
  }

  /** How much of an order has been filled. */
  orderFilled(orderHash: Hex): Promise<bigint> {
    return this.#read({
      ...this.#settlement,
      functionName: 'orderFilled',
      args: [orderHash],
    })
  }

  /** Whether a signed fill, or a signed client request, has been used. */
  used(digest: Hex): Promise<boolean> {
    return this.#read({ ...this.#settlement, functionName: 'used', args: [digest] })
  }

  /** The longest a fill may take from being issued to being settled, in seconds. */
  maxSettleDelay(): Promise<bigint> {
    return this.#read({ ...this.#settlement, functionName: 'MAX_SETTLE_DELAY' })
  }

  /** A session key's end and cap. Both zero if it is not registered or was retired. */
  async session(
    trader: Address,
    key: Address,
  ): Promise<{ validUntil: bigint; maxNotionalPerOrder: bigint }> {
    const [validUntil, maxNotionalPerOrder] = await this.#read({
      ...this.#settlement,
      functionName: 'sessions',
      args: [trader, key],
    })
    return { validUntil, maxNotionalPerOrder }
  }

  /** Whether a position may be force-reduced at this price and FX rate. */
  isReducible(account: Address, symbolId: bigint, price: bigint, fxRate: bigint): Promise<boolean> {
    return this.#read({
      ...this.#settlement,
      functionName: 'isReducible',
      args: [account, symbolId, price, fxRate],
    })
  }

  // ------------------------------------------------------------------ vault

  /** A client's collateral that backs no position. */
  free(account: Address): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'free', args: [account] })
  }

  locked(account: Address): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'locked', args: [account] })
  }

  /** A client's pending withdrawal. The amount is zero if there is none. */
  async pendingWithdrawal(account: Address): Promise<{ amount: bigint; readyAt: bigint }> {
    const [amount, readyAt] = await this.#read({
      ...this.#vault,
      functionName: 'withdrawals',
      args: [account],
    })
    return { amount, readyAt }
  }

  /**
   * What an account deposited and has not taken out. A withdrawal pays this first, whenever it is
   * asked for: no pause, allowance or hold refuses it. What is free beyond it is profit.
   */
  netDeposits(account: Address): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'netDeposits', args: [account] })
  }

  /** Whether the vault has taken a signed withdrawal of this digest already: one is taken once. */
  vaultRequestUsed(digest: Hex): Promise<boolean> {
    return this.#read({ ...this.#vault, functionName: 'usedRequest', args: [digest] })
  }

  /** Whether settlement has taken a signed request of this digest already, a top-up or a request to close. */
  settlementRequestUsed(digest: Hex): Promise<boolean> {
    return this.#read({ ...this.#settlement, functionName: 'used', args: [digest] })
  }

  /** Whether settlement has ever registered this session key of the trader's: a key is registered once. */
  sessionKeyUsed(trader: Address, key: Address): Promise<boolean> {
    return this.#read({ ...this.#settlement, functionName: 'sessionKeyUsed', args: [trader, key] })
  }

  /**
   * Profit that withdrawals of the account's were refused: each part with the moment it was refused,
   * oldest first, all of it, and when its oldest part was refused. Two simulated days after its own
   * refusal the account takes a part out without the desk.
   */
  async heldProfit(account: Address): Promise<{
    amount: bigint
    since: bigint
    parts: readonly { readonly amount: bigint; readonly since: bigint }[]
  }> {
    const held = await this.#read({
      ...this.#vault,
      functionName: 'holdsOf',
      args: [account],
    })
    const parts = held
      .filter((part) => part.amount > 0n)
      .map((part) => ({ amount: part.amount, since: part.since }))
    const amount = parts.reduce((sum, part) => sum + part.amount, 0n)
    return { amount, since: parts[0]?.since ?? 0n, parts }
  }

  /** The most profit that may leave the vault in an hour, as it is in force. */
  outflowCap(): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'hourlyOutflowCap' })
  }

  /** Profit that left the vault in the last hour, counted against that allowance. */
  outflowLastHour(): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'outflowLastHour' })
  }

  /** Until when the timelock holds the payment of all profit, in Unix seconds. In the past: it holds none. */
  profitHeldUntil(): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'profitHeldUntil' })
  }

  /**
   * What a client can trade on: free collateral less a pending withdrawal. The request
   * reserves nothing onchain, so the services count it as collateral that is not there.
   */
  async available(account: Address): Promise<bigint> {
    const [free, pending] = await Promise.all([this.free(account), this.pendingWithdrawal(account)])
    return pending.amount >= free ? 0n : free - pending.amount
  }

  /** What the vault's accounts add up to: the clients' collateral, the desk's capital and the insurance fund. */
  vaultAccounted(): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'accounted' })
  }

  /** The collateral tokens the vault holds. Never less than what its accounts add up to. */
  vaultHeld(): Promise<bigint> {
    return this.balanceOf(this.#vault.address)
  }

  deskCapital(): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'deskCapital' })
  }

  insuranceFund(): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'insuranceFund' })
  }

  /**
   * The most desk capital that may become clients' profit in an hour. A fill, a forced action or a
   * night's interest that would pass it does not settle.
   */
  creditCeiling(): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'creditCeiling' })
  }

  /** What became clients' profit in the last hour, counted against that ceiling. */
  creditedLastHour(): Promise<bigint> {
    return this.#read({ ...this.#vault, functionName: 'creditedLastHour' })
  }

  // ------------------------------------------------------------------ attestor

  /** Whether the statement of the day before is in, so that positions can be opened today. */
  upToDate(): Promise<boolean> {
    return this.#read({ ...this.#recon, functionName: 'upToDate' })
  }

  /** The last simulated day on which positions may be opened. */
  openThrough(): Promise<bigint> {
    return this.#read({ ...this.#recon, functionName: 'openThrough' })
  }

  /** Unix time of the last statement, or of the deployment. */
  lastAttestedAt(): Promise<bigint> {
    return this.#read({ ...this.#recon, functionName: 'lastAttestedAt' })
  }

  /** The day of the last statement, and whether there is one at all. */
  async lastAttestedDay(): Promise<bigint | null> {
    const [attested, lastDay] = await Promise.all([
      this.#read({ ...this.#recon, functionName: 'attested' }),
      this.#read({ ...this.#recon, functionName: 'lastDay' }),
    ])
    return attested ? lastDay : null
  }

  /** What the chain keeps of a day's statement: its hash, when it arrived and the capital it reported. */
  async attestationOf(
    day: bigint,
  ): Promise<{ readonly reportHash: Hex; readonly attestedAt: bigint; readonly capital: bigint }> {
    const [reportHash, attestedAt, capital] = await this.#read({
      ...this.#recon,
      functionName: 'records',
      args: [day],
    })
    return { reportHash, attestedAt, capital }
  }

  heartbeatTimeout(): Promise<bigint> {
    return this.#read({ ...this.#recon, functionName: 'HEARTBEAT_TIMEOUT' })
  }

  // ------------------------------------------------------------------ collateral token

  balanceOf(account: Address): Promise<bigint> {
    return this.#read({
      ...this.#collateral,
      functionName: 'balanceOf',
      args: [account],
    })
  }

  permitNonce(account: Address): Promise<bigint> {
    return this.#read({
      ...this.#collateral,
      functionName: 'nonces',
      args: [account],
    })
  }

  faucetClaimed(account: Address): Promise<boolean> {
    return this.#read({
      ...this.#collateral,
      functionName: 'claimed',
      args: [account],
    })
  }

  // ------------------------------------------------------------------ the chain

  /** The time of the latest block, in Unix seconds. */
  async blockTime(): Promise<bigint> {
    return (await this.client.getBlock()).timestamp
  }

  /**
   * The time of the block that the answers asked for with it are of, in Unix seconds: it goes out in the
   * same request. Whoever dates something by what it has just read of the chain dates it with this, and
   * not with its own clock, which may be a second ahead of the chain's.
   */
  timeOfRead(): Promise<bigint> {
    return this.#read({
      address: MULTICALL3_ADDRESS,
      abi: multicall3Abi,
      functionName: 'getCurrentBlockTimestamp',
    })
  }

  /**
   * The number of the block that the answers asked for with it are of: it goes out in the same request,
   * and is never a remembered answer. A service that learns of a change from an event read at another
   * node counts what it reads as current only if it is of the event's block or later.
   */
  blockOfRead(): Promise<bigint> {
    return this.#batcher.read({
      address: MULTICALL3_ADDRESS,
      abi: blockNumberAbi,
      functionName: 'getBlockNumber',
      args: [],
    }) as Promise<bigint>
  }
}

/** What `terms` returns. */
export type Terms = Awaited<ReturnType<DeskReader['terms']>>
/** What `position` returns. */
export type OnchainPosition = Awaited<ReturnType<DeskReader['position']>>
/** What `symbol` returns. */
export type OnchainSymbol = Awaited<ReturnType<DeskReader['symbol']>>
