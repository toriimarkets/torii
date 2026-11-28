import { localAccount } from '@desk/localchain'
import { USD_UNITS } from '@desk/params'
import { hashPermit, hashSession, hashWithdraw } from '@desk/sdk'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { toJson, type DeskClient } from '../src/index.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import {
  FX,
  Harness,
  INDEX,
  MINUTE_OF_THE_ADDRESS,
  MINUTE_OF_THE_TRADER,
  TEN_MINUTES,
} from './harness.ts'

/**
 * The eighth pass of the independent review. F-56: somebody with no account held the share that strangers' work has
 * together full, at no cost, and the desk counted a client whose own deposits had fallen under 1,000 among the
 * strangers: her orders, her top-ups, her withdrawals and her request to close were all refused, and so was every
 * newcomer's grant of the faucet. Now an account's work is a depositor's by what it holds at the desk now, a position or
 * collateral of the least margin; what gets out an account that holds anything there is apart from that share; the
 * faucet has its own hour; and a deposit of a wallet that holds less than it names is refused at no cost once the
 * wallet was read. And: a request to close of a position just opened is taken once in ten minutes, the desk's answer
 * counting against the account; the minute of a network address ends; and a copy is told by what the chain holds.
 */

/** What the share of strangers' work tells whoever it has no room for. */
const THE_SHARE = 'never deposited'

/**
 * Fills the share that strangers' work has together: top-ups of a client's position signed by keys that are not hers,
 * each refused in its trial, from fifty network addresses, thirty-six a minute. Returns once the share refuses one.
 */
async function fillTheShare(h: Harness, of: DeskClient): Promise<void> {
  for (let minute = 0; minute < 8; minute += 1) {
    for (let one = 0; one < 36; one += 1) {
      const caller = (minute * 36 + one) % 50
      const key = localAccount(
        `what it holds: a stranger's key ${String(caller)}, ${String(minute)}`,
      )
      const { body } = await h.topUpOf(of, USD_UNITS, { signer: key })
      const told = await h.world
        .during(h.api.addMargin(body, `203.0.113.${String(caller)}`), 200)
        .then(
          () => 'taken',
          (error: unknown) => (error instanceof TurnedAwayError ? error.message : 'refused'),
        )
      if (told.includes(THE_SHARE)) return
    }
    await h.world.chain.scheduler.advanceBy(61_000)
  }
  throw new Error("the strangers' share was never full")
}

/** A deposit with a permit that `signer` signs for `owner`'s wallet, as a front end sends it. */
async function permitOf(
  h: Harness,
  owner: PrivateKeyAccount,
  amount: bigint,
  nonce: bigint,
): Promise<{
  readonly body: unknown
  readonly deadline: bigint
  readonly signature: `0x${string}`
}> {
  const config = h.api.config()
  const deadline = h.deadline()
  const permit = {
    owner: owner.address,
    spender: config.contracts.vault,
    value: amount,
    nonce,
    deadline,
  }
  const signature = await owner.sign({ hash: hashPermit(config.domains.collateral, permit) })
  return {
    body: h.asJson({ owner: owner.address, amount, deadline, signature }),
    deadline,
    signature,
  }
}

describe("what an account holds at the desk, and the share of strangers' work", () => {
  const h = new Harness()
  let vic: DeskClient
  let liz: DeskClient

  beforeAll(async () => {
    await h.start()
    vic = await h.world.client('what it holds: vic, who took her own deposits out', 0n)
    liz = await h.world.client('what it holds: liz, who keeps 600 and no position', 0n)
    // Vic holds a position and takes 4,200 of her own deposits out; liz takes 4,400 out and holds no position.
    await h.opened(vic, '192.0.2.5', 4_000n)
    for (const [client, amount] of [
      [vic, 4_200n],
      [liz, 4_400n],
    ] as const) {
      const { body } = await h.withdrawalOf(client, amount * USD_UNITS)
      expect(await h.outcome(h.api.requestWithdraw(body, '192.0.2.5'))).toBe('taken')
    }
    await h.world.chain.scheduler.advanceBy(65_000)
    for (const client of [vic, liz]) {
      expect(await h.outcome(h.api.executeWithdraw({ trader: client.address }, '192.0.2.5'))).toBe(
        'taken',
      )
    }
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('refuses at no cost a deposit of a wallet that holds less than it names: after one read of a wallet the desk knows nothing of, and with none from then on', async () => {
    const nobody = localAccount('what it holds: a wallet made up for a deposit')
    const from = '198.51.100.10'
    const before = h.asked()
    const first = await permitOf(h, nobody, USD_UNITS, 0n)
    expect(await h.outcome(h.api.deposit(first.body, from))).toMatch(
      /^the wallet holds less than that, 0\.00 as the desk last read it/,
    )
    expect(h.asked()).toBe(before + 1)
    const second = await permitOf(h, nobody, 2n * USD_UNITS, 0n)
    expect(await h.noCost(() => h.api.deposit(second.body, from))).toMatch(
      /^the wallet holds less than that, 0\.00 as the desk last read it/,
    )
  })

  it("takes a newcomer's first deposit of the faucet's grant as her own work, not a stranger's", async () => {
    const { api } = h
    const newcomer = localAccount('what it holds: a newcomer who deposits her grant')
    expect(await h.outcome(api.faucet({ address: newcomer.address }, '192.0.2.11'))).toBe('taken')
    const strangers = api.nodeUse.strangers.used
    const { body } = await permitOf(h, newcomer, api.config().faucetAmount, 0n)
    expect(await h.outcome(api.deposit(body, '192.0.2.11'))).toBe('taken')
    expect(api.nodeUse.strangers.used).toBe(strangers)
  })

  it("leaves a client who holds a position her orders and her way out, one who holds collateral her way out, and a newcomer the faucet, while strangers' work holds its share full", async () => {
    const { api, world } = h
    await world.chain.scheduler.advanceBy(TEN_MINUTES)
    expect(
      (await world.during(api.account(vic.address, '192.0.2.5'), 500)).ownDeposits,
    ).toBeLessThan(1_000n * USD_UNITS)
    const lizs = await world.during(api.account(liz.address, '192.0.2.7'), 500)
    expect(lizs.free).toBeLessThan(1_000n * USD_UNITS)
    await fillTheShare(h, vic)
    // Vic holds a position: a sale that only reduces, a top-up, a withdrawal and a request to close are her own.
    const sale = await world.during(
      api.order(await h.orderOf(vic.account, { isBuy: false, reduceOnly: true }), '192.0.2.5'),
      3_000,
    )
    expect(sale.status, sale.status === 'rejected' ? sale.detail : '').toBe('filled')
    expect(
      await h.outcome(api.addMargin((await h.topUpOf(vic, USD_UNITS)).body, '192.0.2.5')),
    ).toBe('taken')
    expect(
      await h.outcome(
        api.requestWithdraw((await h.withdrawalOf(vic, USD_UNITS)).body, '192.0.2.5'),
      ),
    ).toBe('taken')
    expect(
      await h.outcome(api.requestClose(await h.closeRequestOf(vic, FX, true), '192.0.2.6')),
    ).toBe('taken')
    // Liz holds collateral under the least margin and no position: what gets her out is hers all the same.
    expect(
      await h.outcome(
        api.requestWithdraw((await h.withdrawalOf(liz, lizs.free)).body, '192.0.2.7'),
      ),
    ).toBe('taken')
    // A newcomer has the faucet's grant: its own hour bounds it.
    expect(
      await h.outcome(
        api.faucet({ address: localAccount('what it holds: a newcomer').address }, '192.0.2.8'),
      ),
    ).toBe('taken')
    // A stranger's work waits for the share, as it should.
    const stranger = localAccount('what it holds: another stranger')
    const { body } = await h.topUpOf(vic, USD_UNITS, { signer: stranger })
    expect(await h.turnedAway(() => api.addMargin(body, '198.51.100.9'))).toContain(THE_SHARE)
  })
})

describe('a request to close of a position just opened', () => {
  const h = new Harness()
  let pat: DeskClient

  beforeAll(async () => {
    await h.start()
    pat = await h.world.client('just opened: pat, who opens and asks to close', 20_000n)
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('takes one in a symbol in ten minutes of a position opened within them, holds the repeat at no cost while the account can still sell, and takes the first in another symbol', async () => {
    const { api, world } = h
    await h.opened(pat, '192.0.2.20', 1_000n)
    expect(
      await h.outcome(api.requestClose(await h.closeRequestOf(pat, FX, true), '192.0.2.20')),
    ).toBe('taken')
    // The desk answers it.
    await world.chain.scheduler.advanceBy(90_000)
    expect((await pat.position(FX)).size).toBe(0n)
    // She opens again and asks again at once: that waits, at no cost and from wherever it comes.
    await h.opened(pat, '192.0.2.20', 1_000n)
    expect(
      await h.noCost(async () =>
        api.requestClose(await h.closeRequestOf(pat, FX, true), '192.0.2.21'),
      ),
    ).toMatch(
      /^This account had a request to close taken at .+ of a position in this symbol that it had opened just before, and opened this one at .+: of a position opened within 10 minutes the desk takes one request to close in a symbol in that time\. The next in this symbol can be taken from /,
    )
    // A position she opened in another symbol within those minutes is no repeat: its first request to close is taken.
    // The review's ninth pass had a client who opened two symbols within ten minutes find no way out of the second
    // through the open API for ten minutes.
    await h.opened(pat, '192.0.2.20', 1n, INDEX)
    expect(
      await h.outcome(api.requestClose(await h.closeRequestOf(pat, INDEX, true), '192.0.2.20')),
    ).toBe('taken')
    // She sells by an order that only reduces meanwhile.
    const sale = await world.during(
      api.order(await h.orderOf(pat.account, { isBuy: false, reduceOnly: true }), '192.0.2.20'),
      3_000,
    )
    expect(sale.status, sale.status === 'rejected' ? sale.detail : '').toBe('filled')
    // Ten minutes after the first, a request to close of a position opened then is taken again.
    await world.chain.scheduler.advanceBy(TEN_MINUTES)
    await h.opened(pat, '192.0.2.20', 1_000n)
    expect(
      await h.outcome(api.requestClose(await h.closeRequestOf(pat, FX, true), '192.0.2.20')),
    ).toBe('taken')
  })
})

describe('the minute of a network address', () => {
  const h = new Harness()

  beforeAll(async () => {
    await h.start()
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('ends a minute after it began, however many refusals come from the address during it', async () => {
    const { api, world } = h
    const from = '198.51.100.40'
    const nobody = localAccount('the minute: nobody')
    let nonce = 7_000n
    const junk = async (): Promise<string> => {
      const request = {
        trader: nobody.address,
        amount: 0n,
        nonce: (nonce += 1n),
        deadline: h.deadline(),
      }
      const signature = await nobody.sign({
        hash: hashWithdraw(world.stack.domains.vault, request),
      })
      return api.requestWithdraw(JSON.parse(toJson({ request, signature })) as unknown, from).then(
        () => 'taken',
        (error: unknown) => (error as Error).message,
      )
    }
    const grant = (label: string): Promise<unknown> =>
      api.faucet({ address: localAccount(`the minute: a newcomer ${label}`).address }, from)
    for (let one = 0; one < 5; one += 1) {
      expect(await junk()).toBe('a withdrawal of nothing: the vault refuses it')
      await world.chain.scheduler.advanceBy(2_000)
    }
    // The minute has begun: a newcomer's grant from the address waits for it.
    expect(await h.turnedAway(() => grant('in the minute'))).toMatch(MINUTE_OF_THE_ADDRESS)
    // Refusals at no cost go on every ten seconds; none of them is counted while the minute lasts.
    for (let one = 0; one < 5; one += 1) {
      await world.chain.scheduler.advanceBy(10_000)
      await junk()
    }
    await world.chain.scheduler.advanceBy(11_000)
    expect(await h.outcome(grant('after the minute') as Promise<{ readonly status: string }>)).toBe(
      'taken',
    )
  })

  it('holds an order that opens of a client behind the address, and not her top-up, which protects her position', async () => {
    const { api, world } = h
    const from = '198.51.100.41'
    const ivy = await world.client(
      'the minute: ivy, who holds a position behind the address',
      20_000n,
    )
    await h.opened(ivy, '192.0.2.41', 1_000n)
    const nobody = localAccount('the minute: nobody, behind the same address')
    let nonce = 8_000n
    for (let one = 0; one < 5; one += 1) {
      const request = {
        trader: nobody.address,
        amount: 0n,
        nonce: (nonce += 1n),
        deadline: h.deadline(),
      }
      const signature = await nobody.sign({
        hash: hashWithdraw(world.stack.domains.vault, request),
      })
      await expect(
        api.requestWithdraw(JSON.parse(toJson({ request, signature })) as unknown, from),
      ).rejects.toThrow('a withdrawal of nothing: the vault refuses it')
    }
    // Her order that opens waits for the address's minute, at no cost: a Low that SECURITY.md states.
    const before = h.asked()
    expect(
      await api.order(await h.orderOf(ivy.account, { isBuy: true, size: 1_000n }), from),
    ).toMatchObject({
      reason: 'RATE_LIMIT',
      detail: expect.stringMatching(MINUTE_OF_THE_ADDRESS) as string,
    })
    expect(h.asked()).toBe(before)
    // Her top-up from the same address is taken: the review's ninth pass had refusals at no cost of somebody with no
    // account hold every top-up behind a shared address.
    expect(await h.outcome(api.addMargin((await h.topUpOf(ivy, USD_UNITS)).body, from))).toBe(
      'taken',
    )
    // And so is her order that only reduces, as before.
    const sale = await world.during(
      api.order(await h.orderOf(ivy.account, { isBuy: false, size: 500n, reduceOnly: true }), from),
      3_000,
    )
    expect(sale.status, sale.status === 'rejected' ? sale.detail : '').toBe('filled')
  })
})

describe('a copy of what a client sent to the contracts herself', () => {
  const h = new Harness()
  let ada: DeskClient

  beforeAll(async () => {
    await h.start()
    ada = await h.world.client('a copy: ada, who sends to the contracts herself', 20_000n)
    await h.opened(ada, '192.0.2.30', 1_000n)
    await h.world.during(h.api.account(ada.address, '192.0.2.30'), 500)
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('tells a copy of her deposit by what the chain holds of her permits, and holds nothing of hers for it', async () => {
    const { api, world } = h
    const funded = await world.during(
      world.operator.fundTeamAccount(ada.address, 10n * USD_UNITS),
      1_500,
    )
    expect(funded.status).toBe('success')
    const nonce = await world.stack.reader.permitNonce(ada.address)
    const { body, deadline, signature } = await permitOf(h, ada.account, USD_UNITS, nonce)
    // She deposits on the vault herself: the open API knows nothing of it.
    expect(
      await h.direct(
        world.stack.calls.depositWithPermit(ada.address, USD_UNITS, deadline, signature),
      ),
    ).toBe('success')
    const hers = h.countOf('trader', ada.address)
    // Somebody sends the same deposit through the desk, five times, from one network address.
    for (let one = 0; one < 5; one += 1) {
      await h.outcome(api.deposit(body, '198.51.100.31'))
    }
    expect(h.countOf('trader', ada.address)).toBe(hers)
    // Her own work is not held: her sale is taken at once from her own network address.
    const sale = await world.during(
      api.order(await h.orderOf(ada.account, { isBuy: false, reduceOnly: true }), '192.0.2.30'),
      3_000,
    )
    expect(sale.status, sale.status === 'rejected' ? sale.detail : '').toBe('filled')
  })

  it('tells a copy of a registration of a session key she registered on the contract herself, and holds nothing of hers for it', async () => {
    const { api, world } = h
    const session = {
      trader: ada.address,
      key: localAccount('a copy: a key that ada registers herself').address,
      validUntil: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 3_600),
      maxNotionalPerOrder: 10n ** 12n,
    }
    const signature = await ada.account.sign({
      hash: hashSession(world.stack.domains.settlement, session),
    })
    expect(await h.direct(world.stack.calls.registerSession(session, signature))).toBe('success')
    const hers = h.countOf('trader', ada.address)
    for (let one = 0; one < 5; one += 1) {
      await h.outcome(
        api.session(h.asJson({ session, signature }), `198.51.100.${String(32 + (one % 2))}`),
      )
    }
    expect(h.countOf('trader', ada.address)).toBe(hers)
    // She is not held: her top-up is taken.
    expect(
      await h.outcome(api.addMargin((await h.topUpOf(ada, USD_UNITS)).body, '192.0.2.30')),
    ).not.toMatch(MINUTE_OF_THE_TRADER)
  })
})
