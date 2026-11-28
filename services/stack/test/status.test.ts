import { STARTING_VALUES, STOCKS } from '@desk/params'
import { parseEther } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deskStatus } from '../src/index.ts'
import { lowOnGas } from '../src/status.ts'
import { startWorld, type World } from './world.ts'

/**
 * What the operator sees. Automation only tightens: a day nobody rolls stays close-only,
 * a statement nobody posts opens the escape hatch after two simulated days, a key without
 * gas does neither. Each must show as an alarm long before it hurts.
 */
describe("the operator's view of the desk", () => {
  let world: World

  beforeAll(async () => {
    world = await startWorld()
    await world.goTo(world.at(0, 0.05))
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('shows a desk with nothing to do: every service up, bands and statement in, gas in every key', async () => {
    const status = await deskStatus(world.stack)
    expect(status.alarms).toEqual([])
    expect(status).toMatchObject({
      day: 0,
      phase: 'morning',
      services: { engine: true, riskKernel: true, relayer: true, reconciliation: true },
      bands: { day: 0, current: true },
      statement: { lastDay: null, openThrough: 0, upToDate: true },
    })
    expect(status.gas.map((reading) => reading.role)).toEqual([
      'relayer',
      'riskSigner',
      'attestor',
      'guardian',
      'admin',
    ])
    expect(status.gas.every((reading) => !reading.low)).toBe(true)
    expect(status.symbols).toHaveLength(12)
    expect(status.symbols.every((symbol) => symbol.state === 'open' && symbol.stress === 0)).toBe(
      true,
    )
    // Without a statement the escape hatch would open two simulated days after the deployment, which
    // took the first seconds of day 0.
    expect(status.statement.escapeOpensAtMs).toBeGreaterThan(world.at(2, 0))
    expect(status.statement.escapeOpensAtMs).toBeLessThan(world.at(2, 0) + 30_000)
  })

  it('raises an alarm for a sending key that is short of gas, and logs it every ten minutes', async () => {
    const { attestor } = world.chain.operators
    // The key held 10 and holds 0.0004. A balance falls by what its key spends: it spent the rest.
    await world.chain.test.setBalance({ address: attestor.address, value: parseEther('0.0004') })
    const status = await deskStatus(world.stack)
    expect(status.alarms).toEqual([
      'The attestor key holds 0.0004 test ETH and spent 9.9996 in the last day: less than three days of gas are left.',
    ])
    expect(status.gas.find((reading) => reading.role === 'attestor')).toMatchObject({
      low: true,
      balanceWei: parseEther('0.0004'),
      spentLastDayWei: parseEther('9.9996'),
      floorWei: parseEther('29.9988'),
    })
    // The balances are read every ten minutes: a key spends a few transactions' gas in that time.
    await world.chain.scheduler.advanceBy(601_000)
    expect(
      world.lines.filter(
        (line) => line.event === 'a sending key is low on gas' && line.fields.role === 'attestor',
      ).length,
    ).toBeGreaterThanOrEqual(2)

    // Ten more are not three days of what it spent. Forty are.
    await world.chain.fundEth(attestor.address)
    expect((await deskStatus(world.stack)).alarms).toHaveLength(1)
    await world.chain.fundEth(attestor.address, '40')
    expect((await deskStatus(world.stack)).alarms).toEqual([])
  })

  it('says of a key that spends little what its dearest transaction needs when gas is dearest', () => {
    const [guardian] = world.stack.gas.latest.filter((reading) => reading.role === 'guardian')
    if (!guardian) throw new Error('the watch does not read the guardian')
    // A pause may pay a gwei for each of the 1,200,000 gas it is given.
    expect(guardian).toMatchObject({ atTheCapWei: parseEther('0.0012'), spentLastDayWei: 0n })
    expect(guardian.floorWei).toBe(guardian.atTheCapWei)
    expect(lowOnGas({ ...guardian, balanceWei: parseEther('0.001'), low: true })).toBe(
      'The guardian key holds 0.0010 test ETH, less than the 0.0012 its dearest transaction needs when gas costs the most the desk pays.',
    )
  })

  it('tells the operator when the network asks more for gas than the desk pays', async () => {
    const { ordinary, urgent } = STARTING_VALUES.feeCapWei
    const fee = (await deskStatus(world.stack)).fee
    expect(fee.capWei).toEqual({ ordinary: 100_000_000n, urgent: 1_000_000_000n })
    expect(fee.baseFeeWei).toBeLessThan(ordinary)
    const said = async (baseFeePerGas: bigint) => {
      await world.chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas })
      await world.chain.scheduler.advanceBy(1_000)
      return (await deskStatus(world.stack)).alarms.filter((alarm) => alarm.includes('gwei'))
    }
    // The local node lets the base fee fall by up to an eighth a block: asked after one block.
    const [dear, ...more] = await said(ordinary * 3n)
    expect(more).toEqual([])
    expect(dear).toMatch(
      /^The network asks 0\.2\d+ gwei for gas, more than the 0\.1 gwei an ordinary transaction of the desk may pay\. No new order is filled and no request of a client's is relayed until the fee falls\. Forced actions, tightening, the day's roll and a fill that the desk has hedged already are sent up to 1 gwei\.$/,
    )
    const [dearest] = await said(urgent * 5n)
    expect(dearest).toMatch(
      /^The network asks 4\.\d+ gwei for gas, more than the 1 gwei the desk pays at the most\. Its keys send nothing until the fee falls: no fill, no forced action and no tightening\.$/,
    )
    // Half a minute of empty blocks later gas costs what the desk pays again.
    await world.chain.scheduler.advanceBy(45_000)
    expect(
      (await deskStatus(world.stack)).alarms.filter((alarm) => alarm.includes('gwei')),
    ).toEqual([])
  })

  it('raises an alarm for a day whose bands nobody has set', async () => {
    await world.goTo(world.at(0, 0.95))
    world.stack.kernel.stop()
    await world.goTo(world.at(1, 0) + 45_000)
    const status = await deskStatus(world.stack)
    expect(status.bands).toEqual({ day: 0, current: false })
    expect(status.alarms).toContain('The risk kernel is not running: nothing settles.')
    expect(status.alarms).toContain(
      'The bands of day 1 are not set: the chain has those of day 0. Nothing new can be opened.',
    )

    await world.during(world.stack.kernel.start(), 15_000)
    const after = await deskStatus(world.stack)
    expect(after.bands).toEqual({ day: 1, current: true })
    expect(
      after.alarms.filter((alarm) => alarm.includes('bands') || alarm.includes('kernel')),
    ).toEqual([])
  })

  it('raises an alarm for a statement nobody has posted, with the time left until clients can exit', async () => {
    // The statement of day 0 went out when day 1 began. Now reconciliation stops.
    expect((await deskStatus(world.stack)).statement).toMatchObject({ lastDay: 0, upToDate: true })
    world.stack.recon.stop()
    // In the first seconds of a day no desk has the statement of the day before: that is no news yet.
    await world.goTo(world.at(2, 0) + 5_000)
    const early = await deskStatus(world.stack)
    expect(early.statement.upToDate).toBe(false)
    expect(early.alarms.filter((one) => one.includes('statement'))).toEqual([])
    await world.goTo(world.at(2, 0) + 45_000)
    const status = await deskStatus(world.stack)
    expect(status.statement).toMatchObject({ lastDay: 0, openThrough: 1, upToDate: false })
    const [alarm] = status.alarms.filter((one) => one.includes('statement'))
    // Two simulated days after the last statement, which was posted as day 1 began: about 29 minutes are left.
    expect(alarm).toMatch(
      /^The statement of day 1 is not onchain: nothing new can be opened\. The escape hatch opens in (2[89]|30) min\.$/,
    )

    world.stack.recon.start()
    await world.chain.scheduler.advanceBy(20_000)
    const after = await deskStatus(world.stack)
    expect(after.statement).toMatchObject({ lastDay: 1, upToDate: true })
    expect(after.alarms.filter((one) => one.includes('statement'))).toEqual([])
  })

  it('lists every symbol that automation closed, until a person reopens it', async () => {
    const from = world.chain.scheduler.now()
    for (const lpId of ['LP-S1', 'LP-S2']) {
      world.stack.simulator.addEvent({
        kind: 'lpDisconnect',
        lpId,
        fromMs: from,
        toMs: from + 80_000,
      })
    }
    // After ten seconds the status says what is gone and when the kernel closes for it.
    await world.chain.scheduler.advanceBy(20_000)
    const early = await deskStatus(world.stack)
    expect(early.symbols.every((symbol) => symbol.state === 'open')).toBe(true)
    expect(
      early.alarms.filter((alarm) =>
        /^No liquidity provider has shown a price to hedge .+ at for \d+ s\. Nothing is filled in it, and if that lasts, the risk kernel closes it to new positions onchain in \d+ s\.$/.test(
          alarm,
        ),
      ),
    ).toHaveLength(10)
    // After a minute it has closed them, and the providers' return a little later opens nothing.
    await world.chain.scheduler.advanceBy(80_000)
    const status = await deskStatus(world.stack)
    const closed = status.symbols.filter((symbol) => symbol.state !== 'open')
    expect(closed.map((symbol) => symbol.symbolId)).toEqual(STOCKS.map((stock) => stock.id))
    expect(closed.every((symbol) => symbol.closedFor === 'no hedge channel')).toBe(true)
    expect(status.alarms).toContain(
      'Toyota Motor is close-only (no hedge channel) and stays so until a person reopens it.',
    )
    expect(
      status.alarms.filter((alarm) => alarm.includes('until a person reopens it')),
    ).toHaveLength(10)

    // Ten changes to schedule, the timelock's two minutes, ten to execute: a block each.
    await world.during(world.operator.reopenAll(STOCKS.map((stock) => stock.id)), 160_000)
    const after = await deskStatus(world.stack)
    expect(after.symbols.every((symbol) => symbol.state === 'open')).toBe(true)
    expect(after.alarms).toEqual([])
  })
})
