// Second review, services at cb154ad / 2f63f8a; adapted on 21 November to the contracts of 285d4e1 (the step) and of 1bd01a0 (a statement's line). Found on Claude Fable 5.2. Lead V2-3.
// Copy to services/stack/test/ of a tree at that commit and run
//   node_modules/.bin/vitest run test/statement-names-a-capital.test.ts
// It FAILS on the reviewed commit while the defect is there.
//
// A statement lowers the capital behind every budget at once, to any figure, and a statement is the
// attestor's word alone. Since the budget rule, a side that stands over its budget is reduced by the desk.
// So one key, the attestor's, has the honest desk close its clients' positions: it posts the day's
// statement before reconciliation does, true in every line but the capital.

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
        // Since 1bd01a0 a line of a statement says whether a stock closed locked at a limit: none did.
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
    // Since 285d4e1 a statement lowers the capital by a step of 5% of the figure it finds, at the most.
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
