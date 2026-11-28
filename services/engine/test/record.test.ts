import { memoryStore, type Segments, type Store } from '@desk/runtime'
import type { HedgeRecord } from '@desk/sdk'
import type { Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { Books } from '../src/books.ts'
import { ClientScores, InventoryLedger, SlippageBudget } from '../src/instant.ts'
import {
  EngineLog,
  PARTS_KEPT,
  type EngineRecord,
  type EngineState,
  type FillPlan,
  type Posting,
  type SentOrder,
} from '../src/record.ts'

const TOYOTA = 3
const ALICE = '0x00000000000000000000000000000000000a11ce'

/** An engine as far as its journal goes: what a posting changes, and the state that follows from it. */
function engine(store: Store, parts?: Segments<EngineRecord>) {
  const books = new Books()
  const inventory = new InventoryLedger()
  const slippage = new SlippageBudget(5_000n, 0n)
  const scores = new ClientScores()
  const executions: HedgeRecord[] = []
  const apply = (posting: Posting): void => {
    for (const entry of posting.entries) books.post(entry)
    for (const lot of posting.lots ?? []) {
      inventory.apply(lot.symbolId, lot.change, lot.px, posting.timeMs)
    }
    if (posting.incomeUsd !== undefined) slippage.addIncome(0, posting.incomeUsd)
  }
  const log = new EngineLog(
    parts ?? store.segments<EngineRecord>('engine'),
    store.slot('engine-state'),
  )
  const unfinished = log.replay({
    restore: (state) => {
      books.restore(state.books)
      inventory.restore(state.inventory)
      slippage.restore(state.slippage)
      scores.restore(state.scores)
    },
    posting: apply,
    score: (account, bps) => {
      scores.record(account, bps)
    },
    execution: (record) => {
      executions.push(record)
    },
  })
  const state = (): EngineState => ({
    books: books.snapshot(),
    exits: [],
    inventory: inventory.snapshot(),
    slippage: slippage.snapshot(),
    scores: scores.snapshot(),
  })
  return {
    log,
    books,
    inventory,
    scores,
    executions,
    unfinished,
    state,
    post: (posting: Posting): void => {
      log.append({ t: 'post', posting })
      apply(posting)
    },
    writeDown: (timeMs: number): void => {
      log.writeDown(state(), timeMs)
      books.beginAnew()
    },
  }
}

const order = (orderId: string): SentOrder => ({
  orderId,
  venue: 'LP-S1',
  symbolId: TOYOTA,
  isBuy: true,
  size: 100n,
  purpose: 'covered',
})
const execution = (reportId: string, timeMs = 1_000n): HedgeRecord => ({
  venue: 'LP-S1',
  reportId,
  symbolId: BigInt(TOYOTA),
  isBuy: true,
  size: 100n,
  notionalPx: 3_000_000_000n,
  timeMs,
})
/** A client buys 100 and the desk buys 100 at a provider. */
const hedged = (timeMs: number, orders?: string[], digest?: Hex): Posting => ({
  timeMs,
  entries: [
    { timeMs, kind: 'clientHedged', symbolId: TOYOTA, client: 100n, hedge: 100n, venue: 'LP-S1' },
  ],
  incomeUsd: 3_000_000n,
  ...(orders ? { orders } : {}),
  ...(digest ? { digest } : {}),
})
const plan = (digest: Hex, orderId: string): FillPlan => ({
  digest,
  deadline: 30n,
  position: { account: ALICE, symbolId: BigInt(TOYOTA) },
  symbolId: TOYOTA,
  posting: hedged(5, [orderId], digest),
  hedge: [{ orderId, record: execution(`r-${orderId}`) }],
  hedgeWasBuy: true,
})

/**
 * The engine's journal in parts.
 *
 * From a finding of the independent review. The engine's journal was its books and only grew:
 * 2,344 bytes an order. At 60,000 orders it was 141 MB, reading it back took 385 MB of memory,
 * and an engine with less than that could not start any more. One address at the open API's
 * limit sends that many orders in three hours and a half.
 */
describe("the engine's journal, with the state written down whole between its parts", () => {
  it('starts from the state that was written down and the part since, and reads no part before it', () => {
    const store = memoryStore()
    const first = engine(store)
    for (let number = 1; number <= 50; number += 1) first.post(hedged(number))
    first.log.append({ t: 'score', account: ALICE, bps: 4 })
    first.scores.record(ALICE, 4)
    first.writeDown(1_000)
    first.post(hedged(1_001))

    // What a start reads of each part.
    const read = new Map<number, number>()
    const inner = store.segments<EngineRecord>('engine')
    const counting: Segments<EngineRecord> = {
      ...inner,
      each: (part, visit) => {
        inner.each(part, (record) => {
          read.set(part, (read.get(part) ?? 0) + 1)
          visit(record)
        })
      },
    }
    const second = engine(store, counting)
    expect([...read]).toEqual([[1, 1]])
    // Fifty-one fills of 100 are in the books, and fifty of them only in the figures.
    expect(second.books.of(TOYOTA).client).toBe(5_100n)
    expect(second.books.hedgeTotal(TOYOTA)).toBe(5_100n)
    expect(second.books.journal).toHaveLength(1)
    expect(second.books.journal[0]?.id).toBe('e51')
    expect(second.scores.averageOf(ALICE)).toBe(4)
    expect(second.unfinished).toMatchObject({ unanswered: [], unaccounted: [], fills: [] })
    // The next entry carries on the numbering.
    second.post(hedged(1_002))
    expect(second.books.journal.at(-1)?.id).toBe('e52')
  })

  it('carries over what was begun and not ended when the state was written down', () => {
    const store = memoryStore()
    const first = engine(store)
    first.log.append({ t: 'boot', timeMs: 0 })
    // A hedge order without an answer.
    first.log.append({ t: 'sent', ...order('h1') })
    // An execution that no posting accounts for.
    first.log.append({ t: 'sent', ...order('h2') })
    first.log.append({ t: 'answered', orderId: 'h2', record: execution('r2'), commissionPx: 7n })
    // A fill that was sent and that the chain has not answered, under a lock.
    first.log.append({ t: 'sent', ...order('h3') })
    first.log.append({ t: 'answered', orderId: 'h3', record: execution('r3'), commissionPx: 0n })
    first.log.append({
      t: 'lock',
      account: ALICE,
      symbolId: BigInt(TOYOTA),
      lockHash: '0x10',
      deadline: 20n,
      orderExpiry: 7n,
    })
    first.log.append({ t: 'fill', plan: { ...plan('0xf1', 'h3'), lockHash: '0x10' } })
    // And three things that are finished: an order that executed nothing, one whose fill settled, a lock released.
    first.log.append({ t: 'sent', ...order('h4') })
    first.log.append({ t: 'answered', orderId: 'h4', record: null, commissionPx: 0n })
    first.log.append({ t: 'sent', ...order('h5') })
    first.log.append({ t: 'answered', orderId: 'h5', record: execution('r5'), commissionPx: 0n })
    first.log.append({ t: 'fill', plan: plan('0xf2', 'h5') })
    first.post(hedged(5, ['h5'], '0xf2'))
    first.log.append({ t: 'closed', digest: '0xf2', settled: true })
    first.log.append({
      t: 'lock',
      account: ALICE,
      symbolId: BigInt(TOYOTA),
      lockHash: '0x11',
      deadline: 20n,
      orderExpiry: 7n,
    })
    first.log.append({ t: 'unlocked', lockHash: '0x11' })
    first.writeDown(1_000)

    const second = engine(store)
    expect(second.unfinished.boots).toBe(1)
    expect(second.unfinished.unanswered.map((one) => one.orderId)).toEqual(['h1'])
    expect(second.unfinished.unaccounted).toEqual([
      { order: order('h2'), record: execution('r2'), commissionPx: 7n },
    ])
    expect(second.unfinished.fills.map((fill) => [fill.plan.digest, fill.posted])).toEqual([
      ['0xf1', false],
    ])
    expect(second.unfinished.locks.map((lock) => lock.lockHash)).toEqual(['0x10'])

    // What ends them comes in the part since, and ends them there.
    second.log.append({ t: 'answered', orderId: 'h1', record: null, commissionPx: 0n })
    second.post(hedged(1_001, ['h2']))
    second.post(hedged(1_002, ['h3'], '0xf1'))
    second.log.append({ t: 'closed', digest: '0xf1', settled: true })
    const third = engine(store)
    expect(third.unfinished).toMatchObject({
      boots: 1,
      unanswered: [],
      unaccounted: [],
      fills: [],
      locks: [],
    })
    expect(third.books.of(TOYOTA).client).toBe(300n)
  })

  it('writes down nothing of what is finished, however much of it there was', () => {
    const store = memoryStore()
    const first = engine(store)
    for (let number = 1; number <= 2_000; number += 1) {
      const id = `h${number}`
      first.log.append({ t: 'sent', ...order(id) })
      first.log.append({
        t: 'answered',
        orderId: id,
        record: execution(`r${number}`),
        commissionPx: 0n,
      })
      first.log.append({ t: 'fill', plan: plan(`0x${number.toString(16)}`, id) })
      first.post(hedged(number, [id], `0x${number.toString(16)}`))
      first.log.append({ t: 'closed', digest: `0x${number.toString(16)}`, settled: true })
    }
    first.writeDown(5_000)
    const kept = store.slot<{ open: Record<string, unknown[] | number> }>('engine-state').read()
    expect(kept?.open).toEqual({
      boots: 0,
      sent: [],
      answered: [],
      accounted: [],
      fills: [],
      locks: [],
    })
    // The state is the figures of one symbol, whatever the number of fills behind them.
    expect(
      JSON.stringify(kept, (_key, value: unknown) =>
        typeof value === 'bigint' ? String(value) : value,
      ).length,
    ).toBeLessThan(1_000)
    expect(first.books.journal).toEqual([])
  })

  it('begins the part that its written state names, if it ended before it had begun it', () => {
    const store = memoryStore()
    const first = engine(store)
    first.post(hedged(1))
    first.writeDown(1_000)
    // As if the engine had ended between the two steps: the state names part 2, and part 2 is not there.
    const slot = store.slot<{ part: number }>('engine-state')
    slot.write({ ...slot.read(), part: 2 })
    const second = engine(store)
    expect(store.segments('engine').current()).toBe(2)
    second.post(hedged(1_001))
    expect(engine(store).books.of(TOYOTA).client).toBe(200n)
  })

  it('keeps the executions of the last parts for whoever asks, and drops the parts before them', () => {
    const store = memoryStore()
    let running = engine(store)
    expect(running.log.keptFromMs).toBe(Number.NEGATIVE_INFINITY)
    // A part a day, each with one execution, for more days than parts are kept.
    for (let day = 0; day < PARTS_KEPT + 4; day += 1) {
      const id = `h${day}`
      running.log.append({ t: 'sent', ...order(id) })
      running.log.append({
        t: 'answered',
        orderId: id,
        record: execution(`r${day}`, BigInt(day * 1_000 + 500)),
        commissionPx: 0n,
      })
      running.post(hedged(day * 1_000 + 600, [id]))
      running.writeDown((day + 1) * 1_000)
    }
    const parts = store.segments('engine').list()
    expect(parts).toHaveLength(PARTS_KEPT + 1)
    expect(parts.at(-1)).toBe(PARTS_KEPT + 4)

    // A start hands out the executions of the parts that are kept, and says from when on they are whole.
    running = engine(store)
    const earlier: bigint[] = []
    running.log.earlierExecutions((record) => earlier.push(record.timeMs))
    expect(earlier).toEqual(
      Array.from({ length: PARTS_KEPT }, (_unused, index) => BigInt((index + 4) * 1_000 + 500)),
    )
    expect(running.log.keptFromMs).toBe(4_000)
    // The books do not need them: every fill is in the figures.
    expect(running.executions).toEqual([])
    expect(running.books.of(TOYOTA).client).toBe(BigInt((PARTS_KEPT + 4) * 100))
  })
})
