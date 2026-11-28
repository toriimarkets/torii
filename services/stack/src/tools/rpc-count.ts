/**
 * Counts the requests the desk's services send to their node: `pnpm rpc:count`.
 *
 * A provider's plan is a number of requests a month, and a simulated day is thirty minutes,
 * so a service that asks the chain something every second uses a plan up in days. This
 * plays three simulated days on a local chain in virtual time and counts, per service and
 * per method: a day on which nobody trades, a day with orders, and the day after it, on
 * which the positions of the day before are carried and nothing is ordered.
 *
 * The orders are those of labelled test accounts on a local chain. What the clients
 * themselves read from the chain is counted apart: a client's software has its own node.
 *
 * `--no-least-margin` counts on a desk whose positions carry no least margin, so that every
 * one of them stands at full leverage and is reduced on a day that closes against it: the
 * dearest a carried position gets.
 */
import { localAccount, startVirtualChain, type RpcCounts } from '@desk/localchain'
import { DEFAULT_SIM_DAY_SECONDS, DEMO, STOCKS, USD_JPY } from '@desk/params'
import { collateralAbi, limitsAbi, reconAbi, settlementAbi, vaultAbi } from '@desk/sdk'
import { toFunctionSelector, type AbiFunction } from 'viem'
import { DeskClient } from '../client.ts'
import { startStack } from '../stack.ts'
import { whileTimePasses } from '../time.ts'

const SERVICES = ['engine', 'risk', 'relayer', 'recon', 'gas'] as const
const CLIENTS = 20
/** Simulated days in thirty real days, at thirty minutes a day. */
const DAYS_A_MONTH = (30 * 24 * 3_600) / DEFAULT_SIM_DAY_SECONDS

/** The name of a contract function, by its selector. */
const FUNCTIONS = new Map<string, string>(
  [settlementAbi, limitsAbi, vaultAbi, reconAbi, collateralAbi].flatMap((abi) =>
    (abi as readonly { type: string }[])
      .filter((item): item is AbiFunction => item.type === 'function')
      .map((item) => [toFunctionSelector(item), item.name] as const),
  ),
)
/** `eth_call:0x12345678` as `eth_call terms`, where the selector is one of the desk's contracts'. */
const named = (method: string): string => {
  const [name, selector] = method.split(':')
  return selector ? `${name} ${FUNCTIONS.get(selector) ?? selector}` : method
}

type Counts = Map<string, Map<string, number>>
const copyOf = (counts: RpcCounts): Counts =>
  new Map([...counts].map(([who, methods]) => [who, new Map(methods)]))
const since = (now: RpcCounts, before: Counts): Counts =>
  new Map(
    [...now].map(([who, methods]) => [
      who,
      new Map(
        [...methods].map(([method, count]) => [
          method,
          count - (before.get(who)?.get(method) ?? 0),
        ]),
      ),
    ]),
  )
const totalOf = (counts: Counts, who: readonly string[]): number =>
  who.reduce(
    (sum, name) => sum + [...(counts.get(name)?.values() ?? [])].reduce((a, b) => a + b, 0),
    0,
  )

/** The stocks that visitors open positions in: every one but the stock that is set aside for the drills. */
const TRADED = STOCKS.filter((stock) => stock.id !== DEMO.drillStockId)
const NO_LEAST_MARGIN = process.argv.includes('--no-least-margin')
const chain = await startVirtualChain(NO_LEAST_MARGIN ? { leastMargin: 0n } : {})
const stack = await startStack(chain, chain.scheduler)
const { scheduler } = chain
const at = (day: number, share: number): number =>
  stack.clock.epochMs + Math.floor((day + share) * stack.clock.daySeconds * 1_000)
const during = <T>(work: Promise<T>, ms = 2_500): Promise<T> => whileTimePasses(scheduler, work, ms)

try {
  // Day 0: the clients take the faucet and deposit. That is outside the days that are counted.
  const clients: DeskClient[] = []
  for (let number = 1; number <= CLIENTS; number += 1) {
    const client = new DeskClient(stack, localAccount(`count: client ${number}`), 'bot')
    await during(client.onboard(), 2_500)
    clients.push(client)
  }
  const onboarding = copyOf(chain.rpcCounts)

  // Day 1: nobody trades.
  await scheduler.advanceTo(at(1, 0))
  let before = copyOf(chain.rpcCounts)
  await scheduler.advanceTo(at(2, 0))
  const idle = since(chain.rpcCounts, before)

  // Day 2: every client sends five orders in the day session and keeps what it bought.
  before = copyOf(chain.rpcCounts)
  await scheduler.advanceTo(at(2, 0.03))
  let sent = 0
  let filled = 0
  for (const [index, client] of clients.entries()) {
    const stock = TRADED[index % TRADED.length]
    if (!stock) throw new Error('no stock')
    const orders = [
      { symbolId: USD_JPY.id, isBuy: true, size: 1_000n },
      { symbolId: USD_JPY.id, isBuy: index % 2 === 0, size: 2_000n },
      { symbolId: USD_JPY.id, isBuy: true, size: 20_000n },
      { symbolId: stock.id, isBuy: index % 3 !== 0, size: 100n },
      { symbolId: stock.id, isBuy: true, size: 20n },
    ]
    for (const order of orders) {
      sent += 1
      const result = await during(client.order({ ...order, slippageBps: 80n }), 2_000).catch(
        () => null,
      )
      if (result?.status === 'filled') filled += 1
    }
  }
  await scheduler.advanceTo(at(3, 0))
  const traffic = since(chain.rpcCounts, before)
  const carried = (await stack.kernel.budgets()).figures.bySymbol.size
  let positions = 0
  for (const client of clients) {
    for (const symbolId of [USD_JPY.id, ...TRADED.map((stock) => stock.id)]) {
      if ((await client.position(symbolId)).size !== 0n) positions += 1
    }
  }

  // Day 3: the positions are carried, and nothing is ordered.
  before = copyOf(chain.rpcCounts)
  await scheduler.advanceTo(at(4, 0))
  const carry = since(chain.rpcCounts, before)

  const width = [10, 34, 10, 10, 10]
  const row = (cells: (string | number)[]): string =>
    cells.map((cell, i) => String(cell).padStart(width[i] ?? 10)).join('  ')
  console.log(
    `\nRequests to the node in one simulated day (${DEFAULT_SIM_DAY_SECONDS} s), on a local chain with a block a second.`,
  )
  if (NO_LEAST_MARGIN)
    console.log('On a desk without the least margin: every position stands at full leverage.')
  console.log(
    `Traffic: ${sent} orders of ${CLIENTS} accounts, ${filled} filled. Carried into the next day: ${positions} positions in ${carried} symbols.\n`,
  )
  console.log(row(['service', 'method', 'idle', 'traffic', 'carried']))
  for (const service of SERVICES) {
    const methods = new Set([
      ...(idle.get(service)?.keys() ?? []),
      ...(traffic.get(service)?.keys() ?? []),
      ...(carry.get(service)?.keys() ?? []),
    ])
    for (const method of [...methods].sort()) {
      console.log(
        row([
          service,
          named(method),
          idle.get(service)?.get(method) ?? 0,
          traffic.get(service)?.get(method) ?? 0,
          carry.get(service)?.get(method) ?? 0,
        ]),
      )
    }
    console.log(
      row([
        service,
        'all methods',
        totalOf(idle, [service]),
        totalOf(traffic, [service]),
        totalOf(carry, [service]),
      ]),
    )
    console.log('')
  }
  const all = {
    idle: totalOf(idle, SERVICES),
    traffic: totalOf(traffic, SERVICES),
    carry: totalOf(carry, SERVICES),
  }
  console.log(row(['all', 'all methods', all.idle, all.traffic, all.carry]))
  const n = (value: number): string => Math.round(value).toLocaleString('en-US')
  console.log(`\nA month of thirty days is ${DAYS_A_MONTH} simulated days.`)
  console.log(`  nobody trades:              ${n(all.idle * DAYS_A_MONTH)} requests a month`)
  console.log(`  every day like the busy one: ${n(all.traffic * DAYS_A_MONTH)} requests a month`)
  console.log(
    `  one more order:             about ${((all.traffic - all.idle) / Math.max(filled, 1)).toFixed(1)} requests`,
  )
  console.log(
    `  one position carried a day: about ${((all.carry - all.idle) / Math.max(positions, 1)).toFixed(1)} requests`,
  )
  console.log(
    `\nThe clients' own reads (not the desk's): ${n(totalOf(traffic, ['clients']))} on the busy day. Onboarding ${CLIENTS} accounts took ${n(totalOf(onboarding, SERVICES))} requests of the services.`,
  )
} finally {
  stack.stop()
  await chain.stop()
}
