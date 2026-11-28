import { JAPAN_225, USD_JPY } from '@desk/params'
import { PATH, SYMBOL_STATE } from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const SYMBOLS = [USD_JPY.id, JAPAN_225.id, TOYOTA] as const
const SIZES: Record<number, bigint> = { [USD_JPY.id]: 1_000n, [JAPAN_225.id]: 1n, [TOYOTA]: 100n }

/**
 * The fast-market drill: every price moves four times as much as usual for two minutes.
 * The risk kernel puts the symbols on alert, the first stress level. The engine widens its
 * spreads and fills nothing without a hedge. When the market has calmed down, both go back
 * by themselves: the first level touches nothing onchain, so there is nothing to reopen.
 */
describe('the fast-market drill', () => {
  let world: World
  let alice: DeskClient
  const calm = new Map<number, bigint>()
  const START = 0.1
  const LASTS_MS = 120_000

  /** What the desk would sell a size at less what it would buy it at. */
  const spreadOf = (symbolId: number): bigint => {
    const { engine } = world.stack
    const size = SIZES[symbolId] ?? 1n
    const buy = engine.indicate(symbolId, true, size)
    const sell = engine.indicate(symbolId, false, size)
    if (buy === null || sell === null) throw new Error('the desk shows no price')
    return buy - sell
  }
  /** A thousand dollars of the currency pair: small enough for the desk's own book. */
  const smallOrder = async (isBuy: boolean) => {
    // In the middle of a second: at its turn the market has just moved, and the providers show it one by one.
    const now = world.chain.scheduler.now()
    await world.goTo(now - (now % 1_000) + 1_400)
    const result = await world.during(
      alice.order({ symbolId: USD_JPY.id, isBuy, size: 1_000n, slippageBps: 20n }),
      2_500,
    )
    if (result.status !== 'filled') throw new Error(`rejected: ${result.detail}`)
    return result.fills.map((fill) => fill.path)
  }

  beforeAll(async () => {
    world = await startWorld()
    alice = await world.client('trader: alice')
    world.stack.simulator.addEvent({
      kind: 'fastMarket',
      fromMs: world.at(0, START),
      toMs: world.at(0, START) + LASTS_MS,
      factor: 4,
    })
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('in a calm market quotes the hedge cost plus the markup, and takes a small order on its own book', async () => {
    await world.goTo(world.at(0, START) - 20_000)
    for (const symbolId of SYMBOLS) {
      expect(world.stack.kernel.stressOf(symbolId)).toBe(0)
      expect(world.stack.engine.spreadOf(symbolId).pct).toBe(100n)
      calm.set(symbolId, spreadOf(symbolId))
    }
    expect(await smallOrder(true)).toEqual([PATH.inventoryBuffer])
  })

  it('in the fast market goes on alert: the kernel says so, and says why', async () => {
    await world.goTo(world.at(0, START) + 60_000)
    for (const symbolId of SYMBOLS) {
      const stress = world.stack.kernel.stress(symbolId)
      expect(stress).toMatchObject({ level: 1, why: 'fast market' })
      // Four times the usual by the script. What a minute of it measures is somewhere around that.
      expect(Number(stress.movesPct)).toBeGreaterThan(200)
    }
    // Most of the twelve symbols are on alert after a minute. A stock or two may have had a quiet one.
    const changed = world.lines.filter(
      (line) => line.event === 'stress level changed' && line.fields.to === 1,
    )
    expect(changed.length).toBeGreaterThanOrEqual(9)
    expect(changed.every((line) => line.fields.why === 'fast market')).toBe(true)
  })

  it('widens every spread, inside its bounds, and logs the change', () => {
    for (const symbolId of SYMBOLS) {
      const factors = world.stack.engine.spreadOf(symbolId)
      expect(factors.eventPct).toBe(150n)
      expect(Number(factors.volPct)).toBeGreaterThan(150)
      expect(Number(factors.pct)).toBeGreaterThanOrEqual(225)
      expect(Number(factors.pct)).toBeLessThanOrEqual(400)
      // The spread a client sees is at least twice what it was, and at most four times and a tick.
      const now = spreadOf(symbolId)
      const before = calm.get(symbolId) ?? 0n
      expect(now).toBeGreaterThan(2n * before)
      expect(now).toBeLessThan(5n * before)
    }
    expect(
      world.lines.filter((line) => line.event === 'spread changed').length,
    ).toBeGreaterThanOrEqual(3)
  })

  it('fills nothing without a hedge: the same small order now takes a provider on the way', async () => {
    const paths = await smallOrder(false)
    expect(paths).toHaveLength(1)
    expect(paths).not.toContain(PATH.inventoryBuffer)
    expect(paths).not.toContain(PATH.internalOffset)
  })

  it('touches nothing onchain: the first stress level is the desk being careful, not a state', async () => {
    for (const symbolId of SYMBOLS) {
      expect((await world.stack.reader.terms(BigInt(symbolId))).state).toBe(SYMBOL_STATE.open)
    }
  })

  it('goes back by itself two minutes after the market has calmed down', async () => {
    await world.goTo(world.at(0, START) + LASTS_MS + 130_000)
    for (const symbolId of SYMBOLS) {
      expect(world.stack.kernel.stressOf(symbolId)).toBe(0)
      expect(world.stack.engine.spreadOf(symbolId).eventPct).toBe(100n)
      // Back to the spread of a calm market, or within a tick of it.
      expect(spreadOf(symbolId) * 10n).toBeLessThan((calm.get(symbolId) ?? 0n) * 15n)
    }
    expect(await smallOrder(false)).toEqual([PATH.inventoryBuffer])
    expect(await world.booksBalance()).toBe(true)
  })
})
