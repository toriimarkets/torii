/**
 * The figures of the scenario tests that the documents quote, in one place.
 *
 * Each scenario test holds the desk to its figures here, to the dollar. `documents.test.ts` holds
 * the README and docs/RISK.md to the same figures. So a change that moves a figure fails the
 * scenario until the figure is changed here, and then the documents fail until they quote it:
 * no document goes on saying what the tests no longer show.
 *
 * Amounts are whole units of test collateral.
 */
export const PINNED = {
  g1: {
    /** What is left of a long of 300 shares, bought at the base with the least margin, when the stock reaches its limit. */
    sharesLeft: 96n,
  },
  g2: {
    shares: 5_600n,
    countedAtTheScenarioPrice: 58_186n,
    allowance: 1_029n,
    heldAgainstTheBudget: 59_215n,
    badDebt: 58_270n,
    costBeyondTheScenarioPrice: 84n,
    /** What the same scenario would have cost had the yen risen by the width of its daily band, and how far that is over the budget. */
    withTheYenStronger: [65_670n, 5_670n],
  },
  g3: {
    countedAtTheScenarioPrices: 252_799n,
    heldAgainstTheBudget: 255_287n,
    badDebt: 252_799n,
  },
  sameDirection: {
    countedAtTheScenarioPrices: 325_061n,
    heldAgainstTheBudget: 333_860n,
    badDebt: 244_857n,
  },
} as const
