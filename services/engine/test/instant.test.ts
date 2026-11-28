import { describe, expect, it } from 'vitest'
import { ClientScores, InventoryLedger, SlippageBudget } from '../src/index.ts'

const TOYOTA = 3
const ALICE = '0x00000000000000000000000000000000000a11ce'
const BOB = '0x0000000000000000000000000000000000000b0b'

describe('what the desk holds for itself', () => {
  it('grows lot by lot, and knows since when', () => {
    const ledger = new InventoryLedger()
    expect(ledger.sizeOf(TOYOTA)).toBe(0n)
    expect(ledger.heldSince(TOYOTA)).toBeNull()
    // Two clients buy 20 and 30: the desk is short 50.
    expect(ledger.apply(TOYOTA, -20n, 34_180_000n, 1_000)).toBe(0n)
    expect(ledger.apply(TOYOTA, -30n, 34_190_000n, 4_000)).toBe(0n)
    expect(ledger.sizeOf(TOYOTA)).toBe(-50n)
    expect(ledger.heldSince(TOYOTA)).toBe(1_000)
    expect(ledger.symbols).toEqual([TOYOTA])
  })

  it('closes the oldest lot first and says what that made or lost', () => {
    const ledger = new InventoryLedger()
    ledger.apply(TOYOTA, -20n, 34_180_000n, 0)
    ledger.apply(TOYOTA, -30n, 34_190_000n, 0)
    // The desk buys 40 back at 3,420: 20 that it sold at 3,418 and 20 that it sold at 3,419.
    expect(ledger.apply(TOYOTA, 40n, 34_200_000n, 5_000)).toBe(-(20n * 20_000n + 20n * 10_000n))
    expect(ledger.sizeOf(TOYOTA)).toBe(-10n)
    // Buying a whole board lot takes it through zero: 10 are closed, 90 are a new long lot.
    expect(ledger.apply(TOYOTA, 100n, 34_150_000n, 9_000)).toBe(10n * 40_000n)
    expect(ledger.sizeOf(TOYOTA)).toBe(90n)
    // What it holds now came into being with this trade.
    expect(ledger.heldSince(TOYOTA)).toBe(9_000)
    // A client buys 90: the desk sells its long at a profit of 3 yen a share.
    expect(ledger.apply(TOYOTA, -90n, 34_180_000n, 12_000)).toBe(90n * 30_000n)
    expect(ledger.sizeOf(TOYOTA)).toBe(0n)
    expect(ledger.heldSince(TOYOTA)).toBeNull()
    expect(ledger.symbols).toEqual([])
    ledger.apply(TOYOTA, 5n, 34_180_000n, 20_000)
    expect(ledger.heldSince(TOYOTA)).toBe(20_000)
  })
})

describe("the day's slippage budget", () => {
  it('shuts the instant paths when hedging has cost more than a fifth of the spread income', () => {
    const budget = new SlippageBudget(2_000n, 0n)
    expect(budget.intact(0)).toBe(true)
    budget.addIncome(0, 100_000_000n)
    budget.addResult(0, -15_000_000n)
    expect(budget.intact(0)).toBe(true)
    budget.addResult(0, -5_000_000n)
    // Exactly a fifth is still inside.
    expect(budget.intact(0)).toBe(true)
    budget.addResult(0, -1n)
    expect(budget.intact(0)).toBe(false)
    expect(budget.figures(0)).toEqual({
      incomeUsd: 100_000_000n,
      slippageUsd: 20_000_001n,
      budgetUsd: 20_000_000n,
    })
  })

  it("lets a gain on the desk's own book make up for a loss", () => {
    const budget = new SlippageBudget(2_000n, 0n)
    budget.addIncome(0, 10_000_000n)
    budget.addResult(0, -3_000_000n)
    expect(budget.intact(0)).toBe(false)
    budget.addResult(0, 2_000_000n)
    expect(budget.intact(0)).toBe(true)
    // More gains do not become a budget to lose later: slippage is never below nothing.
    budget.addResult(0, 9_000_000n)
    expect(budget.figures(0).slippageUsd).toBe(0n)
    budget.addResult(0, -2_000_001n)
    expect(budget.intact(0)).toBe(false)
  })

  it('starts again each day', () => {
    const budget = new SlippageBudget(2_000n, 0n)
    budget.addIncome(0, 10_000_000n)
    budget.addResult(0, -9_000_000n)
    expect(budget.intact(0)).toBe(false)
    expect(budget.intact(1)).toBe(true)
    expect(budget.figures(1)).toEqual({ incomeUsd: 0n, slippageUsd: 0n, budgetUsd: 0n })
    // With no income, any slippage is too much.
    budget.addResult(1, -1n)
    expect(budget.intact(1)).toBe(false)
  })
})

describe('the floor of the slippage budget', () => {
  it('keeps one small loss early in a day from shutting the buffer', () => {
    const budget = new SlippageBudget(2_000n, 25_000_000n)
    budget.addIncome(0, 1_000_000n)
    budget.addResult(0, -5_000_000n)
    // A fifth of one dollar of income is twenty cents. The floor of 25 dollars is what counts.
    expect(budget.intact(0)).toBe(true)
    budget.addResult(0, -20_000_001n)
    expect(budget.intact(0)).toBe(false)
    // Once income is large the share takes over.
    budget.addIncome(0, 200_000_000n)
    expect(budget.figures(0).budgetUsd).toBe(40_200_000n)
    expect(budget.intact(0)).toBe(true)
  })
})

describe('the client score', () => {
  it('leaves a new account and an ordinary one on the instant paths', () => {
    const scores = new ClientScores()
    expect(scores.isNormal(ALICE)).toBe(true)
    for (const markout of [4, -6, 2, -3, 5, -4, 1, -2]) scores.record(ALICE, markout)
    expect(scores.isNormal(ALICE)).toBe(true)
    expect(Math.abs(scores.averageOf(ALICE))).toBeLessThan(3)
  })

  it('takes the instant paths from an account whose fills the market keeps following', () => {
    const scores = new ClientScores()
    // A few lucky fills are not enough to judge.
    for (let fill = 0; fill < 5; fill += 1) scores.record(BOB, 8)
    expect(scores.isNormal(BOB)).toBe(true)
    scores.record(BOB, 8)
    expect(scores.isNormal(BOB)).toBe(false)
    expect(scores.averageOf(BOB)).toBeCloseTo(8)
    // It is per account, whatever the case of the address.
    expect(scores.isNormal(ALICE)).toBe(true)
    expect(scores.isNormal(BOB.toUpperCase().replace('0X', '0x') as typeof BOB)).toBe(false)
  })

  it('gives them back when the pattern stops', () => {
    const scores = new ClientScores()
    for (let fill = 0; fill < 8; fill += 1) scores.record(BOB, 8)
    for (let fill = 0; fill < 12; fill += 1) scores.record(BOB, -2)
    expect(scores.isNormal(BOB)).toBe(true)
  })
})
