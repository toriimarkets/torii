import { STARTING_VALUES } from '@desk/params'
import { memoryLogger, memoryStore, type Store } from '@desk/runtime'
import {
  DeskReader,
  deskCalls,
  GasWatch,
  NotATestnetError,
  NotSentError,
  TxSender,
  WouldRevertError,
  type DeskCalls,
  type SendRequest,
} from '@desk/sdk'
import { parseEther, type Address, type Hex, type PublicClient } from 'viem'
import { mainnet } from 'viem/chains'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localAccount, startVirtualChain, type VirtualChain } from '../src/index.ts'

describe('sending transactions', () => {
  let chain: VirtualChain
  let relayer: TxSender
  let reader: DeskReader
  let calls: DeskCalls
  const log = memoryLogger()
  const alice = localAccount('trader: alice')
  const bob = localAccount('trader: bob')

  beforeAll(async () => {
    chain = await startVirtualChain()
    const account = chain.operators.relayer
    relayer = new TxSender({
      public: chain.public,
      account,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: log.logger,
    })
    reader = new DeskReader(chain.public, chain.deployment)
    calls = deskCalls(chain.deployment)
  })

  afterAll(async () => {
    await chain.stop()
  })

  /** Lets a second of virtual time pass while something waits for a block. */
  async function mined<T>(work: Promise<T>): Promise<T> {
    await chain.scheduler.advanceBy(1_000)
    return work
  }

  it('sends a transaction and reports the block that took it', async () => {
    const outcome = await mined(relayer.sendAndWait(calls.faucet(alice.address)))
    expect(outcome).toMatchObject({ status: 'success', label: 'faucet' })
    expect(await reader.balanceOf(alice.address)).toBe(5_000_000_000n)
    expect(await reader.faucetClaimed(alice.address)).toBe(true)
    expect(
      log.lines.some((line) => line.event === 'transaction sent' && line.fields.label === 'faucet'),
    ).toBe(true)
  })

  it('does not send what the contracts would refuse, and names the refusal', async () => {
    const before = await chain.public.getTransactionCount({ address: relayer.address })
    const refused = await relayer.send(calls.faucet(alice.address)).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(WouldRevertError)
    expect((refused as WouldRevertError).refusal).toEqual({
      name: 'AlreadyClaimed',
      args: [alice.address],
    })
    expect((refused as WouldRevertError).message).toContain('faucet would revert: AlreadyClaimed(')
    await chain.scheduler.advanceBy(1_000)
    expect(await chain.public.getTransactionCount({ address: relayer.address })).toBe(before)
  })

  it('sends a doomed transaction when told to, so that the refusal is on the chain', async () => {
    const outcome = await mined(
      relayer.sendAndWait({ ...calls.faucet(alice.address), force: true }),
    )
    expect(outcome.status).toBe('reverted')
    expect(log.lines.some((line) => line.event === 'transaction reverted')).toBe(true)
  })

  it('numbers several transactions itself, and they land in one block in order', async () => {
    const carol = localAccount('trader: carol')
    const dave = localAccount('trader: dave')
    const sent = await Promise.all([
      relayer.send(calls.faucet(bob.address)),
      relayer.send(calls.faucet(carol.address)),
      relayer.send(calls.faucet(dave.address)),
    ])
    const outcomes = await mined(Promise.all(sent.map((transaction) => transaction.wait())))
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['success', 'success', 'success'])
    expect(new Set(outcomes.map((outcome) => outcome.blockNumber)).size).toBe(1)
    const positions = await Promise.all(
      sent.map(
        async ({ hash }) => (await chain.public.getTransactionReceipt({ hash })).transactionIndex,
      ),
    )
    expect(positions).toEqual([0, 1, 2])
  })

  it('carries on after a refusal in the middle of a queue', async () => {
    const erin = localAccount('trader: erin')
    const first = relayer.send(calls.faucet(alice.address)).catch((error: unknown) => error)
    const second = relayer.send(calls.faucet(erin.address))
    expect(await first).toBeInstanceOf(WouldRevertError)
    expect((await mined((await second).wait())).status).toBe('success')
  })

  it('reads what a client can trade on: free collateral less a pending withdrawal', async () => {
    expect(await reader.available(alice.address)).toBe(0n)
    expect(await reader.pendingWithdrawal(alice.address)).toEqual({ amount: 0n, readyAt: 0n })
    expect(await reader.upToDate()).toBe(true)
    expect(await reader.lastAttestedDay()).toBeNull()
    expect(await reader.currentDay()).toBe(0n)
    const terms = await reader.terms(3n)
    expect(terms.isCurrencyPair).toBe(false)
    expect(terms.budget).toBe(60_000_000_000n)
    expect((await reader.terms(1n)).isCurrencyPair).toBe(true)
  })

  it('refuses a chain that is not a testnet', () => {
    expect(
      () =>
        new TxSender({
          public: chain.public,
          account: chain.operators.relayer,
          chain: mainnet,
          scheduler: chain.scheduler,
          logger: log.logger,
        }),
    ).toThrow(NotATestnetError)
  })

  it('warns when a sending key runs low on gas', async () => {
    const poor = localAccount('an empty key')
    const atTheCapWei = parseEther('0.001')
    const watch = new GasWatch({
      client: chain.public,
      accounts: [
        { role: 'relayer', address: relayer.address, atTheCapWei },
        { role: 'guardian', address: poor.address, atTheCapWei },
      ],
      scheduler: chain.scheduler,
      logger: log.logger,
    })
    const readings = await watch.check()
    expect(readings.map((reading) => [reading.role, reading.low])).toEqual([
      ['relayer', false],
      ['guardian', true],
    ])
    expect(watch.latest).toBe(readings)
    const warning = log.lines.find((line) => line.event === 'a sending key is low on gas')
    expect(warning?.fields).toMatchObject({ role: 'guardian', address: poor.address })

    // It keeps looking, and sees the key funded.
    const stop = watch.start(30_000)
    await chain.fundEth(poor.address, '1')
    await chain.scheduler.advanceBy(31_000)
    expect(watch.latest.every((reading) => !reading.low)).toBe(true)
    stop()
  })
})

/**
 * What the sender owes whoever relies on it, beyond sending. From four leads of the independent
 * review: a signer that is a contract and tells a trial from a transaction, clients' requests
 * that stand in front of the desk's own transaction, a tip that somebody else sets, and a
 * transaction that the node forgets.
 */
describe('the line of a sending key, its fees, and a transaction that no block takes', () => {
  let chain: VirtualChain
  let calls: DeskCalls
  const log = memoryLogger()
  const made = (number: number): Address => `0x${number.toString(16).padStart(40, '0')}`
  const senderOf = (): TxSender =>
    new TxSender({
      public: chain.public,
      account: chain.operators.relayer,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: log.logger,
    })
  /** What stands for a transaction of the desk's own: the same call, not marked as a client's request. */
  const own = (to: Address, urgent = false): SendRequest => ({
    ...calls.faucet(to),
    forClient: false,
    urgent,
  })
  /** What stands for the fill of an order that is locked: the desk's own, and hedged already. */
  const fillOf = (to: Address): SendRequest => ({ ...own(to), hedged: true })
  /** What stands for the desk's answer to a request to close: hedged already, and behind the desk's own. */
  const answerOf = (to: Address): SendRequest => ({ ...own(to), hedged: true, onRequest: true })

  beforeAll(async () => {
    chain = await startVirtualChain()
    calls = deskCalls(chain.deployment)
  })

  afterAll(async () => {
    await chain.stop()
  })

  it('tries a transaction as it will be sent, with its gas limit and at its fee, and pays for none that the block refuses', async () => {
    // Two contracts that tell a trial from a transaction. One goes through only with more gas left than a
    // transaction is given, the other only where gas costs nothing: a call that names no gas limit and no
    // fee is both. A signer that is a contract could answer so, and have the relayer pay for a transaction
    // that the block refuses.
    const byGas = made(0xfa2ed)
    const byPrice = made(0xfa2ee)
    // GAS, 2,000,000, LT, JUMPI to STOP; else REVERT.
    await chain.test.setCode({ address: byGas, bytecode: '0x5a621e848010600c575f5ffd5b00' })
    // GASPRICE, JUMPI to REVERT; else STOP.
    await chain.test.setCode({ address: byPrice, bytecode: '0x3a600557005b5f5ffd' })
    const relayer = senderOf()
    const paidBefore = await chain.public.getBalance({ address: relayer.address })
    for (const to of [byGas, byPrice]) {
      const work = relayer
        .sendAndWait({ to, data: '0x', label: 'what only a trial lets through' })
        .catch((error: unknown) => error)
      await chain.scheduler.advanceBy(2_000)
      expect(await work).toBeInstanceOf(WouldRevertError)
    }
    expect(await chain.public.getBalance({ address: relayer.address })).toBe(paidBefore)
  })

  it('takes a node that does not answer the trial for what it is: nothing was sent, and the contracts refused nothing', async () => {
    const silent = {
      ...chain.public,
      call: () => Promise.reject(new Error('socket hang up')),
    } as unknown as PublicClient
    const relayer = new TxSender({
      public: silent,
      account: chain.operators.relayer,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: log.logger,
    })
    const count = await chain.public.getTransactionCount({ address: relayer.address })
    const failed = await relayer.send(own(made(0xa0))).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(NotSentError)
    expect(failed).not.toBeInstanceOf(WouldRevertError)
    expect(await chain.public.getTransactionCount({ address: relayer.address })).toBe(count)
  })

  it('sends what cuts risk first, then the desk’s own, then its answers to requests to close, then what it relays for clients', async () => {
    const relayer = senderOf()
    const order: string[] = []
    const note = (who: string) => () => {
      order.push(who)
    }
    // Twenty requests of strangers that the contracts refuse: withdrawals nobody asked for.
    for (let number = 1; number <= 20; number += 1) {
      void relayer.send(calls.executeWithdraw(made(number))).then(note('client'), note('client'))
    }
    // Two answers to requests to close, which anybody can bring about with a transaction of their own.
    const answers = [0xad, 0xae].map((number) =>
      relayer.send(answerOf(made(number))).then(note('answer')),
    )
    // In the same instant and after them, a transaction of the desk's own, the fill of a locked order, and
    // one that cuts risk. The fill may pay more than the other of the desk's own, and it keeps its place:
    // its lock has seconds, a request two simulated days.
    const mine = relayer.send(own(made(0xaa))).then(note('desk'))
    const filled = relayer.send(fillOf(made(0xac))).then(note('fill'))
    const pressing = relayer.send(own(made(0xab), true)).then(note('urgent'))
    await chain.scheduler.advanceBy(2_000)
    await Promise.all([mine, filled, pressing, ...answers])
    expect(order.slice(0, 5)).toEqual(['urgent', 'desk', 'fill', 'answer', 'answer'])
    expect(order.filter((who) => who === 'client')).toHaveLength(20)
  })

  it('offers no more than its cap, whatever the last block tipped', async () => {
    const other = chain.wallet(chain.operators.admin)
    const filler = await other.sendTransaction({
      account: chain.operators.admin,
      chain: chain.chain,
      to: made(0xcc),
      value: 0n,
      gas: 21_000n,
      maxPriorityFeePerGas: 1_000_000_000_000n,
      maxFeePerGas: 2_000_000_000_000n,
    })
    // The relayer is asked to send while the block that holds that transaction is the last one.
    for (let second = 0; second < 5; second += 1) {
      await chain.scheduler.advanceBy(1_000)
      if (await chain.public.getTransactionReceipt({ hash: filler }).catch(() => null)) break
    }
    const relayer = senderOf()
    const ordinary = await relayer.send(own(made(0xbb)))
    const urgent = await relayer.send(own(made(0xbc), true))
    const { ordinary: cap, urgent: urgentCap } = STARTING_VALUES.feeCapWei
    const sent = await chain.public.getTransaction({ hash: ordinary.hash })
    // The last block tipped a thousand gwei. The tip is inside the cap, and so is the whole fee.
    expect(sent.maxPriorityFeePerGas).toBe(cap)
    expect(sent.maxFeePerGas).toBe(cap)
    const pressing = await chain.public.getTransaction({ hash: urgent.hash })
    expect(pressing.maxPriorityFeePerGas).toBe(urgentCap)
    expect(pressing.maxFeePerGas).toBe(urgentCap)
    await chain.scheduler.advanceBy(2_000)
    expect((await ordinary.wait()).status).toBe('success')
  })

  it('sends nothing while the base fee is above the cap, and says so at once', async () => {
    await chain.scheduler.advanceBy(20_000)
    const { ordinary: cap, urgent: urgentCap } = STARTING_VALUES.feeCapWei
    await chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: cap * 3n })
    await chain.scheduler.advanceBy(1_000)
    const relayer = senderOf()
    const count = await chain.public.getTransactionCount({ address: relayer.address })
    await expect(relayer.send(own(made(0xd0)))).rejects.toThrow(NotSentError)
    expect(await chain.public.getTransactionCount({ address: relayer.address })).toBe(count)
    expect(
      log.lines.some(
        (line) =>
          line.event === 'the network asks more for gas than a transaction of this key may pay',
      ),
    ).toBe(true)
    // What cuts risk may pay ten times as much, and goes.
    expect(cap * 3n).toBeLessThan(urgentCap)
    const pressing = await relayer.send(own(made(0xd1), true))
    await chain.scheduler.advanceBy(2_000)
    expect((await pressing.wait()).status).toBe('success')
    // So may the fill of an order that is locked: the desk has hedged it, and a fill that is not sent
    // costs the hedge's way back.
    const filled = await relayer.send(fillOf(made(0xd2)))
    const sent = await chain.public.getTransaction({ hash: filled.hash })
    expect(sent.maxFeePerGas).toBeGreaterThan(cap)
    expect(sent.maxFeePerGas).toBeLessThanOrEqual(urgentCap)
    await chain.scheduler.advanceBy(2_000)
    expect((await filled.wait()).status).toBe('success')
  })

  it('hands a transaction that the node forgot to it again, and the next one is not left behind a gap', async () => {
    // The base fee has come down again by now.
    await chain.scheduler.advanceBy(60_000)
    const sender = senderOf()
    const lost = await sender.send(own(made(0xdd)))
    await chain.test.dropTransaction({ hash: lost.hash })
    const next = await sender.send(own(made(0xee)))
    // Neither is in a block while the first is gone: the second waits behind the gap.
    await chain.scheduler.advanceBy(5_000)
    expect(
      await chain.public.getTransactionReceipt({ hash: next.hash }).catch(() => null),
    ).toBeNull()
    await chain.scheduler.advanceBy(25_000)
    expect((await lost.wait()).status).toBe('success')
    expect((await next.wait()).status).toBe('success')
    expect(
      log.lines.some(
        (line) => line.event === 'a transaction that no block had taken was sent again',
      ),
    ).toBe(true)
  })

  /** Holds the base fee at a figure for so many seconds: the local node lets it fall an eighth a block. */
  async function holdBaseFee(baseFeePerGas: bigint, seconds: number): Promise<void> {
    for (let second = 0; second < seconds; second += 1) {
      await chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas })
      await chain.scheduler.advanceBy(1_000)
    }
  }

  it('leaves a transaction that the fee has outgrown at its cap, and sends it for more once the cap has room', async () => {
    await chain.scheduler.advanceBy(60_000)
    const { ordinary: cap } = STARTING_VALUES.feeCapWei
    const sender = senderOf()
    const stranded = await sender.send(own(made(0xf0)))
    const offered = (await chain.public.getTransaction({ hash: stranded.hash })).maxFeePerGas ?? 0n
    expect(offered).toBeLessThan(cap)
    // Before a block takes it the network asks three times the cap, and goes on asking it.
    await holdBaseFee(cap * 3n, 45)
    expect(
      await chain.public.getTransactionReceipt({ hash: stranded.hash }).catch(() => null),
    ).toBeNull()
    // The fee comes down again, an eighth a block. The transaction is sent again for what is asked now.
    await chain.scheduler.advanceBy(90_000)
    const outcome = await stranded.wait()
    expect(outcome.status).toBe('success')
    expect(outcome.hash).not.toBe(stranded.hash)
    const mined = await chain.public.getTransaction({ hash: outcome.hash })
    expect(mined.maxFeePerGas).toBeGreaterThan(offered)
    expect(mined.maxFeePerGas).toBeLessThanOrEqual(cap)
  })

  it('lets a transaction that stands before one which cuts risk pay what that one may', async () => {
    await chain.scheduler.advanceBy(60_000)
    const { ordinary: cap, urgent: urgentCap } = STARTING_VALUES.feeCapWei
    const sender = senderOf()
    const inTheWay = await sender.send(own(made(0xf1)))
    // The network asks three times what an ordinary transaction may pay: the one just sent is stranded,
    // and a key's transactions are taken in the order of their numbers.
    await holdBaseFee(cap * 3n, 2)
    const pressing = await sender.send(own(made(0xf2), true))
    await holdBaseFee(cap * 3n, 30)
    const first = await inTheWay.wait()
    expect(first.status).toBe('success')
    expect((await pressing.wait()).status).toBe('success')
    const paid = (await chain.public.getTransaction({ hash: first.hash })).maxFeePerGas ?? 0n
    expect(paid).toBeGreaterThan(cap)
    expect(paid).toBeLessThanOrEqual(urgentCap)
  })
})

/**
 * What waits behind a transaction that no block takes.
 *
 * A key's transactions are taken in the order of their numbers, so one that no block takes holds up
 * everything of the key behind it. A fill that the desk has hedged already waited behind one that the
 * fee had outgrown, though it may pay ten times as much: the one in front was raised only for a
 * transaction that cuts risk, and only after twenty seconds, which is a lock's whole time. And a count
 * of the key that the node gave one too high, once, left a number to nobody: what came after it waited
 * out the two minutes of its receipt. From a lead of the independent review.
 */
describe('what waits behind a transaction that no block takes', () => {
  let chain: VirtualChain
  let calls: DeskCalls
  const log = memoryLogger()
  const { ordinary, urgent } = STARTING_VALUES.feeCapWei
  const made = (number: number): Address => `0x${number.toString(16).padStart(40, '0')}`
  const senderWith = (client: PublicClient): TxSender =>
    new TxSender({
      public: client,
      account: chain.operators.relayer,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: log.logger,
    })
  /** What stands for a transaction of the desk's own: the same call, not marked as a client's request. */
  const own = (to: Address, pressing = false): SendRequest => ({
    ...calls.faucet(to),
    forClient: false,
    urgent: pressing,
  })
  /** The seconds until a block has the transaction, looked at once a second, or null within `most`. */
  const minedWithin = async (hash: `0x${string}`, most: number): Promise<number | null> => {
    for (let second = 1; second <= most; second += 1) {
      await chain.scheduler.advanceBy(1_000)
      if (await chain.public.getTransactionReceipt({ hash }).catch(() => null)) return second
    }
    return null
  }
  /** Holds the base fee at a figure for so many seconds, block by block, while the test moves time. */
  const holdFee = (fee: bigint, seconds: number): void => {
    chain.scheduler.spawn(async () => {
      for (let second = 0; second < seconds; second += 1) {
        await chain.scheduler.track(chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: fee }))
        await chain.scheduler.sleep(1_000)
      }
    })
  }

  beforeAll(async () => {
    chain = await startVirtualChain()
    calls = deskCalls(chain.deployment)
  })

  afterAll(async () => {
    await chain.stop()
  })

  it('raises the one in front at once, within the higher cap, when a fill that the desk hedged waits behind it', async () => {
    const sender = senderWith(chain.public)
    await chain.scheduler.advanceBy(3_000)
    const stranded = await sender.send(own(made(0xd2)))
    // Before a block takes it the network asks nine times what an ordinary transaction may pay, and less
    // than what a fill that the desk has hedged may pay.
    const fee = ordinary * 9n
    expect(fee).toBeLessThan(urgent)
    holdFee(fee, 50)
    try {
      await chain.scheduler.advanceBy(2_000)
      const fill = await sender.send({ ...own(made(0xd3)), hedged: true })
      // In a few seconds, well inside the twenty of a lock.
      const seconds = await minedWithin(fill.hash, 40)
      expect(seconds).not.toBeNull()
      expect(seconds ?? 99).toBeLessThanOrEqual(5)
      const first = await stranded.wait()
      expect(first.status).toBe('success')
      expect(first.hash).not.toBe(stranded.hash)
      const paid = (await chain.public.getTransaction({ hash: first.hash })).maxFeePerGas ?? 0n
      expect(paid).toBeGreaterThan(ordinary)
      expect(paid).toBeLessThanOrEqual(urgent)
    } finally {
      // The fee falls back an eighth a block once nobody holds it up.
      await chain.scheduler.advanceBy(80_000)
    }
  }, 180_000)

  it('hands the one in front to the node again within seconds when what cuts risk waits behind it', async () => {
    const sender = senderWith(chain.public)
    const lost = await sender.send(own(made(0xd1)))
    await chain.test.dropTransaction({ hash: lost.hash })
    const next = await sender.send(own(made(0xd4), true))
    const seconds = await minedWithin(next.hash, 60)
    expect(seconds).not.toBeNull()
    expect(seconds ?? 99).toBeLessThanOrEqual(5)
    expect((await lost.wait()).status).toBe('success')
  }, 120_000)

  it('fills the gap that a count which the node gave one too high leaves, within seconds, behind any transaction', async () => {
    let lied = false
    // The node counts one transaction of the key too many, once.
    const client = new Proxy(chain.public, {
      get(target, property, receiver) {
        if (property === 'getTransactionCount') {
          return async (args: Parameters<PublicClient['getTransactionCount']>[0]) => {
            const count = await target.getTransactionCount(args)
            if (lied) return count
            lied = true
            return count + 1
          }
        }
        return Reflect.get(target, property, receiver) as unknown
      },
    })
    const sender = senderWith(client)
    await chain.scheduler.advanceBy(3_000)
    const first = await sender.send(own(made(0xd5)))
    const second = await sender.send(own(made(0xd6)))
    // Both wait behind the number that nobody has, until the key sees that they are held up. Ordinary
    // transactions, which are handed in again after twenty seconds: the gap is looked for after three.
    const seconds = await minedWithin(first.hash, 150)
    expect(seconds).not.toBeNull()
    expect(seconds ?? 999).toBeLessThanOrEqual(5)
    expect((await first.wait()).status).toBe('success')
    expect((await second.wait()).status).toBe('success')
    expect(
      log.lines.filter((line) => line.event === 'a gap in the numbers of this key was filled'),
    ).toHaveLength(1)
    // A transaction sent after them takes the next number, and is taken at once.
    const after = await sender.send(own(made(0xd7)))
    expect(await minedWithin(after.hash, 5)).not.toBeNull()
  }, 300_000)

  /**
   * F-17 (a) of the third pass, from the reviewer's test of it (ra4-f17-gap). A relayer that was started
   * again took the number of a fill that the one before it had left waiting, stranded by the fee: its own
   * hedged fill replaced it, and that fill was given up and its hedge undone. A sender now writes down
   * what it sends, and one of the same key that starts with it carries those on.
   */
  it('carries on, in a sender of the same key that starts again, what the one before it left waiting', async () => {
    const kept = memoryStore()
    // The first one's writes end with it, as a process's do.
    let alive = true
    const ownStore: Store = {
      ...kept,
      slot: <T>(name: string) => {
        const slot = kept.slot<T>(name)
        return {
          read: slot.read,
          write: (value: T) => {
            if (alive) slot.write(value)
          },
        }
      },
    }
    const senderOf = (store: Store): TxSender =>
      new TxSender({
        public: chain.public,
        account: chain.operators.relayer,
        chain: chain.chain,
        scheduler: chain.scheduler,
        logger: log.logger,
        store,
      })
    await chain.scheduler.advanceBy(3_000)
    const first = senderOf(ownStore)
    const earlier = await first.send({ ...calls.recount(3n, true, []), label: 'earlier fill' })
    const { nonce, input } = await chain.public.getTransaction({ hash: earlier.hash })
    // The network asks nine times what an ordinary transaction may pay, from the next block on.
    holdFee(ordinary * 9n, 60)
    try {
      await chain.scheduler.advanceBy(2_000)
      // The first process is gone. A new one of the same key sends a hedged fill.
      alive = false
      const second = senderOf(kept)
      const next = await second.send({ ...calls.recount(3n, false, []), hedged: true })
      const seconds = await minedWithin(next.hash, 40)
      expect(seconds).not.toBeNull()
      expect(seconds ?? 99).toBeLessThanOrEqual(10)
      // The earlier fill kept its number, and a block took it, at a higher fee.
      expect((await chain.public.getTransaction({ hash: next.hash })).nonce).toBe(nonce + 1)
      const again = log.lines
        .filter(
          (line) =>
            line.event === 'a transaction that no block had taken was sent again' &&
            line.fields.label === 'earlier fill',
        )
        .map((line) => line.fields.hash as `0x${string}`)
      const taken = await chain.public.getTransactionReceipt({ hash: again.at(-1) ?? '0x' })
      expect(taken.status).toBe('success')
      const carried = await chain.public.getTransaction({ hash: taken.transactionHash })
      expect({ nonce: carried.nonce, input: carried.input }).toEqual({ nonce, input })
      expect(carried.maxFeePerGas ?? 0n).toBeGreaterThan(ordinary)
    } finally {
      await chain.scheduler.advanceBy(80_000)
    }
  }, 300_000)
})

/**
 * F-17 (a) of the fourth pass, the reviewer's reader's test of it (ra5-f17), copied as it was, with what it
 * printed held by expectations.
 *
 * (1) What is left, and bounded: a transaction that the fee strands past its validity is mined once the fee
 * comes down, and reverts, whichever sender of the key hands it in, the one that sent it or one that carries
 * it on. That is one transaction's gas and nothing more: only another transaction of its number keeps it out
 * of a block, and that is a transaction's gas too.
 *
 * (2) Two senders of one key alive at once, each with a store of its own, took each other's numbers: of four
 * transactions sent together, the second sender's hedged fill was refused at the number the first had just
 * taken, and was not sent. A sender whose transaction the node refuses because another holds its number now
 * numbers it after that one and hands it in again.
 *
 * VALID_UNTIL: a contract that does nothing until a second written into its code and reverts after it,
 * whatever it is asked, as a fill under a lock does after the lock's end. Hand-written:
 *   TIMESTAMP PUSH4 T LT PUSH1 0b JUMPI STOP 0b: JUMPDEST PUSH1 0 PUSH1 0 REVERT
 */
describe('ra5: F-17 (a), what a sender carries on, and two senders of one key', () => {
  const VALID: Address = '0x000000000000000000000000000000000000f111'
  const codeUntil = (t: number): Hex =>
    `0x4263${t.toString(16).padStart(8, '0')}10600b57005b60006000fd` as Hex
  let chain: VirtualChain
  const { ordinary } = STARTING_VALUES.feeCapWei
  const senderOf = (store: ReturnType<typeof memoryStore>, log = memoryLogger()) =>
    new TxSender({
      public: chain.public,
      account: chain.operators.relayer,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: log.logger,
      store,
    })
  const holdFee = (fee: bigint, seconds: number): void => {
    chain.scheduler.spawn(async () => {
      for (let s = 0; s < seconds; s += 1) {
        await chain.scheduler.track(chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: fee }))
        await chain.scheduler.sleep(1_000)
      }
    })
  }
  const receipt = (hash: Hex) => chain.public.getTransactionReceipt({ hash }).catch(() => null)

  beforeAll(async () => {
    chain = await startVirtualChain()
  })
  afterAll(async () => {
    await chain.stop()
  })

  it('(1) carries on a transaction that can no longer be valid: is it sent again, and paid for?', async () => {
    const now = Math.floor(chain.scheduler.now() / 1_000)
    await chain.test.setCode({ address: VALID, bytecode: codeUntil(now + 15) })
    const store = memoryStore()
    const first = senderOf(store)
    const paidBefore = await chain.public.getBalance({ address: chain.operators.relayer.address })
    const request: SendRequest = {
      to: VALID,
      data: '0x',
      label: 'a fill whose lock ends in 15 s',
      gas: 60_000n,
    }
    const sent = await first.send(request)
    // Stranded by the fee for 40 s; the first sender is gone at once.
    holdFee(ordinary * 9n, 40)
    await chain.scheduler.advanceBy(5_000)
    const log = memoryLogger()
    senderOf(store, log)
    await chain.scheduler.advanceBy(80_000)
    const r = await receipt(sent.hash)
    let other: string | null = null
    if (!r) {
      // Another hash: the carried-on sending may have been raised.
      const tx = await chain.public.getTransaction({ hash: sent.hash }).catch(() => null)
      other = tx ? 'still known, unmined' : 'unknown to the node'
    }
    const paid =
      paidBefore - (await chain.public.getBalance({ address: chain.operators.relayer.address }))
    const carried = log.lines.filter((l) => l.event.includes('carried on')).map((l) => l.event)
    console.log(
      '(1) lock ended at',
      now + 15,
      '| the old transaction:',
      r
        ? `${r.status} in a block at ${(await chain.public.getBlock({ blockNumber: r.blockNumber })).timestamp}`
        : other,
      '| relayer paid',
      paid,
      'wei | said:',
      JSON.stringify(carried),
    )
    expect(carried.length).toBeGreaterThan(0)
    // The bound: it is mined after its time and reverts, and the key pays that one transaction's gas.
    expect(r?.status).toBe('reverted')
    expect(paid).toBe((r?.gasUsed ?? 0n) * (r?.effectiveGasPrice ?? 0n))
  }, 200_000)

  it('(2) two senders of one key alive at once, each with a store of its own', async () => {
    await chain.scheduler.advanceBy(5_000)
    const a = senderOf(memoryStore())
    const b = senderOf(memoryStore())
    const now = Math.floor(chain.scheduler.now() / 1_000)
    await chain.test.setCode({ address: VALID, bytecode: codeUntil(now + 600) })
    const outcomes = await Promise.all(
      [
        a.send({ to: VALID, data: '0x01', label: 'fill A', gas: 60_000n }),
        b.send({ to: VALID, data: '0x02', label: 'fill B', gas: 60_000n, hedged: true }),
        a.send({ to: VALID, data: '0x03', label: 'fill A2', gas: 60_000n }),
        b.send({ to: VALID, data: '0x04', label: 'fill B2', gas: 60_000n }),
      ].map((p) =>
        p.then(
          (s) => ({ ok: true as const, s }),
          (e: unknown) => ({
            ok: false as const,
            e: e instanceof Error ? `${e.name}: ${e.message.slice(0, 100)}` : String(e),
          }),
        ),
      ),
    )
    await chain.scheduler.advanceBy(150_000)
    const rows: string[] = []
    const nonces = new Set<number>()
    for (const [i, o] of outcomes.entries()) {
      if (!o.ok) {
        rows.push(`${['A', 'B', 'A2', 'B2'][i] ?? ''}: not sent (${o.e})`)
        continue
      }
      const r = await receipt(o.s.hash)
      const tx = await chain.public.getTransaction({ hash: o.s.hash }).catch(() => null)
      if (tx) nonces.add(tx.nonce)
      const waited = await o.s.wait().then(
        (w) => w.status,
        (e: unknown) => (e instanceof Error ? e.name : String(e)),
      )
      rows.push(
        `${['A', 'B', 'A2', 'B2'][i] ?? ''}: nonce ${tx?.nonce ?? '?'} ${r ? r.status : 'never mined'} | its sender says ${waited}`,
      )
    }
    console.log('(2)\n' + rows.join('\n'))
    // Each was sent, each at a number of its own, and a block took each: fill B was not sent before.
    expect(rows.every((row) => row.endsWith('its sender says success'))).toBe(true)
    expect(nonces.size).toBe(4)
  }, 300_000)
})
