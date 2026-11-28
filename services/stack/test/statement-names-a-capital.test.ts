// A statement that names a capital of one dollar, the attestor key's word alone, does not have the desk reduce its clients for the budget.

import { INSTRUMENTS } from '@desk/params'
import { reconAbi } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const INDEX = 2
const PAIR = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }

describe('a statement that names a capital of one dollar', () => {
  let world: World
  let clients: DeskClient[]

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    clients = []
    for (let index = 0; index < 3; index += 1) {
      clients.push(await world.client(`client ${index + 1}`, 20_000n))
    }
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('finds three clients with ordinary positions, well inside every budget', async () => {
    await world.goTo(world.at(0, 0.1))
    for (const client of clients) {
      const index = await world.during(
        client.order({ symbolId: INDEX, isBuy: true, size: 5n, marginBps: 2_000n }),
        2_500,
      )
      expect(index.status, index.status === 'rejected' ? index.detail : '').toBe('filled')
      const pair = await world.during(
        client.order({ symbolId: PAIR, isBuy: false, size: 20_000n, marginBps: 1_000n }),
        2_500,
      )
      expect(pair.status, pair.status === 'rejected' ? pair.detail : '').toBe('filled')
    }
    const used = await world.stack.reader.budgetUsed(BigInt(INDEX), 'long')
    const { budget } = await world.stack.reader.terms(BigInt(INDEX))
    expect(used).toBeLessThan(budget / 10n)
  })

  it('reduces nobody for the budget because of one statement of the attestor key', async () => {
    const { chain, stack } = world
    const { reader } = stack
    // The day's turn. The holder of the attestor's key posts the statement of day 0 in the first second,
    // before reconciliation has read its books: every line as the chain has it, and a capital of one dollar.
    // It is sent a moment before the turn, so that the first block of the new day takes it.
    await world.goTo(world.at(1, 0) - 200)
    const symbols = INSTRUMENTS.length
    const perSymbol = []
    for (let id = 1; id <= symbols; id += 1) {
      const net = await reader.clientNetAtEndOf(BigInt(id), 0n)
      const terms = await reader.terms(BigInt(id))
      perSymbol.push({
        symbolId: BigInt(id),
        clientNet: net,
        hedgeNet: net,
        deskInventory: 0n,
        budgetUsedLong: 0n,
        budgetUsedShort: 0n,
        mark: (terms.low + terms.high) / 2n,
        // A line of a statement says whether a stock closed locked at a limit: none did.
        closedLocked: 0,
      })
    }
    const hash = await chain.wallet(chain.operators.attestor).writeContract({
      address: chain.deployment.contracts.recon,
      abi: reconAbi,
      functionName: 'attest',
      args: [0n, 1_000_000n, perSymbol, keccak256(toHex('a statement of the attestor key alone'))],
      account: chain.operators.attestor,
      chain: null,
    })
    await world.during(chain.public.waitForTransactionReceipt({ hash }), 2_000)
    // A statement lowers the capital by a step of 5% of the figure it finds, at the most.
    expect(await reader.capital()).toBe(1_900_000_000_000n)

    // Five minutes of an honest desk.
    await world.goTo(world.at(1, 0) + 300_000)
    const forBudget = (await world.forced()).filter((one) => one.fee === 0n)
    const sizes = await Promise.all(clients.map((client) => client.position(INDEX)))
    console.log(
      'reductions for the budget:',
      forBudget.length,
      'index positions left:',
      sizes.map((position) => position.size),
    )
    expect(forBudget, 'the desk reduced its clients for a capital that one key named').toHaveLength(
      0,
    )
    for (const position of sizes) expect(position.size).toBe(5n)
  })
})
