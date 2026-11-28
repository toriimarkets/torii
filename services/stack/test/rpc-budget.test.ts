import type { VirtualChain } from '@desk/localchain'
import { STOCKS, USD_JPY } from '@desk/params'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { createPublicClient, custom } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { apiOf, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

const SERVICES = ['engine', 'risk', 'relayer', 'recon', 'gas'] as const

/**
 * The requests the desk's services send to their node.
 *
 * A provider's plan is a number of requests a month, and a simulated day is thirty minutes:
 * 1,440 of them in a month. So what a day costs in requests is a figure the operator pays
 * for, and it has a ceiling here. docs/OPERATIONS.md states the same ceiling. A change that
 * makes a service ask the chain something every second fails this test.
 *
 * The orders are those of labelled team accounts on a local chain.
 */
describe('the requests to the node stay under a ceiling', () => {
  /** A simulated day on which nobody trades, all services together. */
  const IDLE_DAY = 200
  /**
   * One more order, from the engine's first read to the receipt of its settlement. An order that is
   * hedged first is two transactions: the lock before the hedge, and the fill after it.
   */
  const PER_ORDER = 13
  let world: World
  let clients: DeskClient[]
  let idle = 0

  const total = (): number =>
    SERVICES.reduce(
      (sum, service) =>
        sum + [...(world.chain.rpcCounts.get(service)?.values() ?? [])].reduce((a, b) => a + b, 0),
      0,
    )
  const of = (service: string, method: string): number =>
    [...(world.chain.rpcCounts.get(service) ?? new Map<string, number>())].reduce(
      (sum, [key, count]) => (key === method || key.startsWith(`${method}:`) ? sum + count : sum),
      0,
    )

  beforeAll(async () => {
    world = await startWorld()
    clients = []
    for (const number of [1, 2, 3, 4]) clients.push(await world.client(`bot ${number}`))
    await world.goTo(world.at(1, 0) + 500)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('a day on which nobody trades costs at most 200 requests', async () => {
    const before = total()
    const logs = of('risk', 'eth_getLogs')
    await world.goTo(world.at(2, 0) + 500)
    idle = total() - before
    expect(idle).toBeGreaterThan(50)
    expect(idle).toBeLessThanOrEqual(IDLE_DAY)
    // The largest part is the risk kernel's look at the contracts' events, twice a minute.
    expect(of('risk', 'eth_getLogs') - logs).toBe(60)
    // Nothing asks the chain for its latest block all day, and nobody but the gas watch for a balance.
    for (const service of SERVICES) expect(of(service, 'eth_blockNumber')).toBeLessThanOrEqual(1)
  })

  it('an order costs at most thirteen', async () => {
    const before = total()
    await world.goTo(world.at(2, 0.05))
    let filled = 0
    for (const [index, client] of clients.entries()) {
      const stock = STOCKS[index]
      if (!stock) throw new Error('no stock')
      for (const order of [
        { symbolId: USD_JPY.id, isBuy: true, size: 1_000n },
        { symbolId: USD_JPY.id, isBuy: true, size: 20_000n },
        { symbolId: stock.id, isBuy: true, size: 100n },
        { symbolId: stock.id, isBuy: false, size: 100n },
        { symbolId: USD_JPY.id, isBuy: false, size: 21_000n },
      ]) {
        const result = await world.during(client.order({ ...order, slippageBps: 80n }), 2_000)
        expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
        filled += 1
      }
    }
    expect(filled).toBe(20)
    // The rest of the day, so that the day's own cost is in the figure as it is in the idle one.
    await world.goTo(world.at(3, 0) + 500)
    const perOrder = (total() - before - idle) / filled
    expect(perOrder).toBeGreaterThan(3)
    expect(perOrder).toBeLessThanOrEqual(PER_ORDER)
    expect(await world.booksBalance()).toBe(true)
  })
})

/**
 * The open API is asked by whoever likes, as often as they like. A page of the web app asks
 * every few seconds for as long as it is open. So a look must not be a request to the node:
 * the API shows what it keeps, and reads again when something is known to have changed.
 */
describe('a visitor who looks costs the node nothing', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  /** The requests of the open API, which reads the chain through a connection of its own. */
  const asked = (): number =>
    [...(world.chain.rpcCounts.get('api')?.values() ?? [])].reduce((a, b) => a + b, 0)
  const look = (): Promise<unknown> => {
    api.stats()
    return Promise.all([
      api.symbols(),
      api.status(),
      api.risk(),
      api.recon(),
      api.account(alice.address),
    ])
  }

  beforeAll(async () => {
    // A market that stands still. When a price moves far enough, the kernel has the sides of that symbol
    // counted from the new price, which changes the limits contract, and what is kept of it is read again:
    // that is a change, not a look.
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    alice = await world.client('trader: alice')
    await world.goTo(world.at(0, 0.05))
    // Fills of her own put alice in the engine's record: the desk knows her account, and reads it for a look.
    // She buys and sells again, so that she holds nothing, as a newcomer.
    for (const isBuy of [true, false]) {
      const filled = await world.during(
        alice.order({ symbolId: USD_JPY.id, isBuy, size: 1_000n, reduceOnly: !isBuy }),
        3_000,
      )
      expect(filled.status).toBe('filled')
    }
    await look()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('fifty looks at every page in fifty seconds ask the node nothing', async () => {
    const before = asked()
    for (let second = 0; second < 50; second += 1) {
      await world.chain.scheduler.advanceBy(1_000)
      await look()
    }
    expect(asked() - before).toBe(0)
  })

  it('reads what is kept again once a minute, and an account only once something is known to have changed it', async () => {
    const before = asked()
    await world.chain.scheduler.advanceBy(61_000)
    await look()
    // One request for the limits, and one for the rest of what the pages show.
    expect(asked() - before).toBe(2)
    // However old what is kept of an account, a look shows it, and reads nothing: the desk hears every event that
    // changes an account. Before, an account was read again for a look after five minutes, and looks at a hundred
    // known accounts from four network addresses held most of the strangers' share (the review's eighth pass).
    await world.chain.scheduler.advanceBy(300_000)
    const then = asked()
    await api.account(alice.address)
    await api.account(alice.address)
    expect(asked() - then).toBe(0)
  })

  it('reads an account again once, after the chain has taken a fill of its own', async () => {
    await look()
    const result = await world.during(
      alice.order({ symbolId: USD_JPY.id, isBuy: true, size: 1_000n }),
      3_000,
    )
    expect(result.status).toBe('filled')
    const shown = await api.account(alice.address)
    expect(shown.positions.find((one) => one.symbolId === USD_JPY.id)?.size).toBe(1_000n)
    const before = asked()
    for (let turn = 0; turn < 10; turn += 1) await api.account(alice.address)
    expect(asked() - before).toBe(0)
  })

  it('reads nothing for an address it knows nothing of, whoever asks and however many: it holds nothing that the desk knows of', async () => {
    await world.chain.scheduler.advanceBy(61_000)
    const before = asked()
    const strangers = Array.from(
      { length: 100 },
      () => privateKeyToAccount(generatePrivateKey()).address,
    )
    // From one caller, from several, and from the desk's own code. The sixty reads a minute that the chain is
    // read for at most, over all callers, are for the accounts the desk knows: `kept.test.ts` holds them.
    for (const [index, address] of strangers.entries()) {
      const shown = await api.account(address, index < 30 ? 'one caller' : `caller ${index % 7}`)
      expect(shown).toMatchObject({ address, free: 0n, wallet: 0n, positions: [], history: [] })
    }
    expect(asked() - before).toBe(0)
    expect(api.accountReadsLastMinute).toBe(0)
    // An account the desk knows is shown as it was read.
    expect((await api.account(alice.address)).address).toBe(alice.address)
  })
})

/**
 * A node of the events may refuse the logs of a block for good, and anybody can make a block heavy with events of the
 * vault. Each service goes past such a block and reads again what it keeps, at most once every half minute for however
 * many blocks. What that adds to the requests the desk sends its node, requests for logs aside, has a ceiling here, and
 * docs/OPERATIONS.md states it: on a host the requests for logs go to the chain's public endpoint, counted apart.
 */
describe('blocks the node of the events refuses add a bounded count of reads', () => {
  /** The most that ten minutes of a refused block every fifteen seconds may add, all services together: 93 when measured. */
  const PASSED_TEN_MINUTES = 120
  let world: World
  const refusing = { from: undefined as bigint | undefined, every: 15n }
  /** Every service's connection refuses the logs of any stretch that holds a refused block, whatever it asks. */
  const refusedFrom = (chain: VirtualChain): VirtualChain => ({
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name === 'clients' || name === 'test') return own
      const request = async ({ method, params }: { method: string; params?: unknown }) => {
        const first = refusing.from
        if (method === 'eth_getLogs' && first !== undefined) {
          const [filter] = params as [{ fromBlock?: string; toBlock?: string }]
          const from = BigInt(filter.fromBlock ?? '0x0')
          const to =
            filter.toBlock === undefined || filter.toBlock === 'latest'
              ? undefined
              : BigInt(filter.toBlock)
          const start = from > first ? from : first
          const past = (start - first) % refusing.every
          const next = past === 0n ? start : start + refusing.every - past
          if (to === undefined || next <= to) throw new Error('the answer is too large')
        }
        return own.public.request({ method, params } as never)
      }
      return {
        ...own,
        public: createPublicClient({
          chain: chain.chain,
          transport: custom({ request }, { retryCount: 0 }),
        }),
      }
    },
  })
  /** What the services have sent their node so far, requests for logs aside, by service and method. */
  const byMethod = (): Map<string, number> => {
    const out = new Map<string, number>()
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'clients' || who === 'test') continue
      for (const [method, count] of methods) {
        if (method !== 'eth_getLogs') out.set(`${who} ${method}`, count)
      }
    }
    return out
  }
  const asked = (): number => [...byMethod().values()].reduce((a, b) => a + b, 0)

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, reached: refusedFrom })
    const trader = await world.client('bot 1')
    await world.goTo(world.at(0, 0.05))
    const filled = await world.during(
      trader.order({ symbolId: USD_JPY.id, isBuy: true, size: 1_000n }),
      3_000,
    )
    expect(filled.status).toBe('filled')
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('ten minutes of a refused block every fifteen seconds add a bounded count to the same ten minutes a day before', async () => {
    const { chain } = world
    // The same ten minutes of two days, from the morning session into the lunch break: the day's own work is the same.
    await world.goTo(world.at(1, 0.05))
    const quietFrom = asked()
    await world.goTo(world.at(1, 0.05) + 600_000)
    const quiet = asked() - quietFrom
    await world.goTo(world.at(2, 0.05))
    refusing.from = (await chain.public.getBlockNumber()) + 1n
    const refusedFromCount = asked()
    const before = byMethod()
    await world.goTo(world.at(2, 0.05) + 600_000)
    const added = asked() - refusedFromCount - quiet
    const wentPast = world.lines.filter((line) =>
      line.event.endsWith('the watch went past it'),
    ).length
    const spent = [...byMethod()]
      .map(([key, count]) => [key, count - (before.get(key) ?? 0)] as const)
      .filter(([, count]) => count > 0)
      .sort((one, other) => other[1] - one[1])
    console.log(
      `the ten minutes a day before: ${String(quiet)}; with a block refused every fifteen seconds: ${String(quiet + added)}; added: ${String(added)}; blocks gone past, all services: ${String(wentPast)}; by service and method: ${JSON.stringify(spent)}`,
    )
    // Each of the three services that follow the events went past some forty blocks.
    expect(wentPast).toBeGreaterThanOrEqual(3 * 30)
    expect(added).toBeLessThanOrEqual(PASSED_TEN_MINUTES)
  }, 600_000)
})
