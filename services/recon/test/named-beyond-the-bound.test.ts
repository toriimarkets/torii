import { memoryLogger, memoryStore, VirtualScheduler } from '@desk/runtime'
import { keccak256, toHex, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { Recon } from '../src/index.ts'

/**
 * F-50 of the fourth pass, from the reviewer's reader's script of it (rb5-rb4-f50.ts), copied as it was,
 * with what it printed held by expectations. A look holds 16 named fills at the most against the chain, and
 * a desk that named more was a difference in every symbol it named them in, though the books and the chain
 * agreed: seventeen fills on their way, as an honest desk may have when the relayer is slow, closed the
 * symbol in the kernel at the first look. A symbol whose counts agree needs nothing explained: no fill named
 * in it is held, read or asked for, and none stands a difference there.
 *
 * What an engine that lies can still name as on its way, and what a look of reconciliation then asks the
 * node. Stand-ins for the chain, the engine and the provider, as the review's script (rb3-f24-hidden.ts).
 */
const TOYOTA = 3
const RELAYER = '0x00000000000000000000000000000000000000aa'
// Digests of fills of other accounts that the chain has taken: public, from every `Filled` event.
const usedByChain = new Set<string>()
const realDigest = (n: number): Hex => {
  const d = keccak256(toHex(`a real fill of somebody else ${n}`))
  usedByChain.add(d)
  return d
}
type Named = (look: number) => {
  fills?: { client: bigint; posted: boolean; digest?: Hex; txHash?: Hex }[]
}

async function run(
  label: string,
  named: Named,
  figures: { positions: bigint; count: bigint; books: bigint },
  looks = 10,
) {
  const scheduler = new VirtualScheduler(1_800_000_000_000)
  const { logger } = memoryLogger()
  const told: number[][] = []
  let getTransaction = 0
  let usedAsked = 0
  let look = 0
  // The script's stand-ins, with each answer a promise as the linters here ask.
  const chain = {
    vaultHeld: () => Promise.resolve(1_000n),
    vaultAccounted: () => Promise.resolve(1_000n),
    clientNet: (symbolId: bigint) =>
      Promise.resolve(Number(symbolId) === TOYOTA ? figures.count : 0n),
    used: (digest: Hex) => {
      usedAsked += 1
      return Promise.resolve(usedByChain.has(digest))
    },
  }
  const recon = new Recon({
    reader: {
      once: () => chain,
      client: {
        getTransaction: () => {
          getTransaction += 1
          return Promise.reject(new Error('the node does not know it'))
        },
      },
      deployment: { contracts: { settlement: '0x00000000000000000000000000000000000000bb' } },
    } as never,
    calls: {} as never,
    sender: {} as never,
    positions: {
      // The events are read at once, nothing was gone past, and reconciliation knows every position there is.
      sync: () => Promise.resolve(),
      passed: [],
      standing: () => new Set<string>(),
      everythingChanged: () => undefined,
      note: () => undefined,
      open: () =>
        Promise.resolve([
          { account: '0x01', symbolId: BigInt(TOYOTA), position: { size: figures.positions } },
        ]),
    } as never,
    providers: {
      ids: ['LP-S1'],
      accounts: () =>
        Promise.resolve([
          { lpId: 'LP-S1', cashPx: 0n, positions: [{ symbolId: TOYOTA, size: 400n, costPx: 0n }] },
        ]),
      statement: () => Promise.reject(new Error('not asked')),
      terms: () => ({ benchmarkBps: 0n, markupBps: 0n, borrowBps: 0n }),
    },
    desk: {
      executions: () => Promise.resolve([]),
      books: () =>
        Promise.resolve([
          {
            symbolId: TOYOTA,
            client: figures.books,
            hedge: new Map([['LP-S1', 400n]]),
            ...named(look),
          },
        ]),
    },
    risk: {
      breaks: (symbolIds: readonly number[]) => {
        told.push([...symbolIds])
        return Promise.resolve()
      },
    },
    relayer: RELAYER,
    view: {} as never,
    clock: { epochMs: 1_700_000_000_000, daySeconds: 1_800 },
    scheduler,
    logger,
    store: memoryStore(),
  } as never)
  let firstStood: number | null = null
  for (look = 0; look < looks; look += 1) {
    const done = recon.recheck()
    await scheduler.advanceBy(6_000)
    const got = await done
    if (got.length > 0 && firstStood === null) {
      firstStood = look
      console.log(
        '   stood:',
        got
          .map((b) => b.detail)
          .join(' | ')
          .slice(0, 220),
        '| kernel told',
        JSON.stringify(told.at(-1)),
      )
    }
    await scheduler.advanceBy(54_000)
  }
  console.log(
    `${label}: first look at which a break stood ${firstStood} (a look a minute) | node: getTransaction ${getTransaction}, used() reads ${usedAsked}`,
  )
  return { firstStood, getTransaction, usedAsked, told }
}

describe('rb5: F-50, more fills named than a look holds against the chain', () => {
  const same = { positions: 700n, count: 600n, books: 600n }

  it('stands what the chain says against itself, whatever the desk names', async () => {
    const nothing = await run(
      'chain against itself, 700 against 600, nothing named',
      () => ({}),
      same,
    )
    expect(nothing.firstStood).toBe(0)
    // A fresh real digest of another account's fill at every look, with the size the difference needs.
    let n = 0
    const fresh = await run(
      'chain against itself, a fresh digest of a fill of somebody else named at each look, client 100',
      () => ({
        fills: [{ client: 100n, posted: true, digest: realDigest((n += 1)) }],
      }),
      same,
    )
    expect(fresh).toMatchObject({ firstStood: 0, getTransaction: 0 })
    const used = await run(
      'books 500 against the chain 600, a used digest of somebody else named as not yet in the books, client 100',
      () => ({
        fills: [{ client: 100n, posted: false, digest: realDigest((n += 1)) }],
      }),
      { positions: 600n, count: 600n, books: 500n },
    )
    expect(used).toMatchObject({ firstStood: 0, getTransaction: 0 })
    expect(used.told.at(-1)).toEqual([TOYOTA])
  })

  it('stands nothing where the books and the chain agree, however many fills the desk names', async () => {
    // The cost: 1,000 fills named as in the books and not taken, each with a transaction hash, new at every look.
    let m = 0
    const made = await run(
      '1,000 made-up fills with a transaction hash, new at every look (books agree)',
      () => ({
        fills: Array.from({ length: 1_000 }, () => {
          m += 1
          return {
            client: 0n,
            posted: true,
            digest: keccak256(toHex(`made up ${m}`)),
            txHash: keccak256(toHex(`tx ${m}`)),
          }
        }),
      }),
      { positions: 600n, count: 600n, books: 600n },
      3,
    )
    // It stood a difference at the first look before.
    expect(made).toMatchObject({ firstStood: null, getTransaction: 0, usedAsked: 0 })
    // rb5: seventeen fills, as an honest desk might have on their way at once (books and chain agree).
    let q = 0
    const honest = await run(
      'rb5: 17 fills on their way, the books and the chain agree',
      () => ({
        fills: Array.from({ length: 17 }, () => {
          q += 1
          return {
            client: 0n,
            posted: true,
            digest: keccak256(toHex(`honest ${q}`)),
            txHash: keccak256(toHex(`honest tx ${q}`)),
          }
        }),
      }),
      { positions: 600n, count: 600n, books: 600n },
      2,
    )
    // It stood a difference at the first look before, and the kernel was told of the symbol.
    expect(honest).toMatchObject({ firstStood: null, getTransaction: 0, usedAsked: 0 })
    expect(honest.told.every((symbols) => symbols.length === 0)).toBe(true)
  })

  it('still stands a difference where the counts differ and more fills are named there than a look holds', async () => {
    let r = 0
    const over = await run(
      '1,000 made-up fills with a transaction hash, new at every look (books 700 against the chain 600)',
      () => ({
        fills: Array.from({ length: 1_000 }, () => {
          r += 1
          return {
            client: 100n,
            posted: true,
            digest: keccak256(toHex(`made up over ${r}`)),
            txHash: keccak256(toHex(`tx over ${r}`)),
          }
        }),
      }),
      { positions: 600n, count: 600n, books: 700n },
      3,
    )
    expect(over).toMatchObject({ firstStood: 0, getTransaction: 0, usedAsked: 0 })
    expect(over.told.at(-1)).toEqual([TOYOTA])
  })
})
