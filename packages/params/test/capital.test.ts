import { describe, expect, it } from 'vitest'
import { capitalOf, providerEquityPx, toUsdDown, toUsdUp, yen } from '../src/index.ts'

const FX = yen('159.73')
const IN_VAULT = 2_000_000_000_000n

describe("the desk's capital", () => {
  it('is what the vault holds when nothing is open', () => {
    expect(capitalOf({ inVault: IN_VAULT, providers: [], clients: [], fxPx: FX })).toEqual({
      total: IN_VAULT,
      inVault: IN_VAULT,
      atProviders: 0n,
      owedToClients: 0n,
    })
  })

  it('does not move with the market when the book is hedged', () => {
    // A client is long 300 at 3,421. The desk is long 300 at the provider at 3,418.
    const at = (markPx: bigint) =>
      capitalOf({
        inVault: IN_VAULT,
        providers: [{ cashPx: 0n, positions: [{ size: 300n, costPx: 300n * yen(3_418), markPx }] }],
        clients: [{ size: 300n, entryPx: yen(3_421), margin: 1_500_000_000n, markPx, fxPx: FX }],
        fxPx: FX,
      })
    const flat = at(yen(3_421))
    // At the client's entry the desk has earned the 3 yen a share it charged.
    expect(flat.atProviders).toBe(toUsdDown(300n * yen(3), FX))
    expect(flat.owedToClients).toBe(0n)
    for (const mark of [yen(3_000), yen(3_421), yen(3_900)]) {
      const difference = at(mark).total - flat.total
      // Within a millionth of a dollar or two: the two sides round separately.
      expect(difference >= -2n && difference <= 2n).toBe(true)
    }
  })

  it("counts a client's loss only up to the client's margin", () => {
    // A client long 100 at 3,418 with 476.55 of margin. The stock is at 2,000: the loss is 887.75.
    const capital = capitalOf({
      inVault: IN_VAULT,
      providers: [],
      clients: [
        { size: 100n, entryPx: yen(3_418), margin: 476_547_049n, markPx: yen(2_000), fxPx: FX },
      ],
      fxPx: FX,
    })
    expect(toUsdUp(100n * yen(1_418), FX)).toBeGreaterThan(476_547_049n)
    expect(capital.owedToClients).toBe(-476_547_049n)
    expect(capital.total).toBe(IN_VAULT + 476_547_049n)
  })

  it('owes a client the whole of an unrealised profit', () => {
    const capital = capitalOf({
      inVault: IN_VAULT,
      providers: [],
      clients: [
        { size: -100n, entryPx: yen(3_418), margin: 476_547_049n, markPx: yen(3_000), fxPx: FX },
      ],
      fxPx: FX,
    })
    expect(capital.owedToClients).toBe(toUsdDown(100n * yen(418), FX))
    expect(capital.total).toBe(IN_VAULT - capital.owedToClients)
  })

  it("values a provider's account at the marks: cash, longs and shorts", () => {
    const account = {
      cashPx: 5n * yen(1_000),
      positions: [
        { size: 300n, costPx: 300n * yen(3_418), markPx: yen(3_400) },
        { size: -200n, costPx: 200n * yen(8_020), markPx: yen(8_000) },
      ],
    }
    // 5,000 of cash, 300 x 18 lost on the long, 200 x 20 made on the short.
    expect(providerEquityPx(account)).toBe(yen(5_000) - 300n * yen(18) + 200n * yen(20))
    // A debit converts against the desk.
    const under = capitalOf({
      inVault: IN_VAULT,
      providers: [{ cashPx: -yen(1_000), positions: [] }],
      clients: [],
      fxPx: FX,
    })
    expect(under.atProviders).toBe(-toUsdUp(yen(1_000), FX))
  })

  it("converts a position in the currency pair at the pair's own mark", () => {
    // Long 10,000 dollars at 159.73, marked at 161: 12,700 yen of profit, at 161.
    const capital = capitalOf({
      inVault: IN_VAULT,
      providers: [],
      clients: [
        { size: 10_000n, entryPx: FX, margin: 400_000_000n, markPx: yen(161), fxPx: yen(161) },
      ],
      fxPx: yen(161),
    })
    expect(capital.owedToClients).toBe(toUsdDown(10_000n * yen('1.27'), yen(161)))
  })
})
