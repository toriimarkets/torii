import { STARTING_VALUES } from '@desk/params'
import { memoryLogger, memoryStore, VirtualScheduler } from '@desk/runtime'
import { parseEther, type Address, type PublicClient } from 'viem'
import { describe, expect, it } from 'vitest'
import { atTheCapWei, GasWatch, type GasKept } from '../src/index.ts'

const RELAYER: Address = '0x00000000000000000000000000000000000000a1'
const HOUR_MS = 3_600_000
const eth = (amount: string): bigint => parseEther(amount)

/** A node that answers with the balance and the base fee a test has set. */
function world(store = memoryStore()) {
  const scheduler = new VirtualScheduler(1_000_000_000_000)
  const log = memoryLogger()
  const state = { balance: eth('1'), baseFee: 7_000_000n }
  const client = {
    // Every key's balance comes in one answer of the contract that aggregates reads.
    multicall: () => Promise.resolve([state.balance]),
    getFeeHistory: () => Promise.resolve({ baseFeePerGas: [1n, state.baseFee] }),
  } as unknown as PublicClient
  /** A watch that begins with what the one before it kept. */
  const start = (): GasWatch =>
    new GasWatch({
      client,
      accounts: [{ role: 'relayer', address: RELAYER, atTheCapWei: eth('0.0009') }],
      scheduler,
      logger: log.logger,
      kept: store.slot<GasKept>('gas'),
    })
  /** Lets so much time pass, sets the balance, and has the watch look. */
  const after = async (watch: GasWatch, ms: number, balance: string) => {
    await scheduler.advanceBy(ms)
    state.balance = eth(balance)
    const [reading] = await watch.check()
    if (!reading) throw new Error('the watch read no key')
    return reading
  }
  return { scheduler, log, state, start, after }
}

describe('the watch on the test ETH of the sending keys', () => {
  it('counts every fall of a balance as spending, and a rise as test ETH that somebody sent', async () => {
    const { start, after } = world()
    const watch = start()
    expect(await after(watch, 0, '1')).toMatchObject({ spentLastDayWei: 0n, low: false })
    expect((await after(watch, HOUR_MS, '0.99')).spentLastDayWei).toBe(eth('0.01'))
    expect((await after(watch, HOUR_MS, '0.98')).spentLastDayWei).toBe(eth('0.02'))
    // A top-up of 0.52 is no spending, and hides none of what was spent before it.
    expect((await after(watch, HOUR_MS, '1.5')).spentLastDayWei).toBe(eth('0.02'))
    expect((await after(watch, 600_000, '1.49')).spentLastDayWei).toBe(eth('0.03'))
  })

  it('finds a key low while it still holds three days of what it spent in the last day', async () => {
    const { start, after, log } = world()
    const watch = start()
    await after(watch, 0, '0.04')
    // 0.01 spent in the day: the floor is 0.03, and 0.03 is not under it.
    const enough = await after(watch, 6 * HOUR_MS, '0.03')
    expect(enough).toMatchObject({
      spentLastDayWei: eth('0.01'),
      floorWei: eth('0.03'),
      low: false,
    })
    expect(log.lines).toEqual([])
    // Ten minutes and a little gas later it holds less than three days of it.
    const short = await after(watch, 600_000, '0.0299')
    expect(short).toMatchObject({
      spentLastDayWei: eth('0.0101'),
      floorWei: eth('0.0303'),
      low: true,
    })
    expect(log.lines.at(-1)).toMatchObject({
      event: 'a sending key is low on gas',
      fields: { role: 'relayer', address: RELAYER, balanceWei: eth('0.0299') },
    })
    // Somebody sends it test ETH: the alarm is over, and what it spent stands.
    expect(await after(watch, 600_000, '0.5')).toMatchObject({
      spentLastDayWei: eth('0.0101'),
      low: false,
    })
  })

  it('forgets what a key spent more than a day ago', async () => {
    const { start, after } = world()
    const watch = start()
    await after(watch, 0, '1')
    await after(watch, HOUR_MS, '0.9')
    expect((await after(watch, 22 * HOUR_MS, '0.89')).spentLastDayWei).toBe(eth('0.11'))
    // Two hours on, the first hour's 0.1 is more than a day old.
    expect((await after(watch, 2 * HOUR_MS, '0.89')).spentLastDayWei).toBe(eth('0.01'))
    expect((await after(watch, 24 * HOUR_MS, '0.89')).spentLastDayWei).toBe(0n)
  })

  it('is low under what the dearest transaction needs at the cap, whatever the key spends', async () => {
    const { start, after } = world()
    const watch = start()
    expect(await after(watch, 0, '0.0009')).toMatchObject({ floorWei: eth('0.0009'), low: false })
    // It spent next to nothing, and it could not pay for a forced action at the cap of its fee.
    expect(await after(watch, HOUR_MS, '0.00089')).toMatchObject({
      spentLastDayWei: eth('0.00001'),
      floorWei: eth('0.0009'),
      low: true,
    })
  })

  it('keeps what it saw through a restart: the spending before it, and a fall while it was away', async () => {
    const { start, after, state, scheduler } = world()
    const first = start()
    await after(first, 0, '1')
    const before = await after(first, HOUR_MS, '0.95')
    // The process ends. The key spends 0.02 while nothing watches, and another process begins.
    await scheduler.advanceBy(HOUR_MS)
    state.balance = eth('0.93')
    const [later] = await start().check()
    expect(later).toMatchObject({ spentLastDayWei: eth('0.07'), sinceMs: before.sinceMs })
  })

  it('reads what the network asks for gas with the balances', async () => {
    const { start, state } = world()
    const watch = start()
    expect(watch.baseFeeWei).toBeNull()
    await watch.check()
    expect(watch.baseFeeWei).toBe(7_000_000n)
    state.baseFee = 250_000_000n
    await watch.check()
    expect(watch.baseFeeWei).toBe(250_000_000n)
  })

  it('asks of each key what its dearest transaction needs at the cap of its fee', () => {
    const { ordinary, urgent } = STARTING_VALUES.feeCapWei
    // A forced action, the day's roll of twelve symbols and a pause may pay the higher cap.
    expect(atTheCapWei('relayer', 12)).toBe(900_000n * urgent)
    expect(atTheCapWei('riskSigner', 12)).toBe(3_400_000n * urgent)
    expect(atTheCapWei('guardian', 12)).toBe(1_200_000n * urgent)
    // A statement of twelve symbols and an operation of the timelock pay the ordinary one.
    expect(atTheCapWei('attestor', 12)).toBe(2_400_000n * ordinary)
    expect(atTheCapWei('admin', 12)).toBe(1_200_000n * ordinary)
    // In test ETH: 0.0009, 0.0034, 0.0012, 0.00024 and 0.00012.
    expect(atTheCapWei('riskSigner', 12)).toBe(parseEther('0.0034'))
    expect(atTheCapWei('attestor', 12)).toBe(parseEther('0.00024'))
  })
})
