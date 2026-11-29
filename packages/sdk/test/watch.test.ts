import { memoryLogger, VirtualScheduler, type Slot } from '@desk/runtime'
import {
  encodeAbiParameters,
  encodeEventTopics,
  toEventSelector,
  type AbiEvent,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from 'viem'
import { describe, expect, it } from 'vitest'
import { limitsAbi, reconAbi, settlementAbi, vaultAbi } from '../src/abis.generated.ts'
import { readDeployment } from '../src/deployment.ts'
import { ChainWatch, type WatchCursor } from '../src/watch.ts'

const deployment = readDeployment(84_532)

const ACCOUNT = `0x${'ab'.repeat(20)}` as const
const SETTLEMENT = deployment.contracts.settlement.toLowerCase()
const LIMITS = deployment.contracts.limits.toLowerCase()
const VAULT = deployment.contracts.vault.toLowerCase()
const RECON = deployment.contracts.recon.toLowerCase()
const eventsOf = (abi: readonly { readonly type: string }[]): AbiEvent[] =>
  abi.filter((item): item is AbiEvent => item.type === 'event')
/** Each contract of the desk with the selectors of its events: what a block holds that the watch must read. */
const CONTRACTS = [
  { address: SETTLEMENT, abi: settlementAbi },
  { address: LIMITS, abi: limitsAbi },
  { address: VAULT, abi: vaultAbi },
  { address: RECON, abi: reconAbi },
].map(({ address, abi }) => ({
  address,
  topics: eventsOf(abi).map((event) => toEventSelector(event)),
}))
const deposited = eventsOf(vaultAbi).find((event) => event.name === 'Deposited')
if (!deposited) throw new Error('the vault logs no deposits')
const DEPOSITED = toEventSelector(deposited)

/** A request to close in `symbolId`, as the settlement contract logs it in `block`. */
function closeRequested(block: bigint, symbolId: bigint): Log {
  return {
    address: deployment.contracts.settlement,
    topics: encodeEventTopics({
      abi: settlementAbi,
      eventName: 'CloseRequested',
      args: { account: ACCOUNT, symbolId },
    }),
    data: '0x',
    blockNumber: block,
    blockHash: `0x${block.toString(16).padStart(64, '0')}`,
    transactionHash: `0x${symbolId.toString(16).padStart(64, '0')}`,
    transactionIndex: 0,
    logIndex: 0,
    removed: false,
  } as unknown as Log
}

/** A vault's event `eventName` of `ACCOUNT` in `block`, for an amount. */
function ofTheVault(block: bigint, eventName: 'Deposited' | 'Withdrawn', logIndex: number): Log {
  return {
    address: deployment.contracts.vault,
    topics: encodeEventTopics({ abi: vaultAbi, eventName, args: { trader: ACCOUNT } }),
    data: encodeAbiParameters([{ type: 'uint256' }], [5_000_000n]),
    blockNumber: block,
    blockHash: `0x${block.toString(16).padStart(64, '0')}`,
    transactionHash: `0x${(block * 1_000n + BigInt(logIndex)).toString(16).padStart(64, '0')}`,
    transactionIndex: logIndex,
    logIndex,
    removed: false,
  } as unknown as Log
}

/**
 * A request for logs as the node got it: the stretch, the one contract and the one event it was for, if it was, and
 * whether it asked up to the latest block.
 */
interface Asked {
  readonly from: bigint
  readonly to: bigint
  readonly address?: string
  readonly topic?: Hex
  readonly latest?: true
}

/**
 * A node of the events whose latest block is `latest`, holding `logs`. It refuses every request `refuses` names: as too
 * large when it says `true`, and with the error it gives otherwise. It writes down each request it gets, whether it
 * answered, and how many requests were on their way when it came. A request for one contract, or for one event of it, is
 * answered with that contract's logs, or that event's, as a node does. With `later`, an answer comes a turn later.
 */
function nodeOf(
  latest: bigint | (() => bigint),
  refuses: (asked: Asked) => boolean | Error,
  logs: readonly Log[] = [],
  { later = false }: { readonly later?: boolean } = {},
) {
  const latestNow = (): bigint => (typeof latest === 'bigint' ? latest : latest())
  const asked: (Asked & { readonly served: boolean; readonly onTheirWay: number })[] = []
  let onTheirWay = 0
  const inTime = <T>(answer: () => Promise<T>): Promise<T> => {
    if (!later) return answer()
    onTheirWay += 1
    return new Promise<void>((resolve) => {
      setImmediate(resolve)
    })
      .then(answer)
      .finally(() => {
        onTheirWay -= 1
      })
  }
  const client = {
    getBlockNumber: () => Promise.resolve(latestNow()),
    getLogs: ({
      address,
      event,
      fromBlock,
      toBlock,
    }: {
      address?: Address | readonly Address[]
      event?: AbiEvent
      fromBlock: bigint
      toBlock: bigint | 'latest'
    }) => {
      const to = toBlock === 'latest' ? latestNow() : toBlock
      const one = typeof address === 'string' ? address.toLowerCase() : undefined
      const topic = event ? toEventSelector(event) : undefined
      const request: Asked = {
        from: fromBlock,
        to,
        ...(one === undefined ? {} : { address: one }),
        ...(topic === undefined ? {} : { topic }),
        ...(toBlock === 'latest' ? { latest: true as const } : {}),
      }
      const refusal = refuses(request)
      const served = refusal === false
      asked.push({ ...request, served, onTheirWay })
      return inTime(() =>
        served
          ? Promise.resolve(
              logs.filter(
                (log) =>
                  log.blockNumber !== null &&
                  log.blockNumber >= fromBlock &&
                  log.blockNumber <= to &&
                  (one === undefined || log.address.toLowerCase() === one) &&
                  (topic === undefined || log.topics[0] === topic),
              ),
            )
          : Promise.reject(refusal === true ? new Error('the answer is too large') : refusal),
      )
    },
  } as unknown as PublicClient
  return { client, asked }
}

/** Whether a request covers `block` of one contract's one event. */
const covers = (one: Asked, block: bigint, address: string, topic: Hex): boolean =>
  one.from <= block &&
  one.to >= block &&
  (one.address === undefined || one.address === address) &&
  (one.topic === undefined || one.topic === topic)

/**
 * What `work` gives, `ms` of the scheduler's time after it was asked for. The scheduler tracks a request by one function
 * for both of its ends and moves no time while one is on its way: it is shown the answer at once, and whoever awaits the
 * request gets it once the time has come.
 */
function later<T>(scheduler: VirtualScheduler, ms: number, work: Promise<T>): Promise<T> {
  work.catch(() => undefined)
  const waited = work.then(
    async (value) => {
      await scheduler.sleep(ms)
      return value
    },
    async (error: unknown) => {
      await scheduler.sleep(ms)
      throw error
    },
  )
  waited.catch(() => undefined)
  const answer = {
    then: (onDone: unknown, onFailed: unknown) =>
      (onDone === onFailed ? work : waited).then(onDone as never, onFailed as never),
    catch: (onFailed: unknown) => waited.catch(onFailed as never),
    finally: (onEnd: unknown) => waited.finally(onEnd as never),
  }
  return answer as unknown as Promise<T>
}

/** `node`'s client, with the answers to the requests `takes` names coming that many ms of `scheduler`'s time late. */
function slowed(
  node: ReturnType<typeof nodeOf>,
  scheduler: VirtualScheduler,
  takes: (asked: ReturnType<typeof nodeOf>['asked'][number]) => number,
): PublicClient {
  const { client } = node
  return {
    ...client,
    getLogs: (args: Parameters<PublicClient['getLogs']>[0]) => {
      const answer = client.getLogs(args)
      const asked = node.asked.at(-1)
      const ms = asked ? takes(asked) : 0
      return ms > 0 ? later(scheduler, ms, answer) : answer
    },
  } as unknown as PublicClient
}

function watchOn(
  client: PublicClient,
  fromBlock: bigint,
  cursor?: Slot<WatchCursor>,
  scheduler = new VirtualScheduler(1_000_000),
) {
  const { logger, lines } = memoryLogger()
  const watch = new ChainWatch({
    client,
    deployment,
    scheduler,
    logger,
    maxRangeBlocks: 200n,
    fromBlock,
    ...(cursor ? { cursor } : {}),
  })
  const told: bigint[] = []
  watch.onPassed((block) => {
    told.push(block)
  })
  return { watch, scheduler, lines, told }
}

/** One look, with virtual time moved on while it waits to ask again. Returns what it failed with, if it did. */
async function lookOnce(watch: ChainWatch, scheduler: VirtualScheduler): Promise<unknown> {
  let failed: unknown
  const looking = watch.look().catch((error: unknown) => {
    failed = error
  })
  await scheduler.advanceTo(scheduler.now() + 60_000)
  await looking
  return failed
}

/** The blocks of `from` to `to` of which some event of some contract was in no answered request. */
function unread(asked: ReturnType<typeof nodeOf>['asked'], from: bigint, to: bigint): bigint[] {
  const served = asked.filter((one) => one.served)
  const out: bigint[] = []
  for (let block = from; block <= to; block += 1n) {
    const whole = CONTRACTS.every(({ address, topics }) =>
      topics.every((topic) => served.some((one) => covers(one, block, address, topic))),
    )
    if (!whole) out.push(block)
  }
  return out
}

describe('a stretch of blocks whose logs the node does not serve', () => {
  it('is read narrower, down to the one block it will not serve, which the watch goes past and says so', async () => {
    const node = nodeOf(1_400n, ({ from, to }) => from <= 1_234n && to >= 1_234n)
    const { watch, scheduler, lines, told } = watchOn(node.client, 1_000n)

    expect(await lookOnce(watch, scheduler)).toBeUndefined()

    // Every other block was read: only block 1,234 is gone past, and it is said once, to whoever listens.
    expect(unread(node.asked, 1_000n, 1_400n)).toEqual([1_234n])
    expect(told).toEqual([1_234n])
    expect(watch.passed.map((one) => one.block)).toEqual([1_234n])
    expect(watch.passed[0]?.error).toBe('the answer is too large')
    expect(watch.passed[0]?.unread).toEqual(['settlement', 'limits', 'vault', 'recon'])
    expect(watch.nextBlock).toBe(1_401n)
    expect(watch.lastReadAtMs).toBe(1_000_000)
    expect(lines.filter((line) => line.level === 'error').map((line) => line.event)).toEqual([
      'the node would not serve the events of a block, not even of that block alone: the watch went past it',
    ])
    // The block alone was asked for whole and then a contract at a time, each of them refused, before it was gone past;
    // the node that refused them was asked once more for a block it had served, and served it.
    const alone = node.asked.filter((one) => one.from === 1_234n && one.to === 1_234n)
    expect(alone.map((one) => one.address ?? 'all')).toEqual([
      'all',
      SETTLEMENT,
      LIMITS,
      VAULT,
      RECON,
    ])
    expect(alone.every((one) => !one.served && one.topic === undefined)).toBe(true)
    const lastAlone = node.asked.reduce(
      (last, one, index) => (one.from === 1_234n && one.to === 1_234n ? index : last),
      -1,
    )
    // Then the node was asked once more, for the block it had served whole before the stretch, and served it: a part of
    // the stretch it served is not the block kept as served, since the watch's place is still at the stretch's start.
    const after = node.asked.slice(lastAlone + 1)
    const probes = after.filter((one) => one.from === one.to && one.from < 1_400n)
    expect(probes).toEqual([expect.objectContaining({ from: 1_199n, to: 1_199n, served: true })])
    expect(probes[0]?.address).toBeUndefined()
  })

  it('passes nothing while the node serves no logs at all, and reads on from there once it serves them again', async () => {
    let down = true
    const node = nodeOf(1_400n, () => down)
    const { watch, scheduler, told } = watchOn(node.client, 1_000n)

    // Two looks while the node serves nothing: each ends without reading, and nothing is gone past.
    for (let look = 0; look < 2; look += 1) {
      expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
    }
    expect(told).toEqual([])
    expect(watch.passed).toEqual([])
    expect(watch.nextBlock).toBe(1_000n)
    expect(watch.lastReadAtMs).toBeUndefined()

    down = false
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(unread(node.asked, 1_000n, 1_400n)).toEqual([])
    expect(watch.nextBlock).toBe(1_401n)
    expect(told).toEqual([])
  })

  it('reads a block that the node serves when asked again, a contract at a time, and passes nothing', async () => {
    // The node is busy for the first request of block 1,234 alone, and answers the next ones.
    let alone = 0
    const node = nodeOf(1_400n, ({ from, to }) => {
      if (from === 1_234n && to === 1_234n) return (alone += 1) === 1
      return from <= 1_234n && to >= 1_234n
    })
    const { watch, scheduler, told } = watchOn(node.client, 1_000n)

    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(unread(node.asked, 1_000n, 1_400n)).toEqual([])
    expect(told).toEqual([])
    expect(watch.passed).toEqual([])
    expect(watch.nextBlock).toBe(1_401n)
  })

  it('goes past blocks next to each other that the node will not serve, one at a time, and says so once for them', async () => {
    const heavy = new Set([1_234n, 1_235n, 1_236n])
    const node = nodeOf(1_400n, ({ from, to }) =>
      [...heavy].some((block) => from <= block && to >= block),
    )
    const { watch, scheduler, told } = watchOn(node.client, 1_000n)
    const toldAtMs: number[] = []
    watch.onPassed(() => {
      toldAtMs.push(scheduler.now())
    })

    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(watch.passed.map((one) => one.block)).toEqual([1_234n, 1_235n, 1_236n])
    expect(unread(node.asked, 1_000n, 1_400n)).toEqual([1_234n, 1_235n, 1_236n])
    expect(watch.nextBlock).toBe(1_401n)
    // Found in one stretch, they are said once, by the latest of them: whoever listens reads again what it keeps, which
    // covers all three.
    expect(told).toEqual([1_236n])
    expect(toldAtMs).toEqual([1_000_000])
  })

  it('reads a block too heavy with one kind of event a contract and an event at a time, and goes past only that kind', async () => {
    // Block 1,234 holds a request to close, a withdrawal from the vault and more deposits into the vault than the node
    // will send: it refuses whatever would hold the deposits of that block, and serves everything else.
    const logs = [
      closeRequested(1_234n, 7n),
      ofTheVault(1_234n, 'Deposited', 1),
      ofTheVault(1_234n, 'Withdrawn', 2),
      closeRequested(1_300n, 8n),
    ]
    const node = nodeOf(1_400n, (one) => covers(one, 1_234n, VAULT, DEPOSITED), logs)
    const { watch, scheduler, told } = watchOn(node.client, 1_000n)
    const heard: string[] = []
    watch.on((events) => {
      for (const event of events) {
        heard.push(`${String(event.blockNumber)} ${event.contract} ${event.eventName}`)
      }
    })

    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    // Everything but the deposits of that block was read and handed out, in the order of the chain.
    expect(heard).toEqual([
      '1234 settlement CloseRequested',
      '1234 vault Withdrawn',
      '1300 settlement CloseRequested',
    ])
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
    expect(told).toEqual([1_234n])
    expect(unread(node.asked, 1_000n, 1_400n)).toEqual([1_234n])
    // The stretch that held it was asked for a contract at a time, the vault's part of it one kind at a time, and only the
    // deposits, refused there, were asked for by parts of the stretch, down to the one block.
    const ofTheStretch = node.asked.filter((one) => one.from === 1_200n && one.to === 1_399n)
    expect(
      ofTheStretch.filter((one) => one.topic === undefined).map((one) => one.address ?? 'all'),
    ).toEqual(['all', SETTLEMENT, LIMITS, VAULT, RECON])
    const byKind = ofTheStretch.filter((one) => one.topic !== undefined)
    expect(byKind.every((one) => one.address === VAULT)).toBe(true)
    expect(byKind).toHaveLength(CONTRACTS[2]?.topics.length ?? -1)
    expect(byKind.filter((one) => !one.served).map((one) => one.topic)).toEqual([DEPOSITED])
    const deposits = node.asked.filter((one) => one.topic === DEPOSITED)
    expect(deposits.filter((one) => !one.served).map((one) => [one.from, one.to])).toEqual([
      [1_200n, 1_399n],
      [1_225n, 1_249n],
      [1_232n, 1_234n],
      [1_234n, 1_234n],
    ])
    // Of that block, nothing but the deposits was asked for alone.
    expect(node.asked.filter((one) => one.from === 1_234n && one.to === 1_234n)).toHaveLength(1)
    expect(watch.nextBlock).toBe(1_401n)
  })

  it('reads a later stretch with several blocks heavy with a kind it knows by a request a contract, and narrows that kind alone', async () => {
    // The node refuses whatever would hold the deposits of a heavy block, and serves everything else.
    const heavy = new Set([1_234n])
    let latest = 1_400n
    const logs = [
      ofTheVault(1_234n, 'Deposited', 1),
      ofTheVault(1_450n, 'Deposited', 1),
      ofTheVault(1_450n, 'Withdrawn', 2),
      closeRequested(1_500n, 9n),
      ofTheVault(1_500n, 'Deposited', 1),
      ofTheVault(1_550n, 'Deposited', 1),
      ofTheVault(1_551n, 'Deposited', 1),
    ]
    const node = nodeOf(
      () => latest,
      (one) => [...heavy].some((block) => covers(one, block, VAULT, DEPOSITED)),
      logs,
    )
    const { watch, scheduler } = watchOn(node.client, 1_000n)
    const heard: string[] = []
    watch.on((events) => {
      for (const event of events) {
        heard.push(`${String(event.blockNumber)} ${event.contract} ${event.eventName}`)
      }
    })
    // The first heavy block teaches the watch which kind of which contract is heavy.
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(watch.passed.map((one) => one.block)).toEqual([1_234n])

    // Then three more, in the next 200 blocks.
    for (const block of [1_450n, 1_500n, 1_550n]) heavy.add(block)
    latest = 1_600n
    const before = node.asked.length
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    const asked = node.asked.slice(before)
    // Everything else was read and handed out, the deposit of 1,551 too: only those blocks' deposits are gone past.
    expect(heard.filter((one) => !one.startsWith('1234 '))).toEqual([
      '1450 vault Withdrawn',
      '1500 settlement CloseRequested',
      '1551 vault Deposited',
    ])
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
      [1_450n, ['vault Deposited']],
      [1_500n, ['vault Deposited']],
      [1_550n, ['vault Deposited']],
    ])
    expect(watch.nextBlock).toBe(1_601n)
    // What a node that sends a heavy answer whole makes expensive is a request it refuses. Of those there were the
    // stretch's own, the rest of the vault together, the deposits over the stretch, and three for each heavy block on
    // the way down to it; no request for a whole contract of the vault, and none for a single block of anything else.
    const refused = asked.filter((one) => !one.served)
    expect(refused.length).toBeLessThanOrEqual(3 + 3 * 3)
    expect(
      asked.filter(
        (one) => one.address === VAULT && one.topic === undefined && one.from !== one.to,
      ),
    ).toHaveLength(1)
    // Of single blocks, the deposits aside: twice the block it was served last, before it read by pieces and before it
    // went past anything, served both times.
    const singles = asked.filter(
      (one) => one.from === one.to && one.topic !== DEPOSITED && one.from !== 1_600n,
    )
    expect(singles.map(({ from, to, served }) => ({ from, to, served }))).toEqual([
      { from: 1_400n, to: 1_400n, served: true },
      { from: 1_400n, to: 1_400n, served: true },
    ])
  })

  it('asks again for what the node refuses for its load, one request at a time from then on, and goes past only the heavy block', async () => {
    // Block 1,234 holds too many deposits; and once the node has refused anything for its size, it sheds every third
    // request it gets from the sixth on, for its load, as a node that limits each address does.
    let tooLarge = false
    let seen = 0
    const load = Object.assign(new Error('Too Many Requests'), { status: 429 })
    const node = nodeOf(
      1_400n,
      (one) => {
        if (covers(one, 1_234n, VAULT, DEPOSITED)) {
          tooLarge = true
          return true
        }
        if (!tooLarge) return false
        seen += 1
        return seen >= 4 && seen % 3 === 0 ? load : false
      },
      [closeRequested(1_234n, 7n), ofTheVault(1_234n, 'Withdrawn', 2)],
      { later: true },
    )
    const { watch, scheduler, lines } = watchOn(node.client, 1_000n)
    const heard: string[] = []
    watch.on((events) => {
      for (const event of events)
        heard.push(`${String(event.blockNumber)} ${event.contract} ${event.eventName}`)
    })

    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    // Everything was read, and only the deposits of the heavy block were gone past: nothing for what the node shed.
    expect(heard).toEqual(['1234 settlement CloseRequested', '1234 vault Withdrawn'])
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
    expect(lines.filter((line) => line.event.endsWith('the watch went past it'))).toHaveLength(1)
    expect(watch.nextBlock).toBe(1_401n)
    // Four requests were on their way at once until the node shed one. After it, once those already on their way with
    // it were answered, one request was on its way at a time, and every request it shed was asked for again.
    const shed = node.asked.findIndex(
      (one) => !one.served && !covers(one, 1_234n, VAULT, DEPOSITED),
    )
    expect(shed).toBeGreaterThan(0)
    expect(node.asked.slice(0, shed).some((one) => one.onTheirWay > 0)).toBe(true)
    const after = node.asked.slice(shed + 1)
    const alone = after.findIndex((one) => one.onTheirWay === 0)
    expect(alone).toBeGreaterThanOrEqual(0)
    expect(alone).toBeLessThanOrEqual(3)
    expect(after.slice(alone).every((one) => one.onTheirWay === 0)).toBe(true)
    expect(node.asked.filter((one) => !one.served).length).toBeGreaterThan(3)
  })

  it('asks again for the block it was served, before anything is gone past, when the node fails it in other words', async () => {
    // The node refuses whatever holds block 1,234, and once fails the request for a block it served, which says
    // whether it serves logs at all: in words of neither size nor load, answered at once.
    let failed = 0
    const node = nodeOf(1_400n, (one) => {
      if (one.from <= 1_234n && one.to >= 1_234n) return true
      if (failed === 0 && one.from === 1_199n && one.to === 1_199n && one.address === undefined) {
        failed += 1
        return new Error('the node did not answer')
      }
      return false
    })
    const { watch, scheduler } = watchOn(node.client, 1_000n)
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(failed).toBe(1)
    expect(watch.passed.map((one) => one.block)).toEqual([1_234n])
    expect(watch.nextBlock).toBe(1_401n)
  })

  it('asks again for the stretch whole when the node sheds it in other words, and reads on in the same look', async () => {
    let shed = 0
    const node = nodeOf(1_399n, (one) => {
      if (shed === 0 && one.from === 1_200n && one.to === 1_399n && one.address === undefined) {
        shed += 1
        return Object.assign(new Error('HTTP request failed. Status: 503. Service Unavailable'), {
          status: 503,
        })
      }
      return false
    })
    const { watch, scheduler } = watchOn(node.client, 1_000n)
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(shed).toBe(1)
    expect(watch.nextBlock).toBe(1_400n)
    expect(watch.passed).toEqual([])
  })

  it('ends a look when the block it was served gets no answer in its time, and the next look reads on', async () => {
    let failed = 0
    const node = nodeOf(1_400n, (one) => {
      if (one.from <= 1_234n && one.to >= 1_234n) return true
      if (failed === 0 && one.from === 1_199n && one.to === 1_199n && one.address === undefined) {
        failed += 1
        return Object.assign(new Error('The request took too long to respond.'), {
          name: 'TimeoutError',
        })
      }
      return false
    })
    // The client gives up on it after ten seconds.
    const scheduler = new VirtualScheduler(1_000_000)
    const client = slowed(node, scheduler, (one) =>
      one.served || one.from !== 1_199n ? 0 : 10_000,
    )
    const { watch } = watchOn(client, 1_000n, undefined, scheduler)
    // A failure that took ten seconds is not asked again: the first look ends, with nothing gone past.
    expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
    expect(failed).toBe(1)
    expect(watch.passed).toEqual([])
    expect(watch.nextBlock).toBe(1_200n)
    // The next one asks the same block it was served before the stretch, and reads on.
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(watch.passed.map((one) => one.block)).toEqual([1_234n])
    expect(watch.nextBlock).toBe(1_401n)
  })

  it('reads by pieces, in the third look in a row, a stretch the node refuses in words it does not know, and goes past only the heavy kind', async () => {
    // The node never finishes an answer that would hold the vault's deposits of block 1,234: an error in words of neither
    // size nor load, as a client's time-out.
    const timeout = (): Error =>
      Object.assign(new Error('The request took too long to respond.'), { name: 'TimeoutError' })
    const node = nodeOf(
      1_399n,
      (one) => (covers(one, 1_234n, VAULT, DEPOSITED) ? timeout() : false),
      [ofTheVault(1_234n, 'Deposited', 0), closeRequested(1_300n, 3n)],
    )
    const { watch, scheduler, lines } = watchOn(node.client, 1_000n)
    const handed: bigint[] = []
    watch.on((events) => {
      for (const event of events) handed.push(event.blockNumber)
    })
    // Two looks end at the stretch that holds the block, and nothing is read narrower for them.
    for (const look of [1, 2]) {
      expect(await lookOnce(watch, scheduler), `look ${String(look)}`).toBeInstanceOf(Error)
      expect(watch.nextBlock).toBe(1_200n)
      expect(watch.passed).toEqual([])
    }
    expect(node.asked.filter((one) => one.address !== undefined)).toEqual([])
    // The third reads it by pieces: everything the node serves is handed out, and only the vault's deposits of block
    // 1,234 are gone past.
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(watch.nextBlock).toBe(1_400n)
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
    expect(handed).toEqual([1_300n])
    expect(
      lines.filter(
        (line) =>
          line.event ===
          'a stretch that failed in looks in a row, while the node served the block before it, is read by pieces',
      ),
    ).toHaveLength(1)
  })

  it('asks again for a piece that fails in words it does not know, one request at a time, and reads on in the same look', async () => {
    // The node refuses the stretch that holds block 1,234 for its size, and sheds the first request for the vault's
    // deposits of that block as a gateway does: no words of size or of load.
    let shed = 0
    const node = nodeOf(
      1_399n,
      (one) => {
        if (one.from <= 1_234n && one.to >= 1_234n && one.address === undefined) return true
        if (shed === 0 && one.address === VAULT && one.from === 1_234n && one.to === 1_234n) {
          shed += 1
          return Object.assign(new Error('HTTP request failed. Status: 503. Service Unavailable'), {
            status: 503,
          })
        }
        return covers(one, 1_234n, VAULT, DEPOSITED) && one.from !== one.to
      },
      [ofTheVault(1_234n, 'Deposited', 0)],
    )
    const { watch, scheduler } = watchOn(node.client, 1_000n)
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(shed).toBe(1)
    expect(watch.nextBlock).toBe(1_400n)
    expect(watch.passed).toEqual([])
    // From the refusal on, one request at a time.
    const after = node.asked.findIndex(
      (one) => !one.served && one.address === VAULT && one.from === one.to,
    )
    expect(node.asked.slice(after + 1).every((one) => one.onTheirWay === 0)).toBe(true)
  })

  it('counts a piece that keeps failing in words it does not know as a look its stretch failed, and reads it by pieces in the third', async () => {
    // A stretch of several blocks with the vault's deposits of block 1,234 is refused for its size, in words the watch
    // knows, and the block alone with the client's time-out, after ten seconds.
    const timeout = (): Error =>
      Object.assign(new Error('The request took too long to respond.'), { name: 'TimeoutError' })
    const node = nodeOf(
      1_399n,
      (one) =>
        covers(one, 1_234n, VAULT, DEPOSITED) ? (one.from === one.to ? timeout() : true) : false,
      [ofTheVault(1_234n, 'Deposited', 0), closeRequested(1_300n, 3n)],
    )
    const isAlone = (one: Asked): boolean =>
      one.address === VAULT && one.from === 1_234n && one.to === 1_234n
    const scheduler = new VirtualScheduler(1_000_000)
    const client = slowed(node, scheduler, (one) => (isAlone(one) ? 10_000 : 0))
    const { watch } = watchOn(client, 1_000n, undefined, scheduler)
    for (const look of [1, 2]) {
      expect(await lookOnce(watch, scheduler), `look ${String(look)}`).toBeInstanceOf(Error)
      expect(watch.nextBlock).toBe(1_200n)
      expect(watch.passed).toEqual([])
    }
    // Each look asked the block alone once: a failure that took ten seconds is not asked again.
    const alone = (): number => node.asked.filter((one) => isAlone(one) && !one.served).length
    expect(alone()).toBe(2)
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    // The third asked it once and, as it is a single block, once more before it went past it; and took the failure for
    // a refusal: the node answered for the block it served before.
    expect(alone()).toBe(4)
    expect(watch.nextBlock).toBe(1_400n)
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
  })

  it('asks a single block that got no answer once more before it goes past it, and reads it if the node answers then', async () => {
    // As above, but the node answers for the block alone the fourth time it is asked: it had left three unanswered.
    const timeout = (): Error =>
      Object.assign(new Error('The request took too long to respond.'), { name: 'TimeoutError' })
    const isAlone = (one: Asked): boolean =>
      one.address === VAULT && one.from === 1_234n && one.to === 1_234n
    let asked = 0
    const node = nodeOf(
      1_399n,
      (one) => {
        if (!covers(one, 1_234n, VAULT, DEPOSITED)) return false
        if (!isAlone(one)) return true
        asked += 1
        return asked <= 3 ? timeout() : false
      },
      [ofTheVault(1_234n, 'Deposited', 0)],
    )
    const scheduler = new VirtualScheduler(1_000_000)
    const client = slowed(node, scheduler, (one) => (isAlone(one) && !one.served ? 10_000 : 0))
    const { watch } = watchOn(client, 1_000n, undefined, scheduler)
    const handed: string[] = []
    watch.on((events) => {
      for (const event of events) handed.push(`${String(event.blockNumber)} ${event.eventName}`)
    })
    for (const look of [1, 2]) {
      expect(await lookOnce(watch, scheduler), `look ${String(look)}`).toBeInstanceOf(Error)
    }
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(asked).toBe(4)
    expect(watch.passed).toEqual([])
    expect(handed).toEqual(['1234 Deposited'])
    expect(watch.nextBlock).toBe(1_400n)
  })

  it('asks a stretch the node refused after a second or more once a look, and in the third each piece once', async () => {
    // The node refuses whatever holds the vault's deposits of block 1,234, after two seconds, in words it has of its own.
    const node = nodeOf(1_399n, (one) =>
      covers(one, 1_234n, VAULT, DEPOSITED) ? new Error('query aborted') : false,
    )
    const scheduler = new VirtualScheduler(1_000_000)
    const client = slowed(node, scheduler, (one) => (one.served ? 0 : 2_000))
    const { watch } = watchOn(client, 1_000n, undefined, scheduler)
    const heavy = (): Asked[] => node.asked.filter((one) => !one.served)
    for (const look of [1, 2]) {
      expect(await lookOnce(watch, scheduler), `look ${String(look)}`).toBeInstanceOf(Error)
      expect(heavy()).toHaveLength(look)
    }
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
    // The stretch, the vault, its deposits, a part of 25 blocks, one of three and the block: once each. A refusal the
    // node took its time to state is its answer.
    const third = heavy().slice(2)
    expect(third.map((one) => `${String(one.from)}-${String(one.to)}`)).toEqual([
      '1200-1399',
      '1200-1399',
      '1200-1399',
      '1225-1249',
      '1232-1234',
      '1234-1234',
    ])
    expect(third.map((one) => one.topic === DEPOSITED)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
    ])
  })

  it('asks again for a piece the node fails in other words every time, and in the third look takes it for a refusal while the node answers', async () => {
    const unavailable = (): Error =>
      Object.assign(new Error('HTTP request failed. Status: 503. Service Unavailable'), {
        status: 503,
      })
    // A stretch that holds the vault's deposits of block 1,234 is refused for its size, and the block alone with 503.
    const node = nodeOf(
      1_399n,
      (one) =>
        covers(one, 1_234n, VAULT, DEPOSITED)
          ? one.from === one.to
            ? unavailable()
            : true
          : false,
      [ofTheVault(1_234n, 'Deposited', 0)],
    )
    const { watch, scheduler } = watchOn(node.client, 1_000n)
    const alone = (): number =>
      node.asked.filter(
        (one) => one.address === VAULT && one.from === 1_234n && one.to === 1_234n && !one.served,
      ).length
    for (const look of [1, 2]) {
      expect(await lookOnce(watch, scheduler), `look ${String(look)}`).toBeInstanceOf(Error)
      expect(watch.passed).toEqual([])
    }
    // Once, and five times again, in each look.
    expect(alone()).toBe(12)
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    // The third asked it once and once more at once, and the node answered for the block it served before.
    expect(alone()).toBe(14)
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
    expect(watch.nextBlock).toBe(1_400n)
  })

  it('waits out HTTP 429 when the third look asks a piece once more, and goes past only the heavy kind', async () => {
    const unavailable = (): Error =>
      Object.assign(new Error('HTTP request failed. Status: 503. Service Unavailable'), {
        status: 503,
      })
    let alone = 0
    const node = nodeOf(
      1_399n,
      (one) => {
        if (!covers(one, 1_234n, VAULT, DEPOSITED)) return false
        if (one.from !== one.to) return true
        alone += 1
        // The third look asks the block once more at once, and the node sheds that for its load.
        return alone === 14
          ? Object.assign(new Error('Too Many Requests'), { status: 429 })
          : unavailable()
      },
      [ofTheVault(1_234n, 'Deposited', 0)],
    )
    const { watch, scheduler } = watchOn(node.client, 1_000n)
    for (const look of [1, 2]) {
      expect(await lookOnce(watch, scheduler), `look ${String(look)}`).toBeInstanceOf(Error)
    }
    expect(alone).toBe(12)
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    // Asked once, once more, and again after the node's load: then taken for a refusal.
    expect(alone).toBe(15)
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
    expect(watch.nextBlock).toBe(1_400n)
  })

  it('takes words a request failed in and got past when asked again for the node limit, and waits them out in the third look', async () => {
    // The node answers four requests a second and sheds the rest with HTTP 503. Whatever holds the vault's deposits of
    // block 1,234 it refuses for its size, and the block alone with HTTP 500.
    const scheduler = new VirtualScheduler(1_000_000)
    const bucket = { room: 4, atMs: scheduler.now() }
    const limited = (): boolean => {
      const now = scheduler.now()
      bucket.room = Math.min(4, bucket.room + ((now - bucket.atMs) / 1_000) * 4)
      bucket.atMs = now
      if (bucket.room < 1) return true
      bucket.room -= 1
      return false
    }
    const http = (status: number, words: string): Error =>
      Object.assign(new Error(`HTTP request failed. Status: ${String(status)}. ${words}`), {
        status,
      })
    const node = nodeOf(
      1_399n,
      (one) => {
        if (limited()) return http(503, 'Service Unavailable')
        if (!covers(one, 1_234n, VAULT, DEPOSITED)) return false
        return one.from === one.to ? http(500, 'Internal Server Error') : true
      },
      [ofTheVault(1_234n, 'Deposited', 0), closeRequested(1_300n, 3n)],
    )
    const { watch, lines } = watchOn(node.client, 1_000n, undefined, scheduler)
    const inLooks: number[] = []
    for (let look = 0; look < 6 && watch.nextBlock <= 1_399n; look += 1) {
      const before = node.asked.length
      await lookOnce(watch, scheduler)
      inLooks.push(node.asked.length - before)
    }
    // Read in the third look, with nothing gone past but the heavy kind, and no look asked more than a few dozen times.
    expect(watch.nextBlock).toBe(1_400n)
    expect(inLooks).toHaveLength(3)
    expect(Math.max(...inLooks)).toBeLessThan(120)
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
    expect(
      lines
        .filter((line) => line.event.startsWith('the node failed a request in words of its own'))
        .map((line) => line.fields.words),
    ).toEqual(['HTTP 503'])
  })

  it('in the third look takes nothing for a refusal while the node fails the block it served before, and goes past nothing', async () => {
    const unavailable = (): Error =>
      Object.assign(new Error('HTTP request failed. Status: 503. Service Unavailable'), {
        status: 503,
      })
    // As a node that sheds load in such words: the block it served, 1,199, asked after the first time in a look.
    const shedding = { on: false, asked: 0 }
    const node = nodeOf(
      1_399n,
      (one) => {
        if (one.address === undefined && one.from === 1_199n && one.to === 1_199n) {
          shedding.asked += 1
          return shedding.on && shedding.asked > 1 ? unavailable() : false
        }
        return covers(one, 1_234n, VAULT, DEPOSITED)
          ? one.from === one.to
            ? unavailable()
            : true
          : false
      },
      [ofTheVault(1_234n, 'Deposited', 0)],
    )
    const { watch, scheduler } = watchOn(node.client, 1_000n)
    for (const look of [1, 2]) {
      expect(await lookOnce(watch, scheduler), `look ${String(look)}`).toBeInstanceOf(Error)
    }
    // The third look: the block it served is answered once, when the look asks whether the node serves logs at all,
    // and shed when it is asked before the failure of the block alone is taken for a refusal.
    shedding.on = true
    shedding.asked = 0
    expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
    expect(shedding.asked).toBeGreaterThan(1)
    expect(watch.passed).toEqual([])
    expect(watch.nextBlock).toBe(1_200n)
    // The node is well again: the next look takes the failure for a refusal, and goes past that kind of that block only.
    shedding.on = false
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(watch.passed.map((one) => [one.block, one.unread])).toEqual([
      [1_234n, ['vault Deposited']],
    ])
    expect(watch.nextBlock).toBe(1_400n)
  })

  it('asks for a stretch the exact way at once in a look after one that failed at it, not up to the latest block', async () => {
    let latest = 1_199n
    const node = nodeOf(
      () => latest,
      (one) => (covers(one, 1_234n, VAULT, DEPOSITED) ? new Error('query aborted') : false),
    )
    const scheduler = new VirtualScheduler(1_000_000)
    const { logger } = memoryLogger()
    // As the services' watches are, with no stretch too long for one request.
    const watch = new ChainWatch({
      client: node.client,
      deployment,
      scheduler,
      logger,
      maxRangeBlocks: 1_000_000n,
      fromBlock: 1_000n,
    })
    const upToTheLatest = (): number => node.asked.filter((one) => one.latest).length
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(upToTheLatest()).toBe(0)
    latest = 1_300n
    // The look after the one that read through asks up to the latest block, and then the exact way.
    expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
    expect(upToTheLatest()).toBe(1)
    // The next asks for the stretch it failed at the exact way at once.
    expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
    expect(upToTheLatest()).toBe(1)
    expect(watch.nextBlock).toBe(1_200n)
  })

  it('waits for a node that serves no logs at all, however many looks fail in words it does not know, and narrows nothing', async () => {
    const node = nodeOf(1_399n, () => new Error('the node did not answer'))
    const { watch, scheduler } = watchOn(node.client, 1_000n)
    for (let look = 0; look < 6; look += 1) {
      expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
    }
    expect(watch.nextBlock).toBe(1_000n)
    expect(watch.passed).toEqual([])
    expect(node.asked.filter((one) => one.address !== undefined)).toEqual([])
  })

  it('says since when every look has failed, and at which block it stands, until a look reads through', async () => {
    const node = { down: true }
    const { client } = nodeOf(1_399n, () =>
      node.down ? new Error('the node did not answer') : false,
    )
    const { watch, scheduler } = watchOn(client, 1_000n)
    expect(watch.failing).toBeNull()
    const since = scheduler.now()
    expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
    expect(watch.failing).toEqual({ sinceMs: since, looks: 1, block: 1_000n })
    // A later look that fails too leaves it at the first, and counts one more.
    expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
    expect(watch.failing).toEqual({ sinceMs: since, looks: 2, block: 1_000n })
    node.down = false
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(watch.failing).toBeNull()
    expect(watch.nextBlock).toBe(1_400n)
  })

  it('says the blocks it goes past at most once every half minute, the latest of them each time, and leaves none unsaid', async () => {
    // A chain that makes a block a second from block 1,000, and a node that refuses every tenth block after it.
    const clock: { scheduler?: VirtualScheduler } = {}
    const startMs = 1_000_000
    const latest = (): bigint =>
      1_000n + BigInt(Math.floor(((clock.scheduler?.now() ?? startMs) - startMs) / 1_000))
    const node = nodeOf(latest, ({ from, to }) => {
      const tenth = from % 10n === 0n ? from : from + (10n - (from % 10n))
      return tenth > 1_000n && tenth <= to
    })
    const { watch, scheduler, lines, told } = watchOn(node.client, 1_000n)
    clock.scheduler = scheduler
    const toldAtMs: number[] = []
    watch.onPassed(() => {
      toldAtMs.push(scheduler.now())
    })

    // Five minutes of a look every five seconds, and then the time a notice may still be waiting.
    const stop = watch.start(5_000)
    await scheduler.advanceTo(startMs + 300_000)
    stop()
    await scheduler.advanceTo(startMs + 340_000)

    // Every tenth block it reached was gone past, and every other block was read.
    const tenths: bigint[] = []
    for (let block = 1_010n; block < watch.nextBlock; block += 10n) tenths.push(block)
    expect(tenths.length).toBeGreaterThanOrEqual(25)
    const wentPast = lines
      .filter((line) => line.event.endsWith('the watch went past it'))
      .map((line) => line.fields.block)
    expect(wentPast).toEqual(tenths)
    expect(unread(node.asked, 1_000n, watch.nextBlock - 1n)).toEqual(tenths)
    // Whoever listens was told at most once every half minute: some ten times for some thirty blocks.
    for (let index = 1; index < toldAtMs.length; index += 1) {
      expect((toldAtMs[index] ?? 0) - (toldAtMs[index - 1] ?? 0)).toBeGreaterThanOrEqual(30_000)
    }
    expect(toldAtMs.length).toBeLessThanOrEqual(11)
    expect(toldAtMs.length).toBeGreaterThanOrEqual(9)
    // Each time of the latest block gone past by then, and the last time of the last one: none was left unsaid.
    expect([...told].sort((one, other) => (one < other ? -1 : 1))).toEqual(told)
    expect(told.at(-1)).toBe(tenths.at(-1))
  })

  it('starts again after a block it went past and still goes past the next one, by a block it was served before', async () => {
    // The first watch reads up to block 1,234, which the node refuses, and goes past it as the last block it reads.
    let kept: WatchCursor | undefined
    const slot: Slot<WatchCursor> = {
      read: () => kept,
      write: (value) => {
        kept = value
      },
    }
    const refused = new Set([1_234n, 1_300n])
    const refuses = ({ from, to }: Asked): boolean =>
      [...refused].some((block) => from <= block && to >= block)
    const first = watchOn(nodeOf(1_234n, refuses).client, 1_000n, slot)
    expect(await lookOnce(first.watch, first.scheduler)).toBeUndefined()
    expect(first.watch.passed.map((one) => one.block)).toEqual([1_234n])
    // The block kept as served is the last one served whole before the stretch that held the block gone past.
    expect(kept).toEqual({ next: 1_235n, served: 1_199n })

    // The one after it starts where it stopped. The block before that is the one gone past: what it asks the node to tell
    // a node that refuses a block from one that refuses all is the block it was served, and so it goes past 1,300 too.
    const node = nodeOf(1_400n, refuses)
    const second = watchOn(node.client, 1_000n, slot)
    expect(second.watch.nextBlock).toBe(1_235n)
    expect(await lookOnce(second.watch, second.scheduler)).toBeUndefined()
    expect(second.watch.passed.map((one) => one.block)).toEqual([1_300n])
    expect(unread(node.asked, 1_235n, 1_400n)).toEqual([1_300n])
    expect(second.watch.nextBlock).toBe(1_401n)
    expect(node.asked.some((one) => one.from === 1_234n && one.to === 1_234n)).toBe(false)
  })

  it('reads every event of a stretch it could not read once the node serves logs again, and skips none', async () => {
    // Requests to close on both sides of the stretches the watch asks for, 200 blocks each, and at both ends.
    const blocks = [1_000n, 1_100n, 1_199n, 1_200n, 1_234n, 1_350n, 1_400n]
    let down = true
    const node = nodeOf(
      1_400n,
      () => down,
      blocks.map((block, index) => closeRequested(block, BigInt(index + 1))),
    )
    const { watch, scheduler, told } = watchOn(node.client, 1_000n)
    const heard: bigint[] = []
    watch.on((events) => {
      for (const event of events) heard.push(event.blockNumber)
    })

    // While the node serves no logs at all, a look asks for the stretch and once for a block it served before, and ends
    // there: nothing is handed out, read narrower or gone past, and the watch stays where it was.
    for (let look = 0; look < 3; look += 1) {
      const asked = node.asked.length
      expect(await lookOnce(watch, scheduler)).toBeInstanceOf(Error)
      expect(node.asked.length - asked).toBe(2)
    }
    expect(heard).toEqual([])
    expect(told).toEqual([])
    expect(watch.passed).toEqual([])
    expect(watch.nextBlock).toBe(1_000n)

    // Once it serves logs again, every event of the stretch is handed out, once each and in the order of the chain.
    down = false
    expect(await lookOnce(watch, scheduler)).toBeUndefined()
    expect(heard).toEqual(blocks)
    expect(watch.nextBlock).toBe(1_401n)
    expect(watch.passed).toEqual([])
  })
})
