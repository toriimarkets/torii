import { memoryLogger, memoryStore } from '@desk/runtime'
import {
  chainAccess,
  deskCalls,
  hashPermit,
  domainsOf,
  LOCK,
  SYMBOL_STATE,
  TxSender,
  type ChainAccess,
  type DeskCalls,
  type DeskEvent,
} from '@desk/sdk'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localAccount, startVirtualChain, type VirtualChain } from '../src/index.ts'

/**
 * A service's way to the chain: what it costs in requests to a node, and that it misses
 * nothing. A provider's plan is a number of requests a month, so these counts are part of
 * what the desk promises its operator.
 */
describe("a service's access to the chain", () => {
  let chain: VirtualChain
  let access: ChainAccess
  let calls: DeskCalls
  let relayer: TxSender
  let risk: TxSender
  const log = memoryLogger()
  const alice = localAccount('trader: alice')
  const bob = localAccount('trader: bob')

  /** How many requests `who` has sent, by method, or all together. */
  const sent = (who: string, method?: string): number => {
    const mine = chain.rpcCounts.get(who) ?? new Map<string, number>()
    if (method) {
      return [...mine].reduce(
        (sum, [key, count]) => (key === method || key.startsWith(`${method}:`) ? sum + count : sum),
        0,
      )
    }
    return [...mine.values()].reduce((sum, count) => sum + count, 0)
  }
  const sender = (who: string, account: PrivateKeyAccount): TxSender =>
    new TxSender({
      public: chain.clientsFor(who).public,
      account,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: log.logger,
    })
  /** Lets a second of virtual time pass while something waits for a block. */
  async function mined<T>(work: Promise<T>): Promise<T> {
    await chain.scheduler.advanceBy(1_000)
    return work
  }
  /** The faucet's grant, deposited with a permit: two transactions, and one event of the vault. */
  async function deposit(account: PrivateKeyAccount): Promise<void> {
    await mined(relayer.sendAndWait(calls.faucet(account.address)))
    const { deployment } = chain
    const deadline = BigInt(Math.floor(chain.scheduler.now() / 1_000) + 600)
    const amount = 5_000_000_000n
    const signature = await account.sign({
      hash: hashPermit(domainsOf(deployment).collateral, {
        owner: account.address,
        spender: deployment.contracts.vault,
        value: amount,
        nonce: await access.reader.permitNonce(account.address),
        deadline,
      }),
    })
    await mined(
      relayer.sendAndWait(calls.depositWithPermit(account.address, amount, deadline, signature)),
    )
  }

  beforeAll(async () => {
    chain = await startVirtualChain()
    const { deployment, scheduler } = chain
    calls = deskCalls(deployment)
    access = chainAccess({
      client: chain.clientsFor('service').public,
      deployment,
      clock: { epochMs: deployment.epoch * 1_000, daySeconds: deployment.daySeconds },
      scheduler,
      logger: log.logger,
      maxRangeBlocks: 20n,
    })
    relayer = sender('relayer', chain.operators.relayer)
    risk = sender('risk', chain.operators.riskSigner)
  })

  afterAll(async () => {
    await chain.stop()
  })

  describe('reading', () => {
    it('sends what is asked for together as one request', async () => {
      const { reader } = access
      const before = sent('service')
      const [terms, capital, free, day, net] = await Promise.all([
        reader.terms(3n),
        reader.capital(),
        reader.free(alice.address),
        reader.currentDay(),
        reader.clientNet(3n),
      ])
      expect(sent('service') - before).toBe(1)
      expect(terms.budget).toBe(60_000_000_000n)
      expect(capital).toBe(2_000_000_000_000n)
      expect([free, day, net]).toEqual([0n, 0n, 0n])
      // The same answers as when each is asked alone.
      expect(await reader.capital()).toBe(capital)
      expect(await reader.terms(3n)).toEqual(terms)
    })

    it('sends reads that are awaited one after another as a request each', async () => {
      const { reader } = access
      const before = sent('service')
      await reader.capital()
      await reader.currentDay()
      expect(sent('service') - before).toBe(2)
    })

    it('lets one read fail without the others', async () => {
      const { reader } = access
      // No symbol has the id 99: the limits contract reverts for it.
      const [good, bad] = await Promise.allSettled([reader.capital(), reader.terms(99n)])
      expect(good).toMatchObject({ status: 'fulfilled', value: 2_000_000_000_000n })
      expect(bad.status).toBe('rejected')
    })

    it('asks for a fact once within one piece of work, and again in the next', async () => {
      const once = access.reader.once()
      const before = sent('service')
      const asked = Promise.all([once.capital(), once.terms(3n), once.free(alice.address)])
      // The steps of the work ask again, in their own time. They get the answers that are on their way.
      const again = await Promise.all([once.capital(), once.terms(3n)])
      expect(await asked).toHaveLength(3)
      await once.free(alice.address)
      expect(sent('service') - before).toBe(1)
      expect(again[0]).toBe(2_000_000_000_000n)

      await access.reader.once().capital()
      expect(sent('service') - before).toBe(2)
    })
  })

  describe('sending', () => {
    it('costs three requests a transaction: the dry run, the sending, the receipt', async () => {
      const carol = localAccount('trader: carol')
      // The first transaction of a key also asks for its number and for the fees.
      await mined(relayer.sendAndWait(calls.faucet(carol.address)))
      const before = sent('relayer')
      const dave = localAccount('trader: dave')
      const outcome = await mined(relayer.sendAndWait(calls.faucet(dave.address)))
      expect(outcome.status).toBe('success')
      expect(sent('relayer') - before).toBe(3)
      expect(sent('relayer', 'eth_getTransactionCount')).toBe(1)
      expect(sent('relayer', 'eth_feeHistory')).toBe(1)
    })

    it('tells whoever listens when a block has taken a transaction of the key', async () => {
      const heard: string[] = []
      relayer.onMined((outcome) => heard.push(`${outcome.label}:${outcome.status}`))
      await mined(relayer.sendAndWait(calls.faucet(localAccount('trader: erin').address)))
      expect(heard).toEqual(['faucet:success'])
    })
  })

  describe('watching', () => {
    const heard: DeskEvent[] = []

    it('reads the events of all four contracts in one request, and hands them out in order', async () => {
      access.watch.on((events) => heard.push(...events))
      // The first look finds where the chain is: it asks for the latest block, then for the logs up to it.
      await access.watch.look()
      heard.length = 0
      await deposit(alice)
      await deposit(bob)
      const before = sent('service')
      await access.watch.look()
      expect(sent('service') - before).toBe(1)
      expect(sent('service', 'eth_getLogs')).toBeGreaterThan(0)
      const deposits = heard.filter((event) => event.eventName === 'Deposited')
      expect(deposits.map((event) => event.contract)).toEqual(['vault', 'vault'])
      expect(deposits.map((event) => (event.args as { trader: string }).trader)).toEqual([
        alice.address,
        bob.address,
      ])
      expect(deposits[0]?.blockNumber).toBeLessThan(deposits[1]?.blockNumber ?? 0n)
    })

    it('hears a change of the limits contract and of nothing that is not the desk', async () => {
      heard.length = 0
      await mined(risk.sendAndWait(calls.tightenState(3n, SYMBOL_STATE.closeOnly, LOCK.none)))
      await access.watch.look()
      expect(heard.map((event) => `${event.contract}:${event.eventName}`)).toContain(
        'limits:StateChanged',
      )
      expect(
        heard.every((event) => ['settlement', 'limits', 'vault', 'recon'].includes(event.contract)),
      ).toBe(true)
    })

    it('asks again for the same stretch while nothing happens, one request a look', async () => {
      heard.length = 0
      const next = access.watch.nextBlock
      const before = sent('service')
      await chain.scheduler.advanceBy(3_000)
      await access.watch.look()
      await chain.scheduler.advanceBy(3_000)
      await access.watch.look()
      expect(sent('service') - before).toBe(2)
      expect(access.watch.nextBlock).toBe(next)
      expect(heard).toEqual([])
    })

    it('finds the latest block again before a stretch gets wider than the provider serves', async () => {
      // Twenty blocks a request here. After thirty seconds of nothing the stretch would be wider.
      await chain.scheduler.advanceBy(30_000)
      const before = { all: sent('service'), heads: sent('service', 'eth_blockNumber') }
      const from = access.watch.nextBlock
      await access.watch.look()
      expect(sent('service', 'eth_blockNumber') - before.heads).toBe(1)
      // Two stretches of twenty blocks or less, and the block number.
      expect(sent('service') - before.all).toBe(3)
      expect(access.watch.nextBlock).toBeGreaterThan(from + 30n)
      // From there on a look is one request again.
      await chain.scheduler.advanceBy(2_000)
      await access.watch.look()
      expect(sent('service') - before.all).toBe(4)
    })

    it('misses no event across such a gap', async () => {
      heard.length = 0
      const frank = localAccount('trader: frank')
      await deposit(frank)
      await chain.scheduler.advanceBy(45_000)
      await access.watch.look()
      const deposits = heard.filter((event) => event.eventName === 'Deposited')
      expect(deposits.map((event) => (event.args as { trader: string }).trader)).toEqual([
        frank.address,
      ])
    })
  })

  describe('a service that starts again', () => {
    const store = memoryStore()
    const grace = localAccount('trader: grace')
    const start = (who: string, kept = true): ChainAccess =>
      chainAccess({
        client: chain.clientsFor(who).public,
        deployment: chain.deployment,
        clock: { epochMs: chain.deployment.epoch * 1_000, daySeconds: chain.deployment.daySeconds },
        scheduler: chain.scheduler,
        logger: log.logger,
        maxRangeBlocks: 20n,
        ...(kept ? { store } : {}),
      })

    it('reads the events from where the one before it stopped, and not from the deployment', async () => {
      const first = start('first')
      expect(first.watch.nextBlock).toBe(BigInt(chain.deployment.deployedAtBlock))
      await first.watch.look()
      const stopped = first.watch.nextBlock
      expect(stopped).toBeGreaterThan(BigInt(chain.deployment.deployedAtBlock) + 80n)
      await deposit(grace)

      const second = start('second')
      expect(second.watch.nextBlock).toBe(stopped)
      const heard: DeskEvent[] = []
      second.watch.on((events) => heard.push(...events))
      await second.watch.look()
      expect(
        heard
          .filter((event) => event.eventName === 'Deposited')
          .map((event) => (event.args as { trader: string }).trader),
      ).toEqual([grace.address])
      // The latest block and one stretch of a few blocks. The first one read the whole history, twenty blocks a request.
      expect(sent('second')).toBe(2)
      expect(sent('first')).toBeGreaterThan(5)
      // Without a store there is nothing to carry on from.
      expect(start('third', false).watch.nextBlock).toBe(BigInt(chain.deployment.deployedAtBlock))
    })

    it('knows the positions the one before it knew, and reads each of them once', async () => {
      const first = start('fourth')
      first.positions.note(alice.address, 3n)
      first.positions.note(alice.address, 3n)
      first.positions.note(bob.address, 1n)
      expect(store.journal('positions').read()).toHaveLength(2)

      const second = start('fifth')
      const before = sent('fifth')
      // Nobody holds anything here, but the index has to ask to know that.
      expect(await second.positions.open(second.reader)).toEqual([])
      expect(sent('fifth') - before).toBe(1)
      expect(await second.positions.open(second.reader)).toEqual([])
      expect(sent('fifth') - before).toBe(1)
      second.positions.note(alice.address, 3n)
      expect(store.journal('positions').read()).toHaveLength(2)
    })

    it('reads the events again from the deployment when the positions it had written down are gone', async () => {
      // The cursor is written with how many positions stand beside it.
      const first = start('sixth')
      await chain.scheduler.advanceBy(3_000)
      await first.watch.look()
      const kept = store.slot<{ next: bigint; positions?: number }>('chain-cursor').read()
      expect(kept?.positions).toBe(2)
      expect(kept?.next).toBeGreaterThan(BigInt(chain.deployment.deployedAtBlock))

      // A volume that kept the cursor and lost the journal: the events that named the positions are behind
      // the cursor, and a service that carried on from it would never know of them.
      const damaged = memoryStore()
      damaged.slot('chain-cursor').write(kept)
      const again = chainAccess({
        client: chain.clientsFor('seventh').public,
        deployment: chain.deployment,
        clock: { epochMs: chain.deployment.epoch * 1_000, daySeconds: chain.deployment.daySeconds },
        scheduler: chain.scheduler,
        logger: log.logger,
        maxRangeBlocks: 20n,
        store: damaged,
      })
      expect(again.watch.nextBlock).toBe(BigInt(chain.deployment.deployedAtBlock))
      expect(
        log.lines.some(
          (line) =>
            line.event === 'positions that were written down are gone: the events are read again',
        ),
      ).toBe(true)
      // With the journal there, the same cursor is carried on from.
      expect(start('eighth').watch.nextBlock).toBe(kept?.next)
    })
  })

  describe('what a service keeps of the limits contract', () => {
    it('is read once for all symbols, and kept while nothing changes', async () => {
      const { limits } = access
      limits.changed()
      const before = sent('service')
      const terms = await limits.terms(3n)
      expect(sent('service') - before).toBe(1)
      expect(terms.state).toBe(SYMBOL_STATE.closeOnly)
      expect((await limits.terms(1n)).isCurrencyPair).toBe(true)
      expect((await limits.symbol(4n)).day.day).toBe(0)
      expect(await limits.capital()).toBe(2_000_000_000_000n)
      await chain.scheduler.advanceBy(20_000)
      await limits.terms(5n)
      expect(sent('service') - before).toBe(1)
    })

    it('is read again when an event says the contract changed, and not before', async () => {
      const { limits, watch } = access
      await mined(risk.sendAndWait(calls.tightenState(4n, SYMBOL_STATE.closeOnly, LOCK.none)))
      // Nobody has told the view yet: it holds what it read.
      expect((await limits.terms(4n)).state).toBe(SYMBOL_STATE.open)
      await watch.look()
      expect((await limits.terms(4n)).state).toBe(SYMBOL_STATE.closeOnly)
    })

    it('is read again after a minute in any case', async () => {
      const { limits } = access
      const before = sent('service')
      await chain.scheduler.advanceBy(61_000)
      await limits.terms(3n)
      expect(sent('service') - before).toBe(1)
    })

    it('works out the day and the session from the clock, as the contract does from a block', async () => {
      const { limits, reader } = access
      const { deployment, scheduler } = chain
      const dayMs = deployment.daySeconds * 1_000
      // Into the night of day 0: the stock market's day session is the first three fifths of a day.
      await scheduler.advanceTo(deployment.epoch * 1_000 + Math.floor(dayMs * 0.7))
      const kept = await limits.terms(3n)
      const asked = await reader.terms(3n)
      expect([kept.today, kept.daySession]).toEqual([0n, false])
      expect([asked.today, asked.daySession]).toEqual([0n, false])
      // Twenty seconds before day 1 the view reads the chain. Forty seconds later it has asked nothing since,
      // and says day 1 and an open session all the same: those two it works out itself.
      await scheduler.advanceTo(deployment.epoch * 1_000 + dayMs - 20_000)
      limits.changed()
      expect((await limits.terms(3n)).today).toBe(0n)
      const before = sent('service')
      await scheduler.advanceTo(deployment.epoch * 1_000 + dayMs + 20_000)
      const next = await limits.terms(3n)
      expect(sent('service') - before).toBe(0)
      expect([next.today, next.daySession]).toEqual([1n, true])
      expect((await reader.terms(3n)).today).toBe(1n)
      // The band is still the one of day 0: nobody has rolled the day here.
      expect(next.bandDay).toBe(0n)
    })
  })
})
