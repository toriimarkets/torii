import type { Address, PublicClient } from 'viem'
import { describe, expect, it } from 'vitest'
import {
  DeskReader,
  MULTICALL3_ADDRESS,
  PositionIndex,
  type ChainWatch,
  type Deployment,
  type DeskEvent,
} from '../src/index.ts'

const deployment = {
  chainId: 31337,
  contracts: {
    settlement: '0x0000000000000000000000000000000000000c01',
    limits: '0x0000000000000000000000000000000000000c02',
    vault: '0x0000000000000000000000000000000000000c03',
    recon: '0x0000000000000000000000000000000000000c04',
  },
} as unknown as Deployment

const account = (n: number): Address => `0x${(n + 1).toString(16).padStart(40, '0')}`
const keyOf = (n: number, symbolId = 1n): string =>
  `${account(n).toLowerCase()}:${String(symbolId)}`

/** A node that answers every read of a position with a size: 1 for the positions that are open, 0 for the rest. */
function nodeOf(open: Set<string>) {
  const node = { requests: 0, positionsRead: 0, read: new Set<string>() }
  const client = {
    chain: { contracts: { multicall3: { address: MULTICALL3_ADDRESS } } },
    multicall: ({
      contracts,
    }: {
      contracts: readonly { functionName: string; args?: readonly unknown[] }[]
    }) => {
      node.requests += 1
      return Promise.resolve(
        contracts.map(({ functionName, args }) => {
          if (functionName === 'getBlockNumber') return { status: 'success', result: 100n }
          if (functionName === 'positionOf') {
            node.positionsRead += 1
            const key = `${String(args?.[0]).toLowerCase()}:${String(args?.[1])}`
            node.read.add(key)
            return { status: 'success', result: { size: open.has(key) ? 1n : 0n } }
          }
          return { status: 'failure', error: new Error(`no answer for ${functionName}`) }
        }),
      )
    },
  } as unknown as PublicClient
  return { node, reader: new DeskReader(client, deployment) }
}

/** A watch that the test tells of events and of blocks gone past. */
function watchOf() {
  const listeners: ((events: readonly DeskEvent[]) => void)[] = []
  const passListeners: ((block: bigint) => void)[] = []
  const watch = {
    on: (listener: (events: readonly DeskEvent[]) => void) => listeners.push(listener),
    onPassed: (listener: (block: bigint) => void) => passListeners.push(listener),
    look: () => Promise.resolve(),
  } as unknown as ChainWatch
  const filled = (n: number, block = 10n): void => {
    const event = {
      contract: 'settlement',
      eventName: 'Filled',
      args: { trader: account(n), symbolId: 1n },
      blockNumber: block,
    } as unknown as DeskEvent
    for (const listener of listeners) listener([event])
  }
  const passed = (block: bigint): void => {
    for (const listener of passListeners) listener(block)
  }
  return { watch, filled, passed }
}

/**
 * A notice of a block gone past has the index read again what stands or may: the positions it holds open, those it
 * has not read, and those marked since they were read. Not those it read with nothing in them: only a fill opens such
 * a position again, the risk kernel signs every fill and reads its position until the chain has it, and whoever signs
 * no fills learns from the kernel which positions stand.
 *
 * From a finding of the independent review (F-69), whose case B this is: the index never forgets a position, and one
 * notice had every position the desk ever had read again, a request for each 400, in each service.
 */
describe('a notice of a block gone past, in a desk that has had many positions', () => {
  it('has the index read again the positions that are open, not every one it ever knew', async () => {
    const KNOWN = 2_000
    const OPEN = 20
    const open = new Set<string>()
    const { node, reader } = nodeOf(open)
    const { watch, filled, passed } = watchOf()
    const index = new PositionIndex(watch)
    // The desk has had KNOWN positions, one account each in the pair; all but the last twenty are closed.
    for (let n = 0; n < KNOWN; n += 1) {
      filled(n)
      if (n >= KNOWN - OPEN) open.add(keyOf(n))
    }
    expect((await index.open(reader)).length).toBe(OPEN)
    expect(index.standing().size).toBe(OPEN)

    // A block gone past: whoever listens is told, and the next ask reads again.
    const before = { ...node }
    passed(50n)
    expect((await index.open(reader)).length).toBe(OPEN)
    expect(node.positionsRead - before.positionsRead, 'positions that hold nothing were read').toBe(
      OPEN,
    )
    expect(node.requests - before.requests).toBe(1)
  })

  it('reads again what it has not read and what was marked since, with what is open', async () => {
    const open = new Set<string>([keyOf(0)])
    const { node, reader } = nodeOf(open)
    const { watch, filled, passed } = watchOf()
    const index = new PositionIndex(watch)
    // Read: 0 open, 1 and 2 closed.
    for (const n of [0, 1, 2]) filled(n)
    await index.open(reader)
    // 2 is marked by the service, as the kernel marks a fill it signs; 3 is one the index has never read.
    index.note(account(2), 1n)
    index.note(account(3), 1n)
    node.read.clear()
    passed(60n)
    await index.open(reader)
    expect([...node.read].sort()).toEqual([keyOf(0), keyOf(2), keyOf(3)].sort())
  })
})

describe('what the index learns of the positions that stand', () => {
  it('notes those it does not hold as standing, and reads them with the next ask', async () => {
    const open = new Set<string>([keyOf(0), keyOf(1), keyOf(4)])
    const { node, reader } = nodeOf(open)
    const { watch, filled } = watchOf()
    const index = new PositionIndex(watch)
    // 0 is open, 1 the index read closed before a fill opened it again in a block nobody heard, 4 it never heard of.
    filled(0)
    filled(1)
    open.delete(keyOf(1))
    await index.open(reader)
    open.add(keyOf(1))
    expect(index.standing()).toEqual(new Set([keyOf(0)]))
    // What the kernel says stands, with a key of another shape that says nothing.
    const learned = index.learn([keyOf(0), keyOf(1), keyOf(4), 'not a key', `${account(5)}:x`])
    expect(learned).toBe(2)
    expect(index.known).toBe(3)
    node.read.clear()
    const positions = await index.open(reader)
    expect([...node.read].sort()).toEqual([keyOf(1), keyOf(4)].sort())
    expect(
      positions.map((one) => `${one.account.toLowerCase()}:${String(one.symbolId)}`).sort(),
    ).toEqual([keyOf(0), keyOf(1), keyOf(4)].sort())
  })
})
