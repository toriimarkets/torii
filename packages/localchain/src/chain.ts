import { VirtualScheduler, type Scheduler } from '@desk/runtime'
import { MULTICALL3_ADDRESS, testnetChain, type Deployment } from '@desk/sdk'
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  custom,
  parseEther,
  type Address,
  type Chain,
  type PublicClient,
  type TestClient,
  type Transport,
  type WalletClient,
} from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { startAnvil } from './anvil.ts'
import { readArtifact } from './artifacts.ts'
import { deployDesk, type LocalDeploymentOptions } from './deploy.ts'
import { localOperators, type OperatorLabel } from './keys.ts'

/**
 * How many requests of each JSON-RPC method were sent to the node, by who sent them. A
 * read of a contract is counted under `eth_call:` and the four-byte selector of the function.
 */
export type RpcCounts = ReadonlyMap<string, ReadonlyMap<string, number>>

/** A local chain with the system deployed on it. */
export interface LocalChain {
  readonly rpcUrl: string
  readonly chain: Chain
  readonly deployment: Deployment
  readonly operators: Record<OperatorLabel, PrivateKeyAccount>
  /** Requests through it count as work in flight for the scheduler it was built with. */
  readonly transport: Transport
  readonly public: PublicClient
  readonly test: TestClient
  /** A client that signs with `account`. */
  readonly wallet: (account: PrivateKeyAccount) => WalletClient
  /**
   * A reading client and a signing client of their own for one user of the chain: a service,
   * or the clients of the desk. Each service of the desk has its own connection to a node, as
   * it would as a process of its own, and its requests are counted under its name.
   */
  readonly clientsFor: (
    who: string,
    /**
     * Says whether whoever holds this connection is gone, as a process that was killed is. From
     * then on it asks the node nothing more, and hears nothing of what it asked before: every
     * request of it stays without an answer for good.
     */
    gone?: () => boolean,
  ) => {
    readonly public: PublicClient
    readonly wallet: (account: PrivateKeyAccount) => WalletClient
  }
  /**
   * Every request sent so far, by sender and by method. What the chain's own `public`,
   * `test` and `wallet` send is counted under `test`.
   */
  readonly rpcCounts: RpcCounts
  /**
   * Has `listener` told of every request from now on, with who sent it: what a service's own
   * count of its requests to its node is, where each service is a process of its own.
   */
  readonly onRequest: (listener: (who: string) => void) => void
  /** Gives an address test ETH for gas. */
  readonly fundEth: (address: Address, ether?: string) => Promise<void>
  readonly stop: () => Promise<void>
}

/** A local chain whose time is the virtual scheduler's. */
export interface VirtualChain extends LocalChain {
  readonly scheduler: VirtualScheduler
}

export interface LocalChainOptions extends Partial<LocalDeploymentOptions> {
  /** Without virtual time: a block every this many seconds. Default 1, as in an end-to-end run. */
  readonly blockTimeSeconds?: number
}

let requestId = 0

/**
 * One request to the node, from sending it to having its answer read and parsed.
 *
 * The whole of it is what a virtual scheduler must wait for. `fetch` resolves when the
 * headers are in, and a long answer, such as a dozen reads in one call, is still arriving
 * then. A scheduler that took the request for done at that point would move time on while
 * the answer is being read, and a run would no longer be repeatable.
 */
async function ask(url: string, method: string, params: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: (requestId += 1), method, params }),
  })
  const answer = (await response.json()) as {
    result?: unknown
    error?: { code: number; message: string; data?: unknown }
  }
  if (answer.error) {
    // The shape a wallet's provider gives an error: a code, and the revert data if there is any.
    throw Object.assign(new Error(answer.error.message), {
      code: answer.error.code,
      data: answer.error.data,
    })
  }
  return answer.result
}

/**
 * Hands answers back in the order their requests were made.
 *
 * Several requests can be on their way at once: six positions to reduce in one look are six
 * reads, and the node answers them as it pleases. Whatever each answer sets off next would
 * then run in an order that changes from run to run, and with it who gets which price at a
 * provider. On a local chain an answer therefore waits for the answers to every request
 * made before it. The requests still run side by side at the node.
 */
function inOrder(): <T>(work: Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve()
  return <T>(work: Promise<T>): Promise<T> => {
    const before = last
    const mine = work.then(
      async (value) => {
        await before
        return value
      },
      async (error: unknown) => {
        await before
        throw error
      },
    )
    last = mine.catch(() => undefined)
    return mine
  }
}

/** Counts one JSON-RPC request under who sent it. A read of a contract is counted by its function. */
function countRequest(
  counts: Map<string, Map<string, number>>,
  who: string,
  method: string,
  params: unknown,
): void {
  const mine = counts.get(who) ?? new Map<string, number>()
  counts.set(who, mine)
  let key = method
  if (method === 'eth_call' && Array.isArray(params)) {
    const data = (params[0] as { data?: unknown; input?: unknown } | undefined) ?? {}
    const input = typeof data.data === 'string' ? data.data : data.input
    if (typeof input === 'string') key = `eth_call:${input.slice(0, 10)}`
  }
  mine.set(key, (mine.get(key) ?? 0) + 1)
}

/** 2026-11-22 00:00 UTC. Any instant would do: a local chain has no past. */
const DEFAULT_EPOCH = 1_795_305_600

async function build(
  scheduler: Scheduler,
  options: LocalChainOptions,
): Promise<Omit<LocalChain, 'stop'> & { readonly stopNode: () => Promise<void> }> {
  const epoch = options.epoch ?? DEFAULT_EPOCH
  const anvil = await startAnvil({ genesisTimestamp: epoch })
  try {
    const chain = testnetChain(31_337, anvil.rpcUrl)
    const rpcCounts = new Map<string, Map<string, number>>()
    const listeners: ((who: string) => void)[] = []
    const answered = inOrder()
    const never = <T>(): Promise<T> => new Promise<T>(() => undefined)
    const transportFor = (who: string, gone: () => boolean = () => false): Transport =>
      custom(
        {
          request: ({ method, params }: { method: string; params?: unknown }) => {
            if (gone()) return never()
            countRequest(rpcCounts, who, method, params)
            for (const listener of listeners) listener(who)
            return scheduler.track(answered(ask(anvil.rpcUrl, method, params))).then(
              (answer) => (gone() ? never() : answer),
              (error: unknown) =>
                gone()
                  ? never()
                  : Promise.reject(error instanceof Error ? error : new Error(String(error))),
            )
          },
        },
        // A request is made once. The client library asks again, three times, after an error whose kind
        // it does not know, and it knows none that this transport hands it: a trial that the contracts
        // refuse would be four requests here and one at a node that is reached over HTTP.
        { retryCount: 0 },
      )
    const transport = transportFor('test')
    const publicClient = createPublicClient({ chain, transport, pollingInterval: 100 })
    const test = createTestClient({ chain, transport, mode: 'anvil' })
    const wallet = (account: PrivateKeyAccount): WalletClient =>
      createWalletClient({ account, chain, transport })
    const clientsFor: LocalChain['clientsFor'] = (who, gone) => {
      const own = transportFor(who, gone)
      return {
        public: createPublicClient({ chain, transport: own, pollingInterval: 100 }),
        wallet: (account) => createWalletClient({ account, chain, transport: own }),
      }
    }
    const fundEth = (address: Address, ether = '10'): Promise<void> =>
      test.setBalance({ address, value: parseEther(ether) })

    // The contract that makes several reads in one call, where Base Sepolia has it.
    await test.setCode({
      address: MULTICALL3_ADDRESS,
      bytecode: readArtifact('Aggregate3').deployedBytecode,
    })
    // From here on every block is one second after the last, whatever the wall clock says.
    await test.setBlockTimestampInterval({ interval: 1 })
    const operators = localOperators()
    for (const account of Object.values(operators)) await fundEth(account.address)
    const deployment = await deployDesk(
      { public: publicClient, wallet: wallet(operators.deployer) },
      operators,
      { ...options, epoch },
    )
    return {
      rpcUrl: anvil.rpcUrl,
      chain,
      deployment,
      operators,
      transport,
      public: publicClient,
      test,
      wallet,
      clientsFor,
      rpcCounts,
      onRequest: (listener) => {
        listeners.push(listener)
      },
      fundEth,
      stopNode: anvil.stop,
    }
  } catch (error) {
    await anvil.stop()
    throw error
  }
}

/**
 * Starts a local chain in real time, with the system deployed and a block every second.
 * The desk as five processes runs on it.
 *
 * The chain's time is the wall clock's from here on, as on a public chain. While the system is
 * deployed every block is a second after the last, so the deployment leaves the chain as many
 * seconds past its first block as it took blocks. An epoch a minute or two in the past leaves
 * room for that: the next block is then stamped with the time of this moment. With an epoch
 * of this moment the chain would run ahead of every clock that signs for it, and a client's
 * order would be over, by the chain's time, before it could be locked.
 */
export async function startLocalChain(
  scheduler: Scheduler,
  options: LocalChainOptions = {},
): Promise<LocalChain> {
  const { stopNode, ...built } = await build(scheduler, options)
  await built.test.removeBlockTimestampInterval()
  const latest = await built.public.getBlock()
  const now = BigInt(Math.floor(scheduler.now() / 1_000))
  if (now > latest.timestamp) await built.test.setNextBlockTimestamp({ timestamp: now })
  await built.test.setAutomine(false)
  await built.test.setIntervalMining({ interval: options.blockTimeSeconds ?? 1 })
  return { ...built, stop: stopNode }
}

/**
 * Starts a local chain in virtual time, with the system deployed.
 *
 * The chain produces one block for every second of the scheduler's time, stamped with that
 * second, and takes into it what was sent since the block before. Nothing happens between
 * two calls of `scheduler.advanceTo`. Simulated day 0 opened a few seconds before the
 * scheduler's first instant: the deployment took those.
 */
export async function startVirtualChain(options: LocalChainOptions = {}): Promise<VirtualChain> {
  // The scheduler does not exist until the chain's time is known. Deployment needs none.
  const later: { scheduler?: VirtualScheduler } = {}
  const track: Scheduler['track'] = (work) => later.scheduler?.track(work) ?? work
  const { stopNode, ...built } = await build({ track } as Scheduler, options)

  await built.test.removeBlockTimestampInterval()
  await built.test.setAutomine(false)
  const latest = await built.public.getBlock()
  const startSeconds = Number(latest.timestamp) + 1
  const virtual = new VirtualScheduler(startSeconds * 1_000)
  later.scheduler = virtual

  let stopped = false
  const mineAt = (seconds: number): void => {
    virtual.setTimeout(
      () => {
        if (stopped) return
        virtual.spawn(async () => {
          // One request for the block and its time. A day has 1,800 of them.
          await built.test.request({
            method: 'evm_mine',
            params: [{ timestamp: seconds }],
          } as never)
        })
        mineAt(seconds + 1)
      },
      seconds * 1_000 - virtual.now(),
    )
  }
  mineAt(startSeconds + 1)

  return {
    ...built,
    scheduler: virtual,
    stop: async () => {
      stopped = true
      await stopNode()
    },
  }
}
