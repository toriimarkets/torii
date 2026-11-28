import { startVirtualChain, type VirtualChain } from '@desk/localchain'
import { DEFAULT_VIEW, MarketView, type MarketFeed } from '@desk/marketdata'
import { deploymentParams, INSTRUMENTS, type ClockConfig } from '@desk/params'
import { memoryLogger, memoryStore, VirtualScheduler, type Store } from '@desk/runtime'
import {
  chainAccess,
  deskCalls,
  LOCK,
  NoLongerKeptError,
  reconAbi,
  TxSender,
  type ChainAccess,
  type DeskReader,
  type SendRequest,
} from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  Recon,
  type DailyReport,
  type DeskRecords,
  type ProviderBooks,
  type ProviderStatement,
} from '../src/index.ts'

/** No provider holds anything for the desk, and none has a statement to show. */
const noProviders: ProviderBooks = {
  ids: [],
  accounts: () => Promise.resolve([]),
  statement: () => Promise.reject(new Error('there is no provider to ask')),
  terms: () => ({ benchmarkBps: 0n, markupBps: 0n, borrowBps: 0n }),
}

/** Closes at a limit that a test has the market say of a symbol and a day. */
const lockedCloses = new Map<string, 'up' | 'down'>()

/** A market that stands still at the seed prices, shown by three sources of two kinds. */
const stillFeed: MarketFeed = {
  officialClose: () => null,
  closedLocked: (symbolId, day) => lockedCloses.get(`${symbolId}:${day}`) ?? null,
  exDividend: () => 0n,
  sourcesFor: () =>
    ['A', 'B', 'C'].map((id, index) => ({
      id,
      sourceClass: index === 0 ? 'bank' : 'nonbank',
      tradable: true,
      commissionBps: 0n,
      lotSize: 1n,
      firm: false,
      latencyMs: 10,
    })),
  bookOf: (sourceId, symbolId) => {
    const seed = INSTRUMENTS.find((instrument) => instrument.id === symbolId)?.seedPx ?? 0n
    return {
      sourceId,
      symbolId,
      timeMs: 0,
      bids: [{ px: seed, size: 100n }],
      asks: [{ px: seed, size: 100n }],
    }
  },
}

describe('the daily statement', () => {
  let chain: VirtualChain
  let recon: Recon
  let reader: DeskReader
  let clock: ClockConfig
  let access: ChainAccess
  const log = memoryLogger()
  const store = memoryStore()
  const dayStart = (day: number): number => clock.epochMs + day * clock.daySeconds * 1_000
  /** A reconciliation on a store, with the same key and the same chain as the first. */
  const another = (kept: Store): Recon =>
    new Recon({
      reader,
      calls: deskCalls(chain.deployment),
      sender: new TxSender({
        public: chain.public,
        account: chain.operators.attestor,
        chain: chain.chain,
        scheduler: chain.scheduler,
        logger: log.logger,
      }),
      positions: access.positions,
      providers: noProviders,
      view: new MarketView(stillFeed, chain.scheduler, () => DEFAULT_VIEW.fx),
      clock,
      scheduler: chain.scheduler,
      logger: log.logger,
      store: kept,
    })

  beforeAll(async () => {
    chain = await startVirtualChain()
    const { scheduler, deployment } = chain
    clock = { epochMs: deployment.epoch * 1_000, daySeconds: deployment.daySeconds }
    access = chainAccess({
      client: chain.public,
      deployment,
      clock,
      scheduler,
      logger: log.logger,
      maxRangeBlocks: 1_000_000n,
    })
    reader = access.reader
    const account = chain.operators.attestor
    recon = new Recon({
      reader,
      calls: deskCalls(deployment),
      sender: new TxSender({
        public: chain.public,
        account,
        chain: chain.chain,
        scheduler,
        logger: log.logger,
      }),
      positions: access.positions,
      providers: noProviders,
      view: new MarketView(stillFeed, scheduler, () => DEFAULT_VIEW.fx),
      clock,
      scheduler,
      logger: log.logger,
      store,
    })
  })

  afterAll(async () => {
    recon.stop()
    await chain.stop()
  })

  /** Lets virtual time pass while something waits for a block. */
  async function during<T>(work: Promise<T>): Promise<T> {
    await chain.scheduler.advanceBy(1_500)
    return work
  }

  it('is not posted for a day that is still running', async () => {
    expect(await recon.attestIfDue()).toBeNull()
    expect(await reader.lastAttestedDay()).toBeNull()
    // The day of deployment is open for new positions without it.
    expect(await reader.upToDate()).toBe(true)
  })

  it('is what lets positions be opened the next day', async () => {
    await chain.scheduler.advanceTo(dayStart(1) + 1_000)
    expect(await reader.upToDate()).toBe(false)
    const report = await during(recon.attestIfDue())
    expect(report?.day).toBe(0)
    expect(await reader.lastAttestedDay()).toBe(0n)
    expect(await reader.upToDate()).toBe(true)
    expect(recon.reportOf(0)).toBe(report)
    expect(await recon.attestIfDue()).toBeNull()
  })

  it('carries the capital by the one identity, a line for each symbol, and a hash of the whole', async () => {
    const report = recon.reportOf(0)
    if (!report) throw new Error('no report')
    // Nothing is open and no provider holds anything: capital is what the vault holds.
    expect(report.capital).toEqual({
      total: deploymentParams().capital,
      inVault: deploymentParams().capital,
      atProviders: 0n,
      owedToClients: 0n,
    })
    expect(await recon.capital()).toEqual(report.capital)
    expect(report.symbols).toHaveLength(12)
    expect(report.symbols[2]).toEqual({
      symbolId: 3n,
      clientNet: 0n,
      hedgeNet: 0n,
      deskInventory: 0n,
      budgetUsedLong: 0n,
      budgetUsedShort: 0n,
      mark: INSTRUMENTS[2]?.seedPx,
      closedLocked: 0,
    })
    const [reportHash, , capital] = await chain.public.readContract({
      address: chain.deployment.contracts.recon,
      abi: reconAbi,
      functionName: 'records',
      args: [0n],
    })
    expect(reportHash).toBe(report.reportHash)
    expect(capital).toBe(report.capital.total)
  })

  it('catches up one day at a time after a silence, oldest day first', async () => {
    await chain.scheduler.advanceTo(dayStart(4) + 1_000)
    expect(await reader.upToDate()).toBe(false)
    for (const day of [1, 2, 3]) {
      expect((await during(recon.attestIfDue()))?.day).toBe(day)
      // Positions open again only once the statement of the day before today is in.
      expect(await reader.upToDate()).toBe(day === 3)
    }
    expect(await recon.attestIfDue()).toBeNull()
  })

  it('started again, it has every statement the one before it posted', () => {
    const second = another(store)
    for (const day of [0, 1, 2, 3]) {
      expect(second.reportOf(day)).toEqual(recon.reportOf(day))
      expect(second.reportOf(day)?.day).toBe(day)
    }
    expect(second.reportOf(4)).toBeUndefined()
  })

  it('stopped between sending a statement and hearing of its block, it asks the chain whether it has it', async () => {
    const sent = recon.reportOf(3)
    if (!sent) throw new Error('no report')
    // Written down as built, and never marked as posted: the chain has this one.
    const kept = memoryStore()
    kept.journal('statements').append({ t: 'built', report: sent })
    const second = another(kept)
    expect(second.reportOf(3)).toBeUndefined()
    await second.attestIfDue()
    expect(second.reportOf(3)).toEqual(sent)
    // A third one reads the mark and asks nobody.
    expect(another(kept).reportOf(3)).toEqual(sent)

    // And this one was written down and never reached the chain: it is not a statement of that day.
    const never = memoryStore()
    const other: DailyReport = { ...sent, reportHash: `0x${'11'.repeat(32)}` }
    never.journal('statements').append({ t: 'built', report: other })
    const third = another(never)
    await third.attestIfDue()
    expect(third.reportOf(3)).toBeUndefined()
  })

  it("says of a statement that nothing was held against the desk's records, when it was given none", () => {
    expect(recon.reportOf(0)).toMatchObject({ checked: false, statementLines: 0, breaks: [] })
  })

  it('posts by itself once it is started', async () => {
    recon.start()
    await chain.scheduler.advanceTo(dayStart(5) + 4_000)
    expect(await reader.lastAttestedDay()).toBe(4n)
    expect(
      log.lines.filter((line) => line.event === 'day attested').map((line) => line.fields.day),
    ).toEqual([0, 1, 2, 3, 4])
  })

  it('leaves a day without a statement when the providers no longer keep theirs of it, and posts the next', async () => {
    // A provider keeps its statements for some days. This reconciliation was away for longer: days 5 and 6
    // are over and have no statement, and the provider keeps its statements from day 6 on.
    recon.stop()
    await chain.scheduler.advanceTo(dayStart(7) + 1_000)
    const asked: number[] = []
    const forgetful: ProviderBooks = {
      ids: ['LP-S1'],
      accounts: () => Promise.resolve([{ lpId: 'LP-S1', cashPx: 0n, positions: [] }]),
      statement: (lpId, day) => {
        asked.push(day)
        if (day < 6) {
          const gone = new Error(`${lpId} no longer keeps its statement for day ${day}`)
          gone.name = 'NoLongerKeptError'
          return Promise.reject(gone)
        }
        const statement: ProviderStatement = {
          lpId,
          day,
          trades: [],
          positions: [],
          commissionPx: 0n,
          financingPx: 0n,
          balancePx: 0n,
        }
        return Promise.resolve(statement)
      },
      terms: () => ({ benchmarkBps: 0n, markupBps: 0n, borrowBps: 0n }),
    }
    const store = memoryStore()
    const reconOn = (on: typeof store): Recon =>
      new Recon({
        reader,
        calls: deskCalls(chain.deployment),
        sender: new TxSender({
          public: chain.public,
          account: chain.operators.attestor,
          chain: chain.chain,
          scheduler: chain.scheduler,
          logger: log.logger,
        }),
        positions: access.positions,
        providers: forgetful,
        view: new MarketView(stillFeed, chain.scheduler, () => DEFAULT_VIEW.fx),
        clock,
        scheduler: chain.scheduler,
        logger: log.logger,
        store: on,
      })
    const second = reconOn(store)
    // Day 5 cannot be said any more. Nothing is posted for it, and the operator is told.
    const leftAtMs = chain.scheduler.now()
    expect(await during(second.attestIfDue())).toBeNull()
    expect(second.latest().leftOut).toEqual([{ day: 5, atMs: leftAtMs }])
    expect(asked).toEqual([5])
    expect(
      log.lines
        .filter(
          (line) =>
            line.event ===
            'the providers no longer keep their statements of a day that has no statement onchain: the day stays without one',
        )
        .map((line) => line.fields.day),
    ).toEqual([5])
    expect(await reader.lastAttestedDay()).toBe(4n)
    expect(await reader.upToDate()).toBe(false)
    // The next look posts day 6, which the contract takes, and positions can be opened again.
    expect((await during(second.attestIfDue()))?.day).toBe(6)
    expect(await reader.lastAttestedDay()).toBe(6n)
    expect(await reader.upToDate()).toBe(true)
    expect(await second.attestIfDue()).toBeNull()
    // A reconciliation that starts again on the same store still shows the day left out, for the hour, and does
    // not try it again.
    const third = reconOn(store)
    expect(third.latest().leftOut).toEqual([{ day: 5, atMs: leftAtMs }])
    expect(await third.attestIfDue()).toBeNull()
    expect(asked.filter((day) => day === 5)).toHaveLength(1)
    // An hour later it shows it no more: a reconciliation whose clock is an hour on, on the same store.
    const later = new Recon({
      reader,
      calls: deskCalls(chain.deployment),
      sender: new TxSender({
        public: chain.public,
        account: chain.operators.attestor,
        chain: chain.chain,
        scheduler: chain.scheduler,
        logger: log.logger,
      }),
      positions: access.positions,
      providers: forgetful,
      view: new MarketView(stillFeed, chain.scheduler, () => DEFAULT_VIEW.fx),
      clock,
      scheduler: new VirtualScheduler(leftAtMs + 3_600_000),
      logger: log.logger,
      store,
    })
    expect(later.latest().leftOut).toEqual([])
  })

  it('says of a stock that closed locked at a limit that it did, and the attestor contract keeps it', async () => {
    const stock = INSTRUMENTS.find((instrument) => instrument.kind === 'stock')
    const pair = INSTRUMENTS.find((instrument) => instrument.kind === 'fx')
    if (!stock || !pair) throw new Error('no stock or no currency pair')
    const kept = (): Promise<readonly [number, bigint]> =>
      chain.public.readContract({
        address: chain.deployment.contracts.recon,
        abi: reconAbi,
        functionName: 'closedLockedOf',
        args: [BigInt(stock.id)],
      })
    // The stock closed locked at its lower limit on days 7 and 8. The market says the same of the pair, which
    // has no such line: the contract refuses one for anything but a stock.
    lockedCloses.set(`${stock.id}:7`, 'down')
    lockedCloses.set(`${stock.id}:8`, 'down')
    lockedCloses.set(`${pair.id}:7`, 'down')
    const third = another(memoryStore())
    await chain.scheduler.advanceTo(dayStart(8) + 1_000)
    const seven = await during(third.attestIfDue())
    expect(seven?.day).toBe(7)
    const lineOf = (report: DailyReport | null, symbolId: number) =>
      report?.symbols.find((line) => line.symbolId === BigInt(symbolId))?.closedLocked
    expect(lineOf(seven, stock.id)).toBe(LOCK.down)
    expect(lineOf(seven, pair.id)).toBe(LOCK.none)
    expect(await kept()).toEqual([LOCK.down, 1n])
    // The statement of the next day says it again: two days in a row.
    await chain.scheduler.advanceTo(dayStart(9) + 1_000)
    expect((await during(third.attestIfDue()))?.day).toBe(8)
    expect(await kept()).toEqual([LOCK.down, 2n])
    // Every statement writes the line anew: one without it leaves none.
    await chain.scheduler.advanceTo(dayStart(10) + 1_000)
    expect((await during(third.attestIfDue()))?.day).toBe(9)
    expect(await kept()).toEqual([LOCK.none, 0n])
  })
})

/**
 * What reconciliation finds must stand until the records agree, whatever happens to it meanwhile.
 *
 * From a finding of the independent review, in four parts. A reconciliation that stopped between
 * sending a statement and hearing of its block marked the statement posted at its next start and
 * never stood its differences. A statement that went out while the engine could not be read was
 * never held again, and nothing said so. A statement stood only its own differences, so an
 * earlier day's was cleared in the kernel with every statement. And a first statement that
 * landed after a second had been built left a hash onchain of which reconciliation showed
 * nothing.
 */
describe('what reconciliation found, and what it could not look at', () => {
  const TOYOTA = 3
  const SONY = 4
  let chain: VirtualChain
  let reader: DeskReader
  let clock: ClockConfig
  let access: ChainAccess
  const log = memoryLogger()
  const dayStart = (day: number): number => clock.epochMs + day * clock.daySeconds * 1_000
  /** What a test decides of the world around reconciliation. */
  const world = {
    /** Whether the engine can be read. */
    deskThere: true,
    /** The days whose executions the engine no longer keeps. */
    forgotten: new Set<number>(),
    /** A trade that the provider's statement of a day holds and the desk's records do not: day by symbol. */
    providerOnly: new Map<number, number>(),
    /** What the desk's books say the clients hold, where it is not what the chain says. */
    bookClient: new Map<number, bigint>(),
    /** The symbols the kernel was last told have a difference. */
    told: [] as number[],
  }
  const desk: DeskRecords = {
    executions: (fromMs) => {
      if (!world.deskThere) return Promise.reject(new Error('the engine cannot be reached'))
      const day = Math.round((fromMs - clock.epochMs) / (clock.daySeconds * 1_000))
      return world.forgotten.has(day)
        ? Promise.reject(new NoLongerKeptError('the engine no longer keeps that day'))
        : Promise.resolve([])
    },
    books: () =>
      world.deskThere
        ? Promise.resolve(
            INSTRUMENTS.map((instrument) => ({
              symbolId: instrument.id,
              client: world.bookClient.get(instrument.id) ?? 0n,
              hedge: new Map<string, bigint>(),
            })),
          )
        : Promise.reject(new Error('the engine cannot be reached')),
  }
  const statementOf = (day: number): ProviderStatement => {
    const symbolId = world.providerOnly.get(day)
    return {
      lpId: 'LP-S1',
      day,
      trades:
        symbolId === undefined
          ? []
          : [
              {
                tradeId: `t-${day}`,
                reportId: `r-${day}`,
                timeMs: dayStart(day) + 1_000,
                symbolId,
                isBuy: true,
                size: 100n,
                px: 30_000_000n,
                commissionPx: 0n,
              },
            ],
      positions: [],
      commissionPx: 0n,
      financingPx: 0n,
      balancePx: 0n,
    }
  }
  const providers: ProviderBooks = {
    ids: ['LP-S1'],
    accounts: () => Promise.resolve([{ lpId: 'LP-S1', cashPx: 0n, positions: [] }]),
    statement: (_lpId, day) => Promise.resolve(statementOf(day)),
    terms: () => ({ benchmarkBps: 0n, markupBps: 0n, borrowBps: 0n }),
  }
  const attestor = (): TxSender =>
    new TxSender({
      public: chain.public,
      account: chain.operators.attestor,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: log.logger,
    })
  /** A reconciliation on a store. `sender` stands in for the attestor's key where a test decides what becomes of a statement. */
  const make = (store: Store, sender: Pick<TxSender, 'sendAndWait'> = attestor()): Recon =>
    new Recon({
      reader,
      calls: deskCalls(chain.deployment),
      sender: sender as TxSender,
      positions: access.positions,
      providers,
      desk,
      risk: {
        breaks: (symbolIds) => {
          world.told = [...symbolIds]
          return Promise.resolve()
        },
      },
      view: new MarketView(stillFeed, chain.scheduler, () => DEFAULT_VIEW.fx),
      clock,
      scheduler: chain.scheduler,
      logger: log.logger,
      store,
      settleMs: 100,
    })
  /** Lets virtual time pass while something waits for a block or for its second look. */
  async function during<T>(work: Promise<T>): Promise<T> {
    await chain.scheduler.advanceBy(2_500)
    return work
  }
  /** The same, for work that is to fail: what it failed with. It is listened to before time moves. */
  async function failureOf(work: Promise<unknown>): Promise<string> {
    const outcome = work.then(
      () => 'nothing',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    await chain.scheduler.advanceBy(2_500)
    return outcome
  }
  const store = memoryStore()

  beforeAll(async () => {
    chain = await startVirtualChain()
    const { scheduler, deployment } = chain
    clock = { epochMs: deployment.epoch * 1_000, daySeconds: deployment.daySeconds }
    access = chainAccess({
      client: chain.public,
      deployment,
      clock,
      scheduler,
      logger: log.logger,
      maxRangeBlocks: 1_000_000n,
    })
    reader = access.reader
  })

  afterAll(async () => {
    await chain.stop()
  })

  it('stands the differences of a statement whose block it never heard of, when it starts again', async () => {
    await chain.scheduler.advanceTo(dayStart(1) + 1_000)
    // The provider's statement of day 0 holds a trade in Toyota that the desk's records do not.
    world.providerOnly.set(0, TOYOTA)
    // The process ends after the statement has left it: the chain takes it, and nothing is marked or stood.
    const real = attestor()
    const dying = make(store, {
      sendAndWait: async (request: SendRequest) => {
        await real.sendAndWait(request)
        throw new Error('the process ended here')
      },
    })
    expect(await failureOf(dying.attestIfDue())).toBe('the process ended here')
    expect(await reader.lastAttestedDay()).toBe(0n)
    expect(dying.breaks).toEqual([])
    expect(world.told).toEqual([])

    const again = make(store)
    await during(again.attestIfDue())
    expect(again.reportOf(0)?.breaks).toMatchObject([
      { kind: 'provider only', symbolId: TOYOTA, reportId: 'r-0', day: 0 },
    ])
    expect(again.breaks).toMatchObject([{ kind: 'provider only', symbolId: TOYOTA, day: 0 }])
    expect(world.told).toEqual([TOYOTA])
  })

  it('keeps an earlier day’s difference standing when a later statement has none of its own', async () => {
    await chain.scheduler.advanceTo(dayStart(2) + 1_000)
    const recon = make(store)
    const report = await during(recon.attestIfDue())
    expect(report).toMatchObject({ day: 1, checked: true, breaks: [] })
    // Day 1 said nothing of day 0's line. Nothing opens in Toyota still.
    expect(recon.breaks).toMatchObject([{ symbolId: TOYOTA, day: 0 }])
    expect(world.told).toEqual([TOYOTA])
    // It is cleared by a look that finds the records of that day in agreement, and by nothing else.
    world.providerOnly.delete(0)
    expect(await during(recon.recheck())).toEqual([])
    expect(world.told).toEqual([])
  })

  it('holds a day again whose statement went out while the engine could not be read, and says so until then', async () => {
    await chain.scheduler.advanceTo(dayStart(3) + 1_000)
    world.deskThere = false
    world.providerOnly.set(2, SONY)
    const recon = make(store)
    const report = await during(recon.attestIfDue())
    expect(report).toMatchObject({ day: 2, checked: false, breaks: [] })
    // The statement is onchain, and nothing was held: the day is named as one still to be held.
    expect(await reader.lastAttestedDay()).toBe(2n)
    expect(recon.latest().unchecked).toEqual([2])
    expect(world.told).toEqual([])
    // A look while the engine is still away changes nothing.
    await during(recon.recheck())
    expect(recon.latest().unchecked).toEqual([2])

    // A reconciliation that starts again still knows of the day. The engine is back.
    const again = make(store)
    expect(again.latest().unchecked).toEqual([2])
    world.deskThere = true
    await during(again.recheck())
    expect(again.latest().unchecked).toEqual([])
    expect(again.breaks).toMatchObject([{ kind: 'provider only', symbolId: SONY, day: 2 }])
    expect(world.told).toEqual([SONY])
    world.providerOnly.delete(2)
    expect(await during(again.recheck())).toEqual([])
  })

  it('lets go of an unchecked day once the engine no longer keeps it, and leaves a standing difference as it was found', async () => {
    await chain.scheduler.advanceTo(dayStart(5) + 1_000)
    const recon = make(store)
    // Day 3 goes out unchecked. Day 4 has a difference.
    world.deskThere = false
    expect(await during(recon.attestIfDue())).toMatchObject({ day: 3, checked: false })
    world.deskThere = true
    world.providerOnly.set(4, TOYOTA)
    expect(await during(recon.attestIfDue())).toMatchObject({ day: 4, checked: true })
    expect(recon.latest().unchecked).toEqual([3])
    expect(recon.breaks).toMatchObject([{ symbolId: TOYOTA, day: 4 }])

    // Days later the engine keeps neither day's executions any more.
    world.forgotten.add(3).add(4)
    await during(recon.recheck())
    // The day that was never held can never be: it is named no more. Its statement says "not checked" for good.
    expect(recon.latest().unchecked).toEqual([])
    expect(recon.reportOf(3)?.checked).toBe(false)
    // The difference of day 4 stands as it was found, and the look goes on with everything else.
    expect(recon.breaks).toMatchObject([{ symbolId: TOYOTA, day: 4 }])
    expect(world.told).toEqual([TOYOTA])
    world.bookClient.set(SONY, 100n)
    await during(recon.recheck())
    expect(world.told).toEqual([TOYOTA, SONY])
    world.bookClient.clear()
  })

  it('shows the statement the chain holds, when a first one landed after a second had been built', async () => {
    await chain.scheduler.advanceTo(dayStart(6) + 1_000)
    world.providerOnly.clear()
    world.forgotten.clear()
    const kept = memoryStore()
    // The first statement of day 5 is sent, and the process ends before the node answers.
    const held: SendRequest[] = []
    const first = make(kept, {
      sendAndWait: (request: SendRequest) => {
        held.push(request)
        return Promise.reject(new Error('no answer'))
      },
    })
    expect(await failureOf(first.attestIfDue())).toBe('no answer')
    // The records move: the next reconciliation builds another statement of the same day. That one is
    // sent and not heard of either. Then the first one lands.
    world.providerOnly.set(5, SONY)
    const second = make(kept, {
      sendAndWait: () => Promise.reject(new Error('no answer')),
    })
    expect(await failureOf(second.attestIfDue())).toBe('no answer')
    const [firstSent] = held
    if (!firstSent) throw new Error('the first statement was never handed over')
    expect((await during(attestor().sendAndWait(firstSent))).status).toBe('success')
    expect(await reader.lastAttestedDay()).toBe(5n)

    const third = make(kept)
    await during(third.attestIfDue())
    const { reportHash } = await reader.attestationOf(5n)
    // The chain holds the first statement, which had no difference. That is the one shown.
    expect(third.reportOf(5)?.reportHash).toBe(reportHash)
    expect(third.reportOf(5)?.breaks).toEqual([])
    expect(third.latest().recent[0]).toMatchObject({ day: 5, reportHash })
  })
})

describe('work of reconciliation that fails', () => {
  it('ends nothing: the statement is tried again a minute later, and reconciliation says meanwhile that it fails', async () => {
    const chain = await startVirtualChain()
    const { scheduler, deployment } = chain
    const clock = { epochMs: deployment.epoch * 1_000, daySeconds: deployment.daySeconds }
    const log = memoryLogger()
    const access = chainAccess({
      client: chain.public,
      deployment,
      clock,
      scheduler,
      logger: log.logger,
      maxRangeBlocks: 1_000_000n,
    })
    // The providers do not answer, and then they do.
    let away = true
    const providers: ProviderBooks = {
      ...noProviders,
      accounts: () =>
        away ? Promise.reject(new Error('the providers do not answer')) : Promise.resolve([]),
    }
    const recon = new Recon({
      reader: access.reader,
      calls: deskCalls(deployment),
      sender: new TxSender({
        public: chain.public,
        account: chain.operators.attestor,
        chain: chain.chain,
        scheduler,
        logger: log.logger,
      }),
      positions: access.positions,
      providers,
      view: new MarketView(stillFeed, scheduler, () => DEFAULT_VIEW.fx),
      clock,
      scheduler,
      logger: log.logger,
      store: memoryStore(),
    })
    try {
      recon.start()
      const dayOne = clock.epochMs + clock.daySeconds * 1_000
      // The statement of day 0 is due once day 1 has begun. It fails, and nothing is thrown: the virtual clock would
      // throw here what failed uncaught, as a host would end the process.
      await scheduler.advanceTo(dayOne + 5_000)
      expect(recon.latest().failing).toMatchObject({
        what: 'statement',
        error: 'the providers do not answer',
      })
      expect(await access.reader.lastAttestedDay()).toBeNull()
      expect(
        log.lines.some((line) =>
          line.event.startsWith('the statement could not be built or posted'),
        ),
      ).toBe(true)

      // A minute later it is tried again, and goes through.
      away = false
      await scheduler.advanceTo(dayOne + 70_000)
      expect(await access.reader.lastAttestedDay()).toBe(0n)
      expect(recon.latest().failing).toBeNull()
    } finally {
      recon.stop()
      await chain.stop()
    }
  }, 120_000)
})
