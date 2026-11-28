// F-52 of the independent review, its fourth pass: the reviewer's test, with its defaults sized for a run of the
// suite and one type narrowed. The reviewer runs it unchanged, thirty minutes at a time:
//   RV_KIND=fills RV_CALLERS=3 RV_MINUTES=30 node_modules/.bin/vitest run --silent=false test/reduce-only-flood.test.ts
// RV_KIND is `beyond` (a sale beyond the band), `inside` (inside the band, refused by the engine), `fills` (one
// size step at the market, the default here) or `topup` (a margin top-up of a millionth every two seconds).
// RV_CALLERS sets the network addresses (default 3 here), RV_ACCOUNTS the accounts that send, spread over them,
// RV_MINUTES the length (default 8 here). Without RV_TURN the operator turns the sending accounts away before the
// run; RV_TURN=callers turns their network addresses away too, RV_TURN=0 nobody, and RV_TURN_AT=<minute> turns both
// away at that minute of the run.
// It fails while somebody else's orders that only reduce are refused. Before the fix the sending accounts went on
// past their turn-away, outside their share, up to the whole budget: from second 219, three of them kept the open
// API from taking anything from anybody. Now a turn-away of an account stops what it sends but what gets it out,
// what only reduces is held by the account's share and stops at the part of the budget kept for getting out, and
// a request to close and a withdrawal are taken in that part, in turns across accounts.

import { hashCloseRequest, hashMarginAdd, hashOrder, hashWithdraw, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const CALLERS = Number(process.env.RV_CALLERS ?? '3')
const ACCOUNTS = Number(process.env.RV_ACCOUNTS ?? String(CALLERS))
const KIND = process.env.RV_KIND ?? 'fills'
/** What each account that sends holds: enough steps of 100 to sell one at a time for the whole run. */
const HELD = KIND === 'fills' ? 20_000n : 1_000n
const MINUTES = Number(process.env.RV_MINUTES ?? '8')

describe('orders that only reduce, sent to use the desk up', () => {
  let world: World
  let api: DeskApi
  let nonce = 70_000n

  async function orderOf(
    account: PrivateKeyAccount,
    isBuy: boolean,
    size: bigint,
    reduceOnly: boolean,
    worst?: bigint,
  ) {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const quoted = (isBuy ? quote?.ask : quote?.bid) ?? 0n
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy,
      size,
      worstPrice: worst ?? (quoted * (isBuy ? 10_100n : 9_900n)) / 10_000n,
      marginBps: 400n,
      reduceOnly,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return JSON.parse(toJson({ order, signature })) as unknown
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.05))
    await api.symbols()
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('leave the open API taking what gets somebody else out', async () => {
    const callers = Array.from({ length: CALLERS }, (_unused, index) => `203.0.113.${index + 1}`)
    const flooders: DeskClient[] = []
    for (let index = 0; index < ACCOUNTS; index += 1) {
      const one = await world.client(`trader: sends orders that only reduce ${index}`, 20_000n)
      const opened = await world.during(
        api.order(await orderOf(one.account, true, HELD, false), callers[index % CALLERS]),
        3_000,
      )
      expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
      flooders.push(one)
      // Openings are held by the trader's and the caller's share: a pause between them.
      await world.chain.scheduler.advanceBy(ACCOUNTS > CALLERS ? 120_000 : 1_000)
    }
    const carol = await world.client('trader: somebody else', 20_000n)
    const held = await world.during(
      api.order(await orderOf(carol.account, true, 40_000n, false), '192.0.2.5'),
      3_000,
    )
    expect(held.status).toBe('filled')
    // The operator turns the accounts away: since 584e8fe an order that only reduces passes that.
    // RV_TURN=0 leaves them as they are, to see what the minute after five refusals does alone.
    // RV_TURN=callers turns the network addresses away as well.
    // RV_TURN_AT=<minute> turns the accounts and the network addresses away at that minute of the run, as an
    // operator does who was told at four fifths and looked who asked the most: nothing before it.
    const turnAtMinute =
      process.env.RV_TURN_AT === undefined ? null : Number(process.env.RV_TURN_AT)
    if (turnAtMinute !== null) {
      // Nothing is turned away before the run.
    } else if (process.env.RV_TURN === 'callers') {
      api.turnAway([...flooders.map((one) => one.address), ...callers])
    } else if (process.env.RV_TURN !== '0') api.turnAway(flooders.map((one) => one.address))
    // Eleven quiet minutes, so that nothing of the set-up is in the ten minutes that count.
    await world.chain.scheduler.advanceBy(11 * 60_000)

    let sent = 0
    let taken = 0
    let refused = 0
    let fullAtSecond: number | null = null
    const used: number[] = []
    const quietUntil = flooders.map(() => 0)
    const outcomes = new Map<string, number>()
    const hers = new Map<string, number>()
    const worstOf = async (): Promise<bigint | undefined> => {
      if (KIND === 'beyond') return 10_000_000n
      if (KIND === 'fills') return undefined
      const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
      return ((quote?.bid ?? 0n) * 10_200n) / 10_000n
    }
    // The run keeps the desk's own clock: a minute here is a minute of virtual time, however long an order
    // takes to fill.
    const clock = world.chain.scheduler
    const startMs = clock.now()
    const secondNow = (): number => Math.floor((clock.now() - startMs) / 1_000)
    let next = 0
    let minute = 0
    while (clock.now() < startMs + MINUTES * 60_000) {
      const second = secondNow()
      // Five orders a second from each network address at the most, the open API's own limit: the accounts
      // behind an address take turns.
      for (let slot = 0; slot < CALLERS * 5 && slot < ACCOUNTS * 5; slot += 1) {
        if (secondNow() !== second) break
        const index = next % ACCOUNTS
        next += 1
        const flooder = flooders[index]
        const caller = callers[index % CALLERS]
        // An account that was refused for an allowance or a share waits ten seconds before it tries again.
        if (!flooder || second < (quietUntil[index] ?? 0)) continue
        let why: string
        if (KIND === 'topup') {
          // One top-up every two seconds from each account: five relayed requests in ten seconds is the limit.
          if (second % 2 !== 0 || slot >= ACCOUNTS) continue
          const { domains, scheduler } = world.stack
          const request = {
            trader: flooder.address,
            symbolId: BigInt(FX),
            amount: 1n,
            nonce: (nonce += 1n),
            deadline: BigInt(Math.floor(scheduler.now() / 1_000) + 600),
          }
          const signature = await flooder.account.sign({
            hash: hashMarginAdd(domains.settlement, request),
          })
          try {
            const result = await world.during(
              api.addMargin(JSON.parse(toJson({ request, signature })) as unknown, caller),
              2_000,
            )
            why = result.status === 'success' ? 'topped up' : result.status
          } catch (error) {
            why = (error as Error).message
          }
          sent += 1
          const told = why.slice(0, 48)
          outcomes.set(told, (outcomes.get(told) ?? 0) + 1)
          if (why.includes('as much as it may in')) fullAtSecond ??= second
          if (why.includes('The address this came from')) quietUntil[index] = second + 10
          continue
        }
        try {
          const result = await world.during(
            api.order(
              await orderOf(
                flooder.account,
                false,
                KIND === 'fills' ? 100n : 1_000n,
                true,
                await worstOf(),
              ),
              caller,
            ),
            KIND === 'fills' ? 2_000 : 150,
          )
          why = result.status === 'rejected' ? result.detail : result.status
        } catch (error) {
          why = (error as Error).message
        }
        sent += 1
        const short = why.slice(0, 48)
        outcomes.set(short, (outcomes.get(short) ?? 0) + 1)
        if (why.includes('as much as it may in')) fullAtSecond ??= second
        if (why.includes('The address this came from') || why.includes('This account has had')) {
          quietUntil[index] = second + 10
        }
      }
      // Once a minute somebody else sells a twentieth of her position, as anybody would to get out.
      if (secondNow() >= minute * 60 + 30) {
        if (turnAtMinute !== null && minute === turnAtMinute) {
          api.turnAway([...flooders.map((one) => one.address), ...callers])
        }
        minute += 1
        used.push(api.nodeUse.used)
        const out = await world.during(
          api.order(await orderOf(carol.account, false, 1_000n, true), '192.0.2.5'),
          3_000,
        )
        if (out.status === 'filled') taken += 1
        else {
          refused += 1
          const told = out.detail.slice(0, 60)
          hers.set(told, (hers.get(told) ?? 0) + 1)
        }
      }
      const spent = clock.now() % 1_000
      await clock.advanceBy(Math.max(1, 1_000 - spent))
    }

    const { domains, scheduler } = world.stack
    const deadline = BigInt(Math.floor(scheduler.now() / 1_000) + 600)
    const ask = {
      trader: carol.address,
      symbolId: BigInt(FX),
      close: true,
      nonce: 990_101n,
      deadline,
    }
    const askSig = await carol.account.sign({ hash: hashCloseRequest(domains.settlement, ask) })
    const withdraw = { trader: carol.address, amount: 1_000_000n, nonce: 990_102n, deadline }
    const withdrawSig = await carol.account.sign({ hash: hashWithdraw(domains.vault, withdraw) })
    const answers: string[] = []
    for (const [what, work] of [
      [
        'her request to close',
        () =>
          api.requestClose(
            JSON.parse(toJson({ request: ask, signature: askSig })) as unknown,
            '192.0.2.5',
          ),
      ],
      [
        'her withdrawal',
        () =>
          api.requestWithdraw(
            JSON.parse(toJson({ request: withdraw, signature: withdrawSig })) as unknown,
            '192.0.2.5',
          ),
      ],
    ] as const) {
      try {
        await world.during(work(), 3_000)
        answers.push(`${what}: taken`)
      } catch (error) {
        answers.push(`${what}: ${(error as Error).message.slice(0, 90)}`)
      }
    }

    console.log(
      `${KIND}: ${ACCOUNTS} accounts behind ${CALLERS} network addresses, ${MINUTES} minutes, ${sent} orders sent;`,
      'the whole budget was first used up at second',
      fullAtSecond,
    )
    console.log(
      'what became of them:',
      JSON.stringify([...outcomes].sort((a, b) => b[1] - a[1]).slice(0, 5)),
    )
    console.log('what the desk had asked its node, of 600, at each minute:', used.join(' '))
    console.log(
      "somebody else's sales, one a minute: taken",
      taken,
      '| refused',
      refused,
      JSON.stringify([...hers]),
    )
    console.log(answers.join(' | '))
    expect(refused, "somebody else's orders that only reduce were refused").toBe(0)
  }, 3_000_000)
})
