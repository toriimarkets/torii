import {
  createPublicClient,
  custom,
  fallback,
  http,
  type Chain,
  type PublicClient,
  type Transport,
} from 'viem'

/**
 * The two nodes a service of the desk reads the chain through, and what goes to each.
 *
 * The node of the provider's plan takes the checks of the risk kernel, the reads of accounts and
 * pages, the balances, and everything a sender asks and sends: its trial, its key's count of
 * transactions, the transaction, its receipt. A free plan serves logs of the last blocks only.
 * The public endpoint serves logs of blocks of any age, and so the events come from it. When the
 * node of the plan does not answer a read, the read goes to the public endpoint instead.
 *
 * Never to the public endpoint: what is sent, and what a sending must agree with. A key's count
 * of transactions there would not know the transactions waiting at the other node, and a sender
 * that took it would replace one of its own. A trial must see what the node that takes the
 * transaction sees. And no event comes from the node of the plan: an event read at one node and
 * a block number read at another could miss a block's events for good.
 *
 * What an event names is read through the node of the plan, and counts as read only at the
 * event's block or later: the book of positions and the view of the limits see to that.
 *
 * The desk's budget of requests is the node of the plan's, which costs money: what goes there counts, and so does a
 * read that the public endpoint answers in its place. The events, and the reads that no decision of the desk rests on,
 * such as the balances of its keys, go to the public endpoint, which costs nothing and is counted apart.
 */
export interface NodeClients {
  /** Reads: the node of the plan, and the public endpoint when it does not answer. */
  readonly reads: PublicClient
  /** The events: the public endpoint. */
  readonly events: PublicClient
  /** A sender's trial, count, transaction and receipt: the node of the plan, and nothing else. */
  readonly sends: PublicClient
  /**
   * Reads that no decision of the desk rests on, such as the balances of its keys: the public endpoint, counted apart,
   * and the node of the plan when the public endpoint does not answer.
   */
  readonly background: PublicClient
}

/** What the reads never take to the public endpoint, though a sender has a client of its own. */
const NEVER_FALLING_BACK: ReadonlySet<string> = new Set([
  'eth_sendRawTransaction',
  'eth_sendTransaction',
  'eth_getTransactionCount',
  'eth_getLogs',
  'eth_blockNumber',
  'eth_newFilter',
  'eth_getFilterChanges',
])

export interface NodeClientsOptions {
  readonly chain: Chain
  /** The node of the plan. Its address carries the provider's key. */
  readonly rpcUrl: string
  /** The public endpoint: for events, and for reads that the node of the plan does not answer. */
  readonly publicUrl: string
  /**
   * Told of every request that the desk's budget counts: whatever goes to the node of the plan, and a read that the
   * public endpoint answers in its place.
   */
  readonly onRequest?: () => void
  /** Told of every request to the public endpoint that the budget does not count: the events and the background reads. */
  readonly onRequestApart?: () => void
  /** What makes the HTTP requests. A test hands in its own. */
  readonly fetchFn?: typeof fetch
}

/** Whether two addresses of a node are the same one. */
function sameNode(one: string, other: string): boolean {
  try {
    return new URL(one).href === new URL(other).href
  } catch {
    return one === other
  }
}

/** How long one try of a request waits for its answer. */
const REQUEST_TIMEOUT_MS = 10_000
/**
 * The largest answer the services take, set on purpose: 8 MiB, some 13,000 logs at the 625 bytes a log of the vault
 * measures. A stretch of 200 blocks of the desk's own events, or the reads of 400 positions, is far below it; a process of
 * 128 MB took an answer of 10 MB when it was measured. One block of Base Sepolia holds more events of the vault than
 * that, and the chain's public endpoint hands out a block's logs whole however many they are.
 */
const MOST_ANSWER_BYTES = 8 * 1024 * 1024

export function nodeClients(options: NodeClientsOptions): NodeClients {
  const { chain, rpcUrl, publicUrl, onRequest, onRequestApart, fetchFn } = options
  const transportOf = (url: string, counted: (() => void) | undefined): Transport =>
    http(url, {
      // A request made again after a failure is a request like the first, and it is counted.
      retryCount: 1,
      // A try that has no answer in ten seconds fails: no request holds anything up for longer than two of them.
      timeout: REQUEST_TIMEOUT_MS,
      // An answer larger than this is refused by the client before it is taken whole, as a node refuses one: the watch
      // then reads the stretch narrower, a block by contract and by event, and goes past what it cannot read.
      maxResponseBodySize: MOST_ANSWER_BYTES,
      onFetchRequest: () => {
        counted?.()
      },
      ...(fetchFn ? { fetchFn } : {}),
    })
  const plan = transportOf(rpcUrl, onRequest)
  const sends = createPublicClient({ chain, transport: plan })
  // One node for everything when the public endpoint is the node of the plan: then everything costs the plan, and counts.
  if (sameNode(rpcUrl, publicUrl)) return { reads: sends, events: sends, sends, background: sends }
  // A read that the public endpoint answers for the node of the plan counts as the read it stands in for.
  const inPlace = transportOf(publicUrl, onRequest)
  const apart = transportOf(publicUrl, onRequestApart)
  const reads: Transport = (config) => {
    const first = plan(config)
    const either = fallback([plan, inPlace], { rank: false, retryCount: 0 })(config)
    return custom(
      {
        request: ({ method, params }: { method: string; params?: unknown }) =>
          (NEVER_FALLING_BACK.has(method) ? first : either).request({
            method,
            params,
          } as never),
      },
      // Each node is asked again once by its own transport. Nothing here asks a third time.
      { retryCount: 0 },
    )(config)
  }
  return {
    reads: createPublicClient({ chain, transport: reads }),
    events: createPublicClient({ chain, transport: apart }),
    sends,
    background: createPublicClient({
      chain,
      transport: fallback([apart, plan], { rank: false, retryCount: 0 }),
    }),
  }
}
