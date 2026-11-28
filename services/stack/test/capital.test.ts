import { startVirtualChain, type VirtualChain } from '@desk/localchain'
import { INSTRUMENTS, toUsdDown, USD_JPY } from '@desk/params'
import { memoryLogger } from '@desk/runtime'
import { limitsAbi, reconAbi, TxSender } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { encodeFunctionData, keccak256, toHex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deskStatus, startStack, type DeskClient, type Stack } from '../src/index.ts'
import { Operator } from '../src/operator.ts'
import { NO_LEAST_MARGIN, startWorld, type World } from './world.ts'

/**
 * The capital link: a loss shrinks every budget the same day, without waiting for the
 * statement. The loss here is one the simulator would not make by itself: a provider's
 * account for the desk suddenly shows a debit.
 */
describe('the capital link', () => {
  let chain: VirtualChain
  let stack: Stack
  const log = memoryLogger()
  /** What the extra provider account shows, in JPY x 1e4. */
  let debitPx = 0n

  beforeAll(async () => {
    chain = await startVirtualChain(NO_LEAST_MARGIN)
    stack = await startStack(chain, chain.scheduler, {
      logger: log.logger,
      kernelHedges: (inner) => ({
        ...inner,
        accounts: async () => [...(await inner.accounts()), { cashPx: debitPx, positions: [] }],
      }),
    })
  })

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it('leaves capital alone while nothing is lost', async () => {
    await chain.scheduler.advanceBy(65_000)
    expect(await stack.reader.capital()).toBe(2_000_000_000_000n)
    expect((await stack.reader.terms(3n)).budget).toBe(60_000_000_000n)
  })

  it('does not act on a loss too small to matter', async () => {
    // 30,000 dollars is one and a half percent of capital. The link acts from two percent: a statement
    // brings the figure back up by itself, so a low threshold has nothing to guard against, and five percent
    // would be more than the budget of one side of one symbol.
    debitPx = -30_000n * USD_JPY.seedPx
    await chain.scheduler.advanceBy(65_000)
    expect(await stack.reader.capital()).toBe(2_000_000_000_000n)
  })

  it('lowers capital onchain within half a minute of a real loss, and every budget with it', async () => {
    // 100,000 dollars: five percent of capital.
    debitPx = -100_000n * USD_JPY.seedPx
    await chain.scheduler.advanceBy(35_000)
    const capital = await stack.reader.capital()
    const fx = stack.simulator.market.priceAt(1, chain.scheduler.now())
    const expected = 2_000_000_000_000n - toUsdDown(100_000n * USD_JPY.seedPx, fx)
    // To within what the currency pair has moved in that half minute.
    expect(capital).toBeGreaterThan(expected - 500_000_000n)
    expect(capital).toBeLessThan(expected + 500_000_000n)
    expect((await stack.reader.terms(3n)).budget).toBe((capital * 300n) / 10_000n)
    const lowered = log.lines.filter(
      (line) => line.event === 'capital lowered onchain after a loss',
    )
    expect(lowered).toHaveLength(1)
    expect(lowered[0]?.fields).toMatchObject({ from: 2_000_000_000_000n, to: capital })
  })

  it('is raised by a person, through the timelock, without waiting for a statement', async () => {
    const lowered = await stack.reader.capital()
    const budget = (await stack.reader.terms(3n)).budget
    // The loss is gone. The kernel itself raises nothing: it only tightens.
    debitPx = 0n
    await chain.scheduler.advanceBy(65_000)
    expect(await stack.reader.capital()).toBe(lowered)

    const raising = new Operator(stack).raiseCapital(2_000_000_000_000n)
    // The timelock makes everybody wait: two minutes in this deployment.
    await chain.scheduler.advanceBy(200_000)
    const { scheduled, executed, delaySeconds } = await raising
    expect(scheduled.status).toBe('success')
    expect(executed.status).toBe('success')
    expect(delaySeconds).toBeGreaterThan(0n)
    expect(await stack.reader.capital()).toBe(2_000_000_000_000n)
    expect(lowered).toBeLessThan(2_000_000_000_000n)
    expect((await stack.reader.terms(3n)).budget).toBeGreaterThan(budget)
  })

  it('comes back with the next statement, as far as the vault itself holds desk capital', async () => {
    // A loss again, and the kernel lowers the figure again.
    debitPx = -100_000n * USD_JPY.seedPx
    await chain.scheduler.advanceBy(35_000)
    const lowered = await stack.reader.capital()
    expect(lowered).toBeLessThan(2_000_000_000_000n)
    debitPx = 0n
    await chain.scheduler.advanceBy(65_000)
    expect(await stack.reader.capital()).toBe(lowered)

    // The next day's statement reports the whole capital again. The contract takes that as far as the
    // vault holds desk capital and the timelock's last figure allows: both are 2,000,000 here. Nobody has
    // to raise it by hand after an ordinary dip.
    const dayStart = stack.clock.epochMs + stack.clock.daySeconds * 1_000
    await chain.scheduler.advanceTo(dayStart + 10_000)
    expect(await stack.reader.openThrough()).toBeGreaterThanOrEqual(1n)
    expect(await stack.reader.capital()).toBe(2_000_000_000_000n)
    expect((await stack.reader.terms(3n)).budget).toBe(60_000_000_000n)
  })
})

/**
 * F-34 of the second review, from the reviewer's test of it. A statement is the attestor's word alone, and
 * it lowered the capital behind every budget at once, to any figure; since the budget rule a side that
 * stands over its budget is reduced by the desk. So one key had the honest desk close its clients'
 * positions. A statement now lowers the capital by a step of 5% of the figure it finds, at the most, and the
 * risk kernel reduces nobody for the budget while the capital the chain shows is clearly under its own
 * figure: it tells the operator instead. The risk signer's key alone can still lower the capital to any
 * figure at once, since tightening is that key's, and then too the kernel reduces nobody.
 */
describe('a capital that one key lowered', () => {
  const INDEX = 2
  const PAIR = 1
  const STILL = {
    ...DEFAULT_VOLATILITY,
    fxBps: 0,
    indexBps: 0,
    stockSessionBps: 0,
    stockNightBps: 0,
  }
  let world: World
  let clients: DeskClient[]
  const forBudget = async () => (await world.forced()).filter((one) => one.fee === 0n)
  const indexSizes = async () =>
    Promise.all(clients.map(async (client) => (await client.position(INDEX)).size))

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    clients = []
    for (let index = 0; index < 3; index += 1) {
      clients.push(await world.client(`client ${index + 1}`, 20_000n))
    }
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('finds three clients with ordinary positions, well inside every budget', async () => {
    await world.goTo(world.at(0, 0.1))
    for (const client of clients) {
      const index = await world.during(
        client.order({ symbolId: INDEX, isBuy: true, size: 5n, marginBps: 2_000n }),
        2_500,
      )
      expect(index.status, index.status === 'rejected' ? index.detail : '').toBe('filled')
      const pair = await world.during(
        client.order({ symbolId: PAIR, isBuy: false, size: 20_000n, marginBps: 1_000n }),
        2_500,
      )
      expect(pair.status, pair.status === 'rejected' ? pair.detail : '').toBe('filled')
    }
    const used = await world.stack.reader.budgetUsed(BigInt(INDEX), 'long')
    const { budget } = await world.stack.reader.terms(BigInt(INDEX))
    expect(used).toBeLessThan(budget / 10n)
  })

  it('takes a step of 5% from a statement that names a capital of one dollar, and reduces nobody', async () => {
    const { chain, stack } = world
    const { reader } = stack
    // The day's turn. The holder of the attestor's key posts the statement of day 0 in the first second,
    // before reconciliation has read its books: every line as the chain has it, and a capital of one dollar.
    await world.goTo(world.at(1, 0) - 200)
    const perSymbol = []
    for (let id = 1; id <= INSTRUMENTS.length; id += 1) {
      const net = await reader.clientNetAtEndOf(BigInt(id), 0n)
      const terms = await reader.terms(BigInt(id))
      perSymbol.push({
        symbolId: BigInt(id),
        clientNet: net,
        hedgeNet: net,
        deskInventory: 0n,
        budgetUsedLong: 0n,
        budgetUsedShort: 0n,
        mark: (terms.low + terms.high) / 2n,
        closedLocked: 0,
      })
    }
    const hash = await chain.wallet(chain.operators.attestor).writeContract({
      address: chain.deployment.contracts.recon,
      abi: reconAbi,
      functionName: 'attest',
      args: [0n, 1_000_000n, perSymbol, keccak256(toHex('a statement of the attestor key alone'))],
      account: chain.operators.attestor,
      chain: null,
    })
    await world.during(chain.public.waitForTransactionReceipt({ hash }), 2_000)
    // One step: 5% of 2,000,000.
    expect(await reader.capital()).toBe(1_900_000_000_000n)

    // Five minutes of an honest desk.
    await world.goTo(world.at(1, 0) + 300_000)
    expect(await forBudget(), 'the desk reduced its clients for a capital one key named').toEqual(
      [],
    )
    expect(await indexSizes()).toEqual([5n, 5n, 5n])
  })

  it("reduces nobody while the risk signer's key alone holds the capital at a dollar, and says so", async () => {
    const { chain, stack } = world
    // The kernel is away for a moment, so that the key's own transaction does not meet the kernel's.
    stack.kill('kernel')
    const riskSigner = new TxSender({
      public: chain.public,
      account: chain.operators.riskSigner,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: stack.logger,
    })
    const tightened = await world.during(
      riskSigner.sendAndWait(stack.calls.tightenCapital(1_000_000n)),
      2_500,
    )
    expect(tightened.status).toBe('success')
    expect(await stack.reader.capital()).toBe(1_000_000n)
    await stack.start('kernel')

    // Every side that holds a position now stands over its budget, by its whole use.
    await world.goTo(world.chain.scheduler.now() + 300_000)
    expect(await forBudget(), 'the desk reduced its clients for a capital one key named').toEqual(
      [],
    )
    expect(await indexSizes()).toEqual([5n, 5n, 5n])
    const { alarms } = await deskStatus(stack)
    const said = alarms.find((alarm) =>
      alarm.startsWith('The capital behind the budgets onchain, 1,'),
    )
    expect(said, alarms.join('\n')).toContain(
      'is clearly under the 2,000,000 that the risk kernel stands behind now',
    )
  })
})

/**
 * F-34 of the third pass, from the reviewer's test of it. The kernel took the chain's capital for its own
 * when it was the figure the kernel had last lowered it to itself, and kept that figure for good. After a
 * loss that the kernel answered and the owner made good, the risk signer's key alone named the same
 * figure again: the kernel said nothing and made six reductions for the budget. The chain's figure is now
 * held, every time, against what the kernel stands behind at that moment.
 */
describe('a capital the kernel named once', () => {
  const INDEX = 2
  const PAIR = 1
  const STILL = {
    ...DEFAULT_VOLATILITY,
    fxBps: 0,
    indexBps: 0,
    stockSessionBps: 0,
    stockNightBps: 0,
  }
  let world: World
  let clients: DeskClient[]
  /** What an extra account of the desk at a provider shows, in JPY x 1e4: the loss, while it lasts. */
  let debitPx = 0n
  /** The figure the kernel lowered the capital to. */
  let named = 0n
  const forBudget = async () => (await world.forced()).filter((one) => one.fee === 0n)
  const indexSizes = async () =>
    Promise.all(clients.map(async (client) => (await client.position(INDEX)).size))

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      kernelHedges: (inner) => ({
        ...inner,
        accounts: async () => [...(await inner.accounts()), { cashPx: debitPx, positions: [] }],
      }),
    })
    clients = []
    for (let index = 0; index < 3; index += 1) {
      clients.push(await world.client(`client ${index + 1}`, 20_000n))
    }
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('lowers the capital itself after a loss, while no client holds a position', async () => {
    // A loss of 1,990,000 at a provider. Nobody is in the market, so nobody is reduced for it.
    debitPx = -1_990_000n * USD_JPY.seedPx
    await world.chain.scheduler.advanceBy(35_000)
    named = await world.stack.reader.capital()
    expect(named).toBeLessThan(20_000_000_000n)
    expect(named).toBeGreaterThan(0n)
  })

  it('is made good: the loss is gone and the owner raises the capital through the timelock', async () => {
    debitPx = 0n
    const raising = new Operator(world.stack).raiseCapital(2_000_000_000_000n)
    await world.chain.scheduler.advanceBy(200_000)
    const { executed } = await raising
    expect(executed.status).toBe('success')
    expect(await world.stack.reader.capital()).toBe(2_000_000_000_000n)
  })

  it('finds three clients with ordinary positions, well inside every budget', async () => {
    await world.goTo(world.at(0, 0.25))
    for (const client of clients) {
      const index = await world.during(
        client.order({ symbolId: INDEX, isBuy: true, size: 5n, marginBps: 2_000n }),
        2_500,
      )
      expect(index.status, index.status === 'rejected' ? index.detail : '').toBe('filled')
      const pair = await world.during(
        client.order({ symbolId: PAIR, isBuy: false, size: 20_000n, marginBps: 1_000n }),
        2_500,
      )
      expect(pair.status, pair.status === 'rejected' ? pair.detail : '').toBe('filled')
    }
    const used = await world.stack.reader.budgetUsed(BigInt(INDEX), 'long')
    const { budget } = await world.stack.reader.terms(BigInt(INDEX))
    expect(used).toBeLessThan(budget / 10n)
    expect(await forBudget()).toEqual([])
  })

  it("reduces nobody when the risk signer's key alone names that old figure again, and says so", async () => {
    const { chain, stack } = world
    // The next day, which the kernel has rolled itself: every count is from a close that it named.
    await world.goTo(world.at(1, 0) + 60_000)
    expect(await forBudget()).toEqual([])
    // The kernel is away for a moment, so that the key's own transaction does not meet the kernel's.
    stack.kill('kernel')
    const riskSigner = new TxSender({
      public: chain.public,
      account: chain.operators.riskSigner,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: stack.logger,
    })
    const tightened = await world.during(
      riskSigner.sendAndWait(stack.calls.tightenCapital(named)),
      2_500,
    )
    expect(tightened.status).toBe('success')
    expect(await stack.reader.capital()).toBe(named)
    await stack.start('kernel')

    await world.goTo(world.chain.scheduler.now() + 300_000)
    expect(await forBudget(), 'the desk reduced its clients for a capital one key named').toEqual(
      [],
    )
    expect(await indexSizes()).toEqual([5n, 5n, 5n])
    const { alarms } = await deskStatus(stack)
    const said = alarms.find((alarm) => alarm.startsWith('The capital behind the budgets onchain'))
    expect(said, alarms.join('\n')).toContain(
      'is clearly under the 2,000,000 that the risk kernel stands behind now',
    )
    expect((await stack.kernel.view()).capitalLowered).toEqual({
      onchain: named,
      own: 2_000_000_000_000n,
    })
  })
})

/**
 * The other figure of F-34 and F-53: the risk signer's key alone lowers one symbol's share of the capital.
 * The kernel holds the symbol's sides to the budgets of its own figures, with the share the deployment lists:
 * it reduces nobody for the lower share alone, and after a loss that is real it reduces as far as its own
 * figures ask, though the share onchain stays lower.
 */
describe("a symbol's share that one key lowered", () => {
  const INDEX = 2
  const PAIR = 1
  const STILL = {
    ...DEFAULT_VOLATILITY,
    fxBps: 0,
    indexBps: 0,
    stockSessionBps: 0,
    stockNightBps: 0,
  }
  /** The limits contract's `Limit.SymbolBudget`. */
  const SYMBOL_BUDGET = 5
  let world: World
  let clients: DeskClient[]
  /** What an extra account of the desk at a provider shows, in JPY x 1e4: the loss, while it lasts. */
  let debitPx = 0n
  const forBudget = async () => (await world.forced()).filter((one) => one.fee === 0n)
  const indexSizes = async () =>
    Promise.all(clients.map(async (client) => (await client.position(INDEX)).size))

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      kernelHedges: (inner) => ({
        ...inner,
        accounts: async () => [...(await inner.accounts()), { cashPx: debitPx, positions: [] }],
      }),
    })
    clients = []
    for (let index = 0; index < 3; index += 1) {
      clients.push(await world.client(`client ${index + 1}`, 20_000n))
    }
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it("reduces nobody while the key alone holds the index's share at a basis point, and says so", async () => {
    const { chain, stack } = world
    await world.goTo(world.at(0, 0.25))
    for (const client of clients) {
      const index = await world.during(
        client.order({ symbolId: INDEX, isBuy: true, size: 5n, marginBps: 2_000n }),
        2_500,
      )
      expect(index.status, index.status === 'rejected' ? index.detail : '').toBe('filled')
      const pair = await world.during(
        client.order({ symbolId: PAIR, isBuy: false, size: 20_000n, marginBps: 1_000n }),
        2_500,
      )
      expect(pair.status, pair.status === 'rejected' ? pair.detail : '').toBe('filled')
    }
    // The next day, which the kernel has rolled itself: every count is from a close that it named.
    await world.goTo(world.at(1, 0) + 60_000)
    // The kernel is away for a moment, so that the key's own transaction does not meet the kernel's.
    stack.kill('kernel')
    const riskSigner = new TxSender({
      public: chain.public,
      account: chain.operators.riskSigner,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: stack.logger,
    })
    const tightened = await world.during(
      riskSigner.sendAndWait({
        to: chain.deployment.contracts.limits,
        label: "tightenLimit(the index's share)",
        data: encodeFunctionData({
          abi: limitsAbi,
          functionName: 'tightenLimit',
          args: [SYMBOL_BUDGET, BigInt(INDEX), 1n],
        }),
      }),
      2_500,
    )
    expect(tightened.status).toBe('success')
    const capital = await stack.reader.capital()
    expect((await stack.reader.terms(BigInt(INDEX))).budget).toBe(capital / 10_000n)
    await stack.start('kernel')

    // The index's long side stands over that budget by nearly its whole use.
    await world.goTo(world.chain.scheduler.now() + 300_000)
    expect(await forBudget(), 'the desk reduced its clients for a share one key named').toEqual([])
    expect(await indexSizes()).toEqual([5n, 5n, 5n])
    const { alarms } = await deskStatus(stack)
    expect(alarms).toContain(
      "A side of Japan 225 stands over a budget that the chain holds lower than the risk kernel's own figures give: one key lowered the capital or the symbol's share of it. Until the two agree again the kernel reduces its positions only as far as its own figures ask.",
    )
  })

  it('reduces the index as far as its own figures ask after a loss that is real, the share onchain still lower', async () => {
    const { stack } = world
    // A loss of 1,990,000 at a provider, which the kernel answers by lowering the capital itself.
    debitPx = -1_990_000n * USD_JPY.seedPx
    await world.goTo(world.chain.scheduler.now() + 300_000)
    expect(await stack.reader.capital()).toBeLessThan(20_000_000_000n)
    expect((await stack.reader.symbol(BigInt(INDEX))).config.budgetBps).toBe(1)
    const reductions = (await forBudget()).filter((one) => one.symbolId === INDEX)
    expect(
      reductions.length,
      "the desk reduced nobody in the index, though by the kernel's own figures its side stood over its budget",
    ).toBeGreaterThan(0)
    for (const size of await indexSizes()) expect(size).toBeLessThan(5n)
  })
})

/** What the desk did in the five minutes after a statement of the attestor's key that followed a loss. */
interface AfterTheStatement {
  readonly reductions: number
  readonly indexSizes: readonly bigint[]
  /** The figure the kernel lowered the capital to, and the chain's after the statement. */
  readonly lowered: bigint
  readonly onchain: bigint
}

/**
 * F-53 of the fourth pass, the attestor's way. The kernel reduces nobody beyond what its own figure asks
 * while the chain's capital is clearly under it, whoever lowered it (F-34). After a loss that is real and
 * that the kernel answered by lowering the capital itself, a statement of the attestor's key alone that
 * reports less takes the chain's figure a step of 5% further down, and it kept the desk from reducing at
 * all, though by the kernel's own figure every side stood over its budget. The kernel now reduces as far
 * as its own figure asks: as much as after a statement that reports the capital as it stands.
 *
 * The loss comes a minute before the day's turn, and the kernel is away from its own lowering until the
 * statement is in, so that nothing is reduced before it: the key posts the statement of the day that is
 * over before reconciliation does.
 */
function aStatementAfterALoss(
  named: string,
  reported: (onchain: bigint) => bigint,
  outcome: (after: AfterTheStatement) => void,
): void {
  describe(named, () => {
    const INDEX = 2
    const PAIR = 1
    const STILL = {
      ...DEFAULT_VOLATILITY,
      fxBps: 0,
      indexBps: 0,
      stockSessionBps: 0,
      stockNightBps: 0,
    }
    let world: World
    let clients: DeskClient[]
    /** What an extra account of the desk at a provider shows, in JPY x 1e4: the loss, while it lasts. */
    let debitPx = 0n

    beforeAll(async () => {
      world = await startWorld({
        volatility: STILL,
        kernelHedges: (inner) => ({
          ...inner,
          accounts: async () => [...(await inner.accounts()), { cashPx: debitPx, positions: [] }],
        }),
      })
      clients = []
      for (let index = 0; index < 3; index += 1) {
        clients.push(await world.client(`client ${index + 1}`, 20_000n))
      }
    }, 240_000)

    afterAll(async () => {
      await world.stop()
    })

    it('reduces its clients as far as its own figure asks', async () => {
      const { chain, stack } = world
      const { reader } = stack
      await world.goTo(world.at(0, 0.25))
      for (const client of clients) {
        const index = await world.during(
          client.order({ symbolId: INDEX, isBuy: true, size: 5n, marginBps: 2_000n }),
          2_500,
        )
        expect(index.status, index.status === 'rejected' ? index.detail : '').toBe('filled')
        const pair = await world.during(
          client.order({ symbolId: PAIR, isBuy: false, size: 20_000n, marginBps: 1_000n }),
          2_500,
        )
        expect(pair.status, pair.status === 'rejected' ? pair.detail : '').toBe('filled')
      }

      // The loss, a minute before the turn, and the kernel's own answer to it: it lowers the capital onchain.
      await world.goTo(world.at(1, 0) - 60_000)
      debitPx = -1_990_000n * USD_JPY.seedPx
      let own = await reader.capital()
      for (let waited = 0; own >= 20_000_000_000n && waited < 30; waited += 1) {
        await chain.scheduler.advanceBy(1_000)
        own = await reader.capital()
      }
      expect(own).toBeLessThan(20_000_000_000n)
      expect(own).toBeGreaterThan(0n)
      stack.kill('kernel')
      expect((await world.forced()).filter((one) => one.fee === 0n)).toEqual([])

      // The holder of the attestor's key posts the statement of day 0 before reconciliation does: every line
      // as the chain has it, and the capital it chooses. It is sent a moment before the turn, so that the
      // first block of the new day takes it.
      await world.goTo(world.at(1, 0) - 200)
      const perSymbol = []
      for (let id = 1; id <= INSTRUMENTS.length; id += 1) {
        const net = await reader.clientNetAtEndOf(BigInt(id), 0n)
        const terms = await reader.terms(BigInt(id))
        perSymbol.push({
          symbolId: BigInt(id),
          clientNet: net,
          hedgeNet: net,
          deskInventory: 0n,
          budgetUsedLong: 0n,
          budgetUsedShort: 0n,
          mark: (terms.low + terms.high) / 2n,
          closedLocked: 0,
        })
      }
      const hash = await chain.wallet(chain.operators.attestor).writeContract({
        address: chain.deployment.contracts.recon,
        abi: reconAbi,
        functionName: 'attest',
        args: [0n, reported(own), perSymbol, keccak256(toHex('a statement of the attestor key'))],
        account: chain.operators.attestor,
        chain: null,
      })
      const receipt = await world.during(chain.public.waitForTransactionReceipt({ hash }), 2_000)
      expect(receipt.status).toBe('success')
      const onchain = await reader.capital()
      await stack.start('kernel')

      await world.goTo(world.at(1, 0) + 300_000)
      outcome({
        reductions: (await world.forced()).filter((one) => one.fee === 0n).length,
        indexSizes: await Promise.all(
          clients.map(async (client) => (await client.position(INDEX)).size),
        ),
        lowered: own,
        onchain,
      })
    })
  })
}

let control: AfterTheStatement | undefined
aStatementAfterALoss(
  'a loss that the kernel answered, and a statement of the capital as it stands (the control)',
  (onchain) => onchain,
  (after) => {
    control = after
    expect(after.onchain).toBe(after.lowered)
    expect(after.reductions).toBeGreaterThan(0)
    for (const size of after.indexSizes) expect(size).toBeLessThan(5n)
  },
)
aStatementAfterALoss(
  "the same loss, and a statement of the attestor's key alone that reports a capital of one dollar",
  () => 1_000_000n,
  (after) => {
    // One step of 5% under the figure the kernel lowered the capital to: clearly under its own.
    expect(after.onchain).toBe(after.lowered - (after.lowered * 500n) / 10_000n)
    expect(
      after.reductions,
      'the desk reduced nobody, though by its own figure every side stood over its budget',
    ).toBe(control?.reductions)
    expect(after.indexSizes).toEqual(control?.indexSizes)
  },
)
