import {
  budgetFigures,
  capitalOf,
  disasterRoom,
  INSTRUMENTS,
  OutOfTableError,
  RISK,
  RISK_TIERS,
  STARTING_VALUES,
  stockScenarios,
  withoutClosingAllowance,
  type BudgetFigures,
  type BudgetInputs,
  type BudgetSymbol,
  type Capital,
  type Px,
  type ScenarioLosses,
} from '@desk/params'
import type { Slot, Store } from '@desk/runtime'
import type { DeskReader } from '@desk/sdk'
import type { DayKeeper } from './day.ts'
import type { KernelOptions } from './kernel.ts'

const FX_SYMBOL = 1
const BPS = 10_000n
/**
 * The kernel lowers the capital onchain when its own figure is this far under it, in basis points: 2%.
 * A statement brings the figure back up by itself, as far as the vault holds desk capital, so a low
 * threshold no longer leaves the budgets smaller after every dip. A higher one is no better: 5% of the
 * capital is more than the budget of one side of one symbol.
 */
const CAPITAL_LINK_BPS = 200n
/** The last marks are written down this often, and whenever a symbol stops being quoted. */
const KEEP_MARKS_EVERY_MS = 60_000

/** The last marks as they are written down, with when. */
interface KeptMarks {
  readonly atMs: number
  readonly marks: Readonly<Record<string, Px>>
}

/** The whole book against today's scenarios, with what the budgets allow. */
export interface BudgetView {
  /**
   * What each scenario would cost the desk, with the allowance for the cost of closing. These are the
   * figures the kernel holds against the budgets.
   */
  readonly figures: BudgetFigures
  /**
   * The same count without the allowance: the loss at the scenario prices themselves. The difference
   * between the two is what the kernel has set aside for buying or selling back beyond those prices.
   */
  readonly atScenario: BudgetFigures
  readonly symbols: ReadonlyMap<number, BudgetSymbol>
  /** The capital the budgets are a share of, as the chain holds it. */
  readonly capital: bigint
  /** The budget for the disaster and the same-direction scenario. */
  readonly disasterBudget: bigint
  readonly fxPx: Px
}

/**
 * The kernel's exact figures for the three budgets.
 *
 * The contracts count a stock position when it is opened and again when its side's scenario
 * has become worse. The kernel counts the whole book again whenever it is asked: every client
 * position against today's scenario prices, and what the desk holds for itself in full. The
 * single-symbol budget is also enforced by the contracts, and so is half the disaster budget
 * on each side of a stock, as that side's second cap. No contract adds up the symbols: the
 * whole book against the disaster budget, and the same-direction budget, are the kernel's.
 *
 * Both counts carry an allowance for the cost of closing: a position that must be bought or
 * sold back is not closed at the scenario price but a spread, some ticks and a commission
 * beyond it. They differ in one place. For the long side of a stock the kernel takes the
 * allowance at the upper scenario price, as for the short side, and the contracts take it
 * where the long is closed. So on a stock's long side the kernel refuses first, and on its
 * short side the two agree.
 */
export class BudgetBook {
  readonly #o: KernelOptions
  readonly #day: DayKeeper
  readonly #lastMarks = new Map<number, Px>()
  /** The last marks, written down: a symbol that nobody quotes when the kernel starts again keeps its own. */
  readonly #slot: Slot<KeptMarks>
  readonly #quoted = new Set<number>()
  #marksKeptMs = 0
  /** The desk's capital in the vault, as last read, and how often the kernel was told that it changed. */
  #inVault: bigint | undefined
  #ceilingKept: { readonly version: number; readonly value: bigint } | undefined
  /** What the last judgment of the chain's capital found, where it was clearly under the kernel's figure. */
  #lowered: { readonly onchain: bigint; readonly own: bigint } | null = null
  #vaultTold = 0
  /** The block of the latest change to the vault the kernel heard of. A read of an older block is not kept. */
  #vaultFrom = 0n
  #symbols: { readonly day: number; readonly symbols: Map<number, BudgetSymbol> } | undefined

  constructor(options: KernelOptions, day: DayKeeper, store: Store) {
    this.#o = options
    this.#day = day
    this.#slot = store.slot<KeptMarks>('marks')
    const kept = this.#slot.read()
    // Marks from more than a simulated day ago say less than the base of the day does.
    if (kept && options.scheduler.now() - kept.atMs < options.clock.daySeconds * 1_000) {
      for (const [symbolId, px] of Object.entries(kept.marks)) {
        this.#lastMarks.set(Number(symbolId), px)
      }
    }
  }

  /**
   * The desk's capital in the vault may have changed: a fill settled, a loss was booked,
   * interest was charged. The next look at capital reads it again.
   * @param atLeast The block of the event that said so, if one did.
   */
  vaultChanged(atLeast = 0n): void {
    this.#vaultTold += 1
    this.#inVault = undefined
    if (atLeast > this.#vaultFrom) this.#vaultFrom = atLeast
  }

  /**
   * The desk's capital in the vault. Only a transaction of the settlement contract or of the
   * vault moves it, so it is kept until the kernel hears of one. Everything else in the
   * desk's capital moves with prices, and prices need no request to the chain.
   *
   * The event may come from another node than the read. A read of a block before it is used
   * once and not kept: the next look reads again.
   */
  async #vault(): Promise<bigint> {
    if (this.#inVault !== undefined) return this.#inVault
    const told = this.#vaultTold
    const fresh = this.#o.reader.fresh()
    const [read, at] = await Promise.all([
      fresh.deskCapital(),
      fresh.blockOfRead().catch(() => undefined),
    ])
    const current = this.#vaultFrom === 0n || (at !== undefined && at >= this.#vaultFrom)
    if (told === this.#vaultTold && current) this.#inVault = read
    return read
  }

  /** The scenario of each symbol for the day the chain is on. Read once a day. */
  async #symbolsOfTheDay(): Promise<Map<number, BudgetSymbol>> {
    const day = this.#day.rolledDay
    if (this.#symbols?.day === day) return this.#symbols.symbols
    const symbols = new Map<number, BudgetSymbol>()
    for (const instrument of INSTRUMENTS) {
      const { config, day: onchain } = await this.#o.limits.symbol(BigInt(instrument.id))
      const closingBps = STARTING_VALUES.closingAllowanceBps[instrument.kind]
      if (instrument.kind !== 'stock') {
        symbols.set(instrument.id, {
          kind: 'rate',
          scenarioBps: BigInt(config.scenarioBps),
          maintenanceBps: BigInt(config.mmBps),
          closingBps,
        })
        continue
      }
      try {
        symbols.set(instrument.id, {
          kind: 'stock',
          scenarios: stockScenarios(onchain.base, instrument),
          closingBps,
        })
      } catch (error) {
        if (!(error instanceof OutOfTableError)) throw error
        // A base so high or so low that a scenario leaves the limit table: the contract's own move stands in for all three.
        const range = {
          lowPx: onchain.base > onchain.scenarioMove ? onchain.base - onchain.scenarioMove : 0n,
          highPx: onchain.base + onchain.scenarioMove,
        }
        symbols.set(instrument.id, {
          kind: 'stock',
          scenarios: { single: range, sameDirection: range, disaster: range },
          closingBps,
        })
      }
    }
    this.#symbols = { day, symbols }
    return symbols
  }

  /**
   * Where each symbol is marked. A symbol nobody quotes right now keeps its last mark, and
   * one that was never quoted is carried at the base of its day. A missing price is never
   * read as nothing: that would make a hedge look worthless and capital look gone.
   */
  async #marks(): Promise<Map<number, Px>> {
    let wentQuiet = false
    for (const instrument of INSTRUMENTS) {
      const mark = this.#o.view.mark(instrument.id).px
      if (mark !== null) {
        this.#lastMarks.set(instrument.id, mark)
        this.#quoted.add(instrument.id)
        continue
      }
      if (this.#quoted.delete(instrument.id)) wentQuiet = true
      if (!this.#lastMarks.has(instrument.id)) {
        this.#lastMarks.set(instrument.id, (await this.#day.dayOf(instrument.id)).base)
      }
    }
    const now = this.#o.scheduler.now()
    if (wentQuiet || now - this.#marksKeptMs >= KEEP_MARKS_EVERY_MS) {
      this.#marksKeptMs = now
      const marks: Record<string, Px> = {}
      for (const [symbolId, px] of this.#lastMarks) marks[String(symbolId)] = px
      this.#slot.write({ atMs: now, marks })
    }
    return this.#lastMarks
  }

  /**
   * Counts the whole book against today's scenarios.
   *
   * @param onTheWay What fills that are signed, or about to be, will add to the clients' net
   * position of a symbol once the chain has them. Their hedges are done already, and without
   * this they would look like a position of the desk's own with nothing behind it.
   * @param reader What to read the chain with. A check of one fill hands in the reader it asked everything with.
   * @param capitalOf Where the capital behind the budgets comes from. Default: the chain, at this moment.
   */
  async read(
    onTheWay: (symbolId: number) => bigint = () => 0n,
    reader: DeskReader = this.#o.reader,
    capitalOf: () => Promise<bigint> = () => reader.capital(),
  ): Promise<BudgetView> {
    const { positions, hedges } = this.#o
    const [hedged, symbols, open, capital] = await Promise.all([
      hedges.netPositions(),
      this.#symbolsOfTheDay(),
      positions.open(reader),
      capitalOf(),
    ])
    const marks = await this.#marks()
    const fxPx = marks.get(FX_SYMBOL) ?? 1n
    const clientNet = new Map<number, bigint>()
    for (const { symbolId, position } of open) {
      clientNet.set(Number(symbolId), (clientNet.get(Number(symbolId)) ?? 0n) + position.size)
    }
    const inputs: BudgetInputs = {
      symbols,
      clients: open.map(({ symbolId, position }) => ({
        symbolId: Number(symbolId),
        size: position.size,
        entryPx: position.entryPrice,
        margin: position.margin,
        notional: position.notional,
      })),
      // What the hedges cover that no client holds is the desk's own: inventory, takeover books, errors.
      own: INSTRUMENTS.flatMap((instrument) => {
        const size =
          (hedged.get(instrument.id) ?? 0n) -
          (clientNet.get(instrument.id) ?? 0n) -
          onTheWay(instrument.id)
        const markPx = marks.get(instrument.id)
        return size !== 0n && markPx !== undefined
          ? [{ symbolId: instrument.id, size, markPx }]
          : []
      }),
      fxPx,
      fxSymbolId: FX_SYMBOL,
    }
    return {
      figures: budgetFigures(inputs),
      atScenario: budgetFigures({ ...inputs, symbols: withoutClosingAllowance(symbols) }),
      symbols,
      capital,
      disasterBudget: (capital * RISK_TIERS[RISK.tier].disasterShareBps) / BPS,
      fxPx,
    }
  }

  /**
   * What is left of each budget for a new position in a symbol, on the side that loses in
   * `direction`, before what is on its way is taken off.
   */
  left(
    view: BudgetView,
    symbolId: number,
    direction: 'up' | 'down',
    singleBudget: bigint,
  ): ScenarioLosses {
    const exposure = view.figures.bySymbol.get(symbolId)?.[direction]
    return {
      single: singleBudget - (exposure?.single ?? 0n),
      sameDirection: view.disasterBudget - view.figures.sameDirection[direction],
      disaster:
        view.symbols.get(symbolId)?.kind === 'stock'
          ? disasterRoom(view.figures, view.symbols, symbolId, view.disasterBudget)
          : view.disasterBudget,
    }
  }

  /** The desk's capital right now, by the one identity, from the kernel's own sources. */
  async capitalNow(): Promise<Capital> {
    const { reader, positions, hedges } = this.#o
    const [open, inVault, accounts] = await Promise.all([
      positions.open(reader),
      this.#vault(),
      hedges.accounts(),
    ])
    const marks = await this.#marks()
    const fxPx = marks.get(FX_SYMBOL) ?? 1n
    return capitalOf({
      inVault,
      providers: accounts.map((account) => ({
        cashPx: account.cashPx,
        positions: account.positions.flatMap((position) => {
          const markPx = marks.get(position.symbolId)
          // Every symbol has a mark by now. A position in one that has none is left out, not valued at nothing.
          return markPx === undefined ? [] : [{ ...position, markPx }]
        }),
      })),
      clients: open.map(({ symbolId, position }) => {
        const markPx = marks.get(Number(symbolId)) ?? position.entryPrice
        return {
          size: position.size,
          entryPx: position.entryPrice,
          margin: position.margin,
          markPx,
          fxPx: Number(symbolId) === FX_SYMBOL ? markPx : fxPx,
        }
      }),
      fxPx,
    })
  }

  /**
   * The capital link: a loss shrinks every budget the same day. If the kernel's own figure
   * for capital is clearly under what the chain holds, it lowers the chain's figure at once.
   * The next statement that reports more brings it back up, as far as the desk capital the
   * vault itself holds and never above the last figure the timelock set.
   */
  async linkCapital(): Promise<void> {
    const { limits, sender, calls, logger } = this.#o
    const [onchain, now] = await Promise.all([limits.capital(), this.capitalNow()])
    if (now.total >= (onchain * (BPS - CAPITAL_LINK_BPS)) / BPS) {
      await this.#judge(onchain, now)
      return
    }
    this.#lowered = null
    const lower = now.total > 0n ? now.total : 0n
    await sender.sendAndWait(calls.tightenCapital(lower))
    logger.warn('capital lowered onchain after a loss', { from: onchain, to: lower })
  }

  /**
   * Whether the capital the chain shows is one the kernel stands behind at this moment, and the figure it
   * does stand behind, so that it reduces clients' positions for budgets that are a share of it no
   * further than its own figure asks. A statement is the attestor's word alone, and lowers the capital at
   * once, by a step of the figure it finds; the risk signer's key alone lowers it to any figure. So the
   * chain's figure is held, every time it is asked, against what the kernel can stand behind now: its own
   * figure of the capital, worked out anew from its own sources, and no more than the desk capital the
   * vault holds or the timelock's figure, as far as a statement could bring the capital up. The chain's
   * figure stands unless it is clearly under that, by the same 2% at which the kernel lowers the capital
   * itself. No figure is the kernel's for good: one it lowered the capital to itself stands no more than
   * one a key named, once its own figure has risen past it, after a loss that is made good or that the
   * insurance fund has paid a part of. Where the chain's figure does not stand, the budgets are held at
   * the kernel's own: a key that names a lower figure has the desk reduce nobody beyond what that asks,
   * and keeps it from reducing nobody where its own figure asks for it.
   */
  async capitalBehind(
    onchain: bigint,
  ): Promise<{ readonly stands: boolean; readonly own: bigint }> {
    const { stands, bound } = await this.#judge(onchain, await this.capitalNow())
    return { stands, own: bound }
  }

  /**
   * The capital the chain shows and the figure the kernel stood behind, where the first was clearly under
   * the second, as the last judgment found. Null on every ordinary day.
   */
  lowered(): { readonly onchain: bigint; readonly own: bigint } | null {
    return this.#lowered
  }

  /** Whether the chain's capital stands against the kernel's figure of this moment, and that figure. */
  async #judge(onchain: bigint, now: Capital): Promise<{ stands: boolean; bound: bigint }> {
    const near = (bound: bigint): boolean => onchain * BPS >= bound * (BPS - CAPITAL_LINK_BPS)
    let bound = honestOf(now)
    // Only where the chain's figure looks low is the timelock's asked for: a statement brings the capital
    // back no higher than that.
    if (!near(bound)) {
      const ceiling = await this.#ceiling()
      if (ceiling < bound) bound = ceiling
    }
    const stands = near(bound)
    this.#lowered = stands ? null : { onchain, own: bound }
    return { stands, bound }
  }

  /** The timelock's figure for the capital, read again when the limits have changed. */
  async #ceiling(): Promise<bigint> {
    const { limits, reader } = this.#o
    const kept = this.#ceilingKept
    if (kept?.version === limits.version) return kept.value
    const version = limits.version
    const value = await reader.capitalCeiling()
    this.#ceilingKept = { version, value }
    return value
  }
}

/**
 * What an honest statement brings the capital to, by the kernel's own figures: the desk's capital, and no
 * more than the desk capital the vault holds, which is as far as the limits contract takes a statement up.
 */
function honestOf(capital: Capital): bigint {
  const most = capital.total < capital.inVault ? capital.total : capital.inVault
  return most > 0n ? most : 0n
}
