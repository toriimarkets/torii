import { BASE_SEPOLIA_CHAIN_ID, testnetChain } from '@desk/sdk'
import type { Hex } from 'viem'
import { describe, expect, it, vi } from 'vitest'
import { nodeClients } from '../src/process/nodes.ts'

const PLAN = 'https://plan.example/a-key-of-the-plan'
const OPEN = 'https://open.example/'
const SOMEONE = '0x00000000000000000000000000000000000000a1'

type Answer =
  | { result: unknown }
  | { error: { code: number; message: string } }
  | { status: number }
  | { padded: number }
  | { never: true }

/**
 * Two nodes behind one fake `fetch`. Each answers what a test tells it to for a method, and
 * writes down every request it was sent.
 */
function twoNodes() {
  const asked: { node: 'plan' | 'open'; method: string }[] = []
  const answers = {
    plan: new Map<string, Answer>(),
    open: new Map<string, Answer>(),
  }
  const usual: Record<string, unknown> = {
    eth_chainId: '0x14a34',
    eth_blockNumber: '0x64',
    eth_call: '0x' + '00'.repeat(31) + '07',
    eth_getLogs: [],
    eth_getTransactionCount: '0x3',
    eth_getBalance: '0x1',
    eth_sendRawTransaction: '0x' + 'ab'.repeat(32),
  }
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const node = url.startsWith(PLAN) ? 'plan' : 'open'
    const text = typeof init?.body === 'string' ? init.body : ''
    const body = JSON.parse(text) as { id: number; method: string }
    asked.push({ node, method: body.method })
    const answer = answers[node].get(body.method) ?? { result: usual[body.method] }
    if ('status' in answer) return Promise.resolve(new Response('busy', { status: answer.status }))
    // An answer that takes `padded` bytes, of which the result is an empty list.
    if ('padded' in answer) {
      const head = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: [], pad: '' })
      const text = `${head.slice(0, -2)}${'x'.repeat(answer.padded - head.length)}"}`
      return Promise.resolve(
        new Response(text, { headers: { 'Content-Type': 'application/json' } }),
      )
    }
    // A node that takes the request and never answers it.
    if ('never' in answer) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    }
    return Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...answer }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    )
  }) as typeof fetch
  let counted = 0
  let apart = 0
  const nodes = nodeClients({
    chain: testnetChain(BASE_SEPOLIA_CHAIN_ID, PLAN),
    rpcUrl: PLAN,
    publicUrl: OPEN,
    onRequest: () => {
      counted += 1
    },
    onRequestApart: () => {
      apart += 1
    },
    fetchFn,
  })
  const of = (node: 'plan' | 'open') =>
    asked.filter((one) => one.node === node).map((one) => one.method)
  return { nodes, answers, asked, of, counted: () => counted, apart: () => apart }
}

const call = { to: SOMEONE, data: '0x12345678' as Hex } as const
const archive = { error: { code: -32000, message: 'requests of this kind are not on your plan' } }

describe('the reads, the events and what a sender asks, each from its own node', () => {
  it('reads from the node of the plan while it answers', async () => {
    const { nodes, of } = twoNodes()
    await nodes.reads.call(call)
    await nodes.reads.getBalance({ address: SOMEONE })
    expect(of('plan')).toEqual(['eth_call', 'eth_getBalance'])
    expect(of('open')).toEqual([])
  })

  it('takes a read to the public endpoint when the node of the plan does not answer it', async () => {
    const { nodes, answers, of } = twoNodes()
    answers.plan.set('eth_call', { status: 429 })
    answers.plan.set('eth_getBalance', archive)
    expect((await nodes.reads.call(call)).data).toMatch(/07$/)
    expect(await nodes.reads.getBalance({ address: SOMEONE })).toBe(1n)
    // A refusal for being busy is asked once more at the same node, the other refusal is not.
    expect(of('plan')).toEqual(['eth_call', 'eth_call', 'eth_getBalance'])
    expect(of('open')).toEqual(['eth_call', 'eth_getBalance'])
  })

  it('does not take a read that reverts to the public endpoint: a revert is an answer', async () => {
    const { nodes, answers, of } = twoNodes()
    answers.plan.set('eth_call', { error: { code: 3, message: 'execution reverted' } })
    await expect(nodes.reads.call(call)).rejects.toThrow(/reverted/)
    expect(of('open')).toEqual([])
  })

  it("never takes logs, the latest block or a key's count to the public endpoint through the reads", async () => {
    const { nodes, answers, of } = twoNodes()
    for (const method of ['eth_getLogs', 'eth_blockNumber', 'eth_getTransactionCount']) {
      answers.plan.set(method, archive)
    }
    await expect(nodes.reads.getLogs({ fromBlock: 1n, toBlock: 2n })).rejects.toThrow()
    await expect(nodes.reads.getBlockNumber({ cacheTime: 0 })).rejects.toThrow()
    await expect(nodes.reads.getTransactionCount({ address: SOMEONE })).rejects.toThrow()
    expect(of('open')).toEqual([])
  })

  it('reads the events and the latest block from the public endpoint alone', async () => {
    const { nodes, answers, of } = twoNodes()
    await nodes.events.getBlockNumber({ cacheTime: 0 })
    await nodes.events.getLogs({ fromBlock: 1n, toBlock: 2n })
    expect(of('open')).toEqual(['eth_blockNumber', 'eth_getLogs'])
    expect(of('plan')).toEqual([])
    // Not answered there, they are not asked of the node of the plan either.
    answers.open.set('eth_getLogs', archive)
    await expect(nodes.events.getLogs({ fromBlock: 1n, toBlock: 2n })).rejects.toThrow()
    expect(of('plan')).toEqual([])
  })

  it("sends, counts a key's transactions and tries a transaction at the node of the plan alone", async () => {
    const { nodes, answers, of } = twoNodes()
    await nodes.sends.getTransactionCount({ address: SOMEONE, blockTag: 'pending' })
    await nodes.sends.sendRawTransaction({ serializedTransaction: '0x02' })
    await nodes.sends.call(call)
    expect(of('plan')).toEqual(['eth_getTransactionCount', 'eth_sendRawTransaction', 'eth_call'])
    // A trial that the node of the plan does not answer is not made elsewhere: it must see what that node sees.
    answers.plan.set('eth_call', archive)
    await expect(nodes.sends.call(call)).rejects.toThrow()
    expect(of('open')).toEqual([])
  })

  it('counts for the budget what goes to the node of the plan and a read answered in its place, and the events apart', async () => {
    const { nodes, answers, asked, counted, apart } = twoNodes()
    answers.plan.set('eth_call', { status: 503 })
    // Asked twice at the node of the plan, and answered by the public endpoint in its place: three, all the budget's.
    await nodes.reads.call(call)
    // The events cost the node of the plan nothing: counted apart.
    await nodes.events.getBlockNumber({ cacheTime: 0 })
    expect(asked.length).toBe(4)
    expect(counted()).toBe(3)
    expect(apart()).toBe(1)
  })

  it('reads what no decision rests on at the public endpoint, apart, and at the node of the plan when it does not answer', async () => {
    const { nodes, answers, of, counted, apart } = twoNodes()
    expect(await nodes.background.getBalance({ address: SOMEONE })).toBe(1n)
    expect(of('open')).toEqual(['eth_getBalance'])
    expect(of('plan')).toEqual([])
    expect([counted(), apart()]).toEqual([0, 1])
    // The public endpoint refuses: the node of the plan answers, and that one counts.
    answers.open.set('eth_getBalance', archive)
    expect(await nodes.background.getBalance({ address: SOMEONE })).toBe(1n)
    expect(of('plan')).toEqual(['eth_getBalance'])
    expect([counted(), apart()]).toEqual([1, 2])
  })

  it('takes no answer larger than 8 MiB, as a node that refuses it, and takes one of that size', async () => {
    const { nodes, answers } = twoNodes()
    answers.open.set('eth_getLogs', { padded: 8 * 1024 * 1024 })
    expect(await nodes.events.getLogs({ fromBlock: 1n, toBlock: 2n })).toEqual([])
    answers.open.set('eth_getLogs', { padded: 8 * 1024 * 1024 + 1 })
    await expect(nodes.events.getLogs({ fromBlock: 1n, toBlock: 2n })).rejects.toThrow(
      /exceeded the size limit/,
    )
    // So does every other client of the services: the limit is the same for what is read and what is sent.
    answers.plan.set('eth_call', { padded: 8 * 1024 * 1024 + 1 })
    answers.open.set('eth_call', { padded: 8 * 1024 * 1024 + 1 })
    await expect(nodes.sends.call(call)).rejects.toThrow(/exceeded the size limit/)
  })

  it('asks for an answer too large once, and for one the node was too busy to give twice', async () => {
    const { nodes, answers, of } = twoNodes()
    answers.open.set('eth_getLogs', { padded: 8 * 1024 * 1024 + 1 })
    await expect(nodes.events.getLogs({ fromBlock: 1n, toBlock: 2n })).rejects.toThrow(
      /exceeded the size limit/,
    )
    expect(of('open')).toEqual(['eth_getLogs'])
    answers.open.set('eth_getLogs', { status: 503 })
    await expect(nodes.events.getLogs({ fromBlock: 1n, toBlock: 2n })).rejects.toThrow()
    expect(of('open')).toEqual(['eth_getLogs', 'eth_getLogs', 'eth_getLogs'])
  })

  it('gives up on a request that a node takes and never answers after ten seconds a try, two tries', async () => {
    vi.useFakeTimers()
    try {
      const { nodes, answers, of } = twoNodes()
      answers.open.set('eth_getLogs', { never: true })
      let failed: unknown
      const asking = nodes.events
        .getLogs({ fromBlock: 1n, toBlock: 2n })
        .catch((error: unknown) => {
          failed = error
        })
      await vi.advanceTimersByTimeAsync(9_999)
      expect(failed).toBeUndefined()
      await vi.advanceTimersByTimeAsync(15_000)
      await asking
      expect(String(failed)).toMatch(/took too long/)
      expect(of('open')).toEqual(['eth_getLogs', 'eth_getLogs'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses one node for everything when the public endpoint is the node of the plan', () => {
    const one = nodeClients({
      chain: testnetChain(BASE_SEPOLIA_CHAIN_ID, PLAN),
      rpcUrl: 'http://127.0.0.1:8545',
      publicUrl: 'http://127.0.0.1:8545/',
    })
    expect(one.reads).toBe(one.sends)
    expect(one.events).toBe(one.sends)
    expect(one.background).toBe(one.sends)
  })
})
