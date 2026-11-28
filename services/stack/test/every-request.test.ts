import { localAccount } from '@desk/localchain'
import { USD_UNITS } from '@desk/params'
import { hashPermit, hashSession, hashSessionRevoke } from '@desk/sdk'
import { type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type DeskClient } from '../src/index.ts'
import {
  FX,
  Harness,
  INDEX,
  MINUTE_OF_THE_ADDRESS,
  MINUTE_OF_THE_TRADER,
  TEN_MINUTES,
} from './harness.ts'

/**
 * The owner's rule after the seventh pass of the independent review, held against every kind of request in the table
 * of `SECURITY.md`. Every request that has the desk ask its node counts against the account that signed it and the
 * network address it came from, whatever comes of it: nothing of an allowance is given back when its trial is refused
 * or nothing is sent. A request that its trial refuses is a refusal of both, and five within a minute hold every kind
 * of request of either for a minute, what gets a client out included. What gets a client out keeps its part of the
 * budget and its turns, and is held by the limits of an account and of a network address all the same. A request of
 * nothing, and one that the desk's own record shows the contracts would refuse, is refused at no cost. Each kind is
 * sent here by a stranger, sent again, refused in its trial, and sent from a network address that is turned away.
 */
describe('what is kept, and a look at an account', () => {
  const h = new Harness()
  let ann: DeskClient

  beforeAll(async () => {
    await h.start()
    ann = await h.world.client('every request: ann, who is looked at')
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('answers what is kept to anybody, from a network address that is turned away as well, asking the node nothing', async () => {
    const { api } = h
    api.turnAway(['203.0.113.1'])
    await api.status()
    const before = h.asked()
    for (let one = 0; one < 5; one += 1) {
      api.config()
      await api.symbols()
      await api.status()
      await api.quotes({ symbolId: FX })
      await api.account(localAccount(`every request: nobody ${one}`).address, '203.0.113.1')
    }
    expect(h.asked()).toBe(before)
  })

  it('reads an account once after it changes, whoever looks, against the network address of whoever caused the read', async () => {
    const { api, world } = h
    const from = '198.51.100.2'
    // The desk read her account when the chain showed her deposit. However old that is, a look reads nothing.
    await world.chain.scheduler.advanceBy(TEN_MINUTES)
    const quiet = h.asked()
    await api.account(ann.address, from)
    expect(h.asked()).toBe(quiet)
    // A top-up of hers changes it: the next look reads it again, once, against the network address that looked.
    const opened = await world.during(
      api.order(await h.orderOf(ann.account, { isBuy: true }), '192.0.2.2'),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    const hers = h.countOf('trader', ann.address)
    await world.during(api.account(ann.address, from), 500)
    const once = h.countOf('caller', from)
    expect(once).toBeGreaterThan(0)
    // Looked at again, by anybody: what is kept is shown, and nothing is read.
    const asked = h.asked()
    await api.account(ann.address, from)
    await api.account(ann.address, '198.51.100.3')
    expect(h.asked()).toBe(asked)
    expect(h.countOf('caller', from)).toBe(once)
    // Nothing of ann's own is counted for what others looked at.
    expect(h.countOf('trader', ann.address)).toBe(hers)
  })

  it('shows a network address that is turned away what is kept of an account that changed, and reads nothing for it', async () => {
    const { api, world } = h
    const away = '203.0.113.4'
    api.turnAway([away])
    // Something changes the account: a deposit, which the desk hears of.
    const funded = await world.during(world.operator.fundTeamAccount(ann.address, USD_UNITS), 1_500)
    expect(funded.status).toBe('success')
    expect((await world.during(ann.deposit(USD_UNITS), 1_500)).status).toBe('success')
    await world.during(world.stack.engine.lookForExits(), 0)
    const before = h.asked()
    const shown = await api.account(ann.address, away)
    expect(h.asked()).toBe(before)
    // From an address that is not turned away a look shows what is kept as well while it is younger than a read is kept
    // for: what changed the account was sent to the vault without the desk, as often as its owner likes. The review's
    // ninth pass had twenty-four accounts do so every two seconds, and four addresses that looked at them hold the desk
    // at 555. Once what is kept is that old, the look reads it again.
    const looker = '198.51.100.5'
    expect((await world.during(api.account(ann.address, looker), 500)).free).toBe(shown.free)
    expect(h.countOf('caller', looker)).toBe(0)
    await world.chain.scheduler.advanceBy(5 * 60_000)
    await world.during(api.account(ann.address, looker), 500)
    expect(h.countOf('caller', looker)).toBeGreaterThan(0)
    expect((await api.account(ann.address)).free).toBe(shown.free + USD_UNITS)
  })

  it('reads at the next look an account that work the desk took changed', async () => {
    const { api, world } = h
    const looker = '198.51.100.6'
    await world.during(api.account(ann.address, looker), 500)
    const counted = h.countOf('caller', looker)
    // A withdrawal through the desk, the account's own work: the next look reads the account again.
    expect(
      await h.outcome(
        api.requestWithdraw((await h.withdrawalOf(ann, USD_UNITS)).body, '198.51.100.7'),
      ),
    ).toBe('taken')
    await world.during(api.account(ann.address, looker), 500)
    expect(h.countOf('caller', looker)).toBeGreaterThan(counted)
  })
})

describe('an order', () => {
  const h = new Harness()
  let bea: DeskClient
  let cal: DeskClient

  beforeAll(async () => {
    await h.start()
    bea = await h.world.client('every request: bea, who trades', 20_000n)
    cal = await h.world.client('every request: cal, behind a turned-away address', 20_000n)
    await h.opened(bea, '192.0.2.10')
    await h.opened(cal, '192.0.2.10')
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('refuses at no cost, from a stranger, an order that neither its trader nor a session key the desk knows signed', async () => {
    const stranger = localAccount('every request: a stranger who signs for bea')
    const hers = h.countOf('trader', bea.address)
    await h.noCost(async () =>
      h.api.order(await h.orderOf(bea.account, { isBuy: true, signer: stranger }), '198.51.100.10'),
    )
    expect(h.countOf('trader', bea.address)).toBe(hers)
  })

  it('refuses at no cost an order sent again once it was worked, against the address it came from, before anything of its account is taken', async () => {
    const sale = await h.orderOf(bea.account, { isBuy: false, reduceOnly: true })
    const filled = await h.world.during(h.api.order(sale, '192.0.2.10'), 3_000)
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    const hers = h.countOf('trader', bea.address)
    const before = h.asked()
    // Twenty-four copies at once, from five network addresses.
    const copies = await Promise.all(
      Array.from({ length: 24 }, async (_, one) =>
        h.api.order(sale, `198.51.100.${String(20 + (one % 5))}`),
      ),
    )
    expect(copies.every((one) => one.status === 'rejected' && one.reason === 'ORDER_USED')).toBe(
      true,
    )
    expect(h.asked()).toBe(before)
    expect(h.countOf('trader', bea.address)).toBe(hers)
    // The copies' addresses are in their minute. Hers is not, and her next sale is taken at once.
    // The copies' addresses are in their minute; a copy of a client's way out is not held by it, and is refused as used,
    // at no cost, all the same.
    expect(await h.api.order(sale, '198.51.100.20')).toMatchObject({ reason: 'ORDER_USED' })
    const next = await h.world.during(
      h.api.order(await h.orderOf(bea.account, { isBuy: false, reduceOnly: true }), '192.0.2.10'),
      3_000,
    )
    expect(next.status, next.status === 'rejected' ? next.detail : '').toBe('filled')
  })

  it('counts an order that the engine refuses after asking the node against its trader and its address, and holds both for a minute after five, what only reduces and what gets out included', async () => {
    const from = '192.0.2.11'
    const elsewhere = '192.0.2.12'
    const hers = h.countOf('trader', bea.address)
    const theirs = h.countOf('caller', from)
    for (let one = 0; one < 5; one += 1) {
      // A purchase half a percent under the ask, inside the band: the engine works it, and the market does not come
      // there. One beyond the band would be refused from what is kept, at no cost.
      const far = await h.world.during(
        h.api.order(await h.orderOf(bea.account, { isBuy: true, worstBps: 9_950n }), from),
        1_000,
      )
      expect(far).toMatchObject({ status: 'rejected', reason: 'PRICE_MOVED' })
    }
    expect(h.countOf('trader', bea.address)).toBeGreaterThan(hers)
    expect(h.countOf('caller', from)).toBeGreaterThan(theirs)
    // From another network address, her sale and her withdrawal wait for the minute, at no cost.
    const before = h.asked()
    expect(
      await h.api.order(
        await h.orderOf(bea.account, { isBuy: false, reduceOnly: true }),
        elsewhere,
      ),
    ).toMatchObject({
      reason: 'RATE_LIMIT',
      detail: expect.stringMatching(MINUTE_OF_THE_TRADER) as string,
    })
    const { body } = await h.withdrawalOf(bea, USD_UNITS)
    expect(await h.turnedAway(() => h.api.requestWithdraw(body, elsewhere))).toMatch(
      MINUTE_OF_THE_TRADER,
    )
    expect(h.asked()).toBe(before)
    // A minute later both are taken.
    await h.world.chain.scheduler.advanceBy(61_000)
    const sale = await h.world.during(
      h.api.order(await h.orderOf(bea.account, { isBuy: false, reduceOnly: true }), elsewhere),
      3_000,
    )
    expect(sale.status, sale.status === 'rejected' ? sale.detail : '').toBe('filled')
    expect(await h.outcome(h.api.requestWithdraw(body, elsewhere))).toBe('taken')
  })

  it('takes from a network address that is turned away no order that opens, and an order that only reduces of an account that is not, within its tenth', async () => {
    const away = '203.0.113.13'
    h.api.turnAway([away])
    const before = h.asked()
    expect(await h.api.order(await h.orderOf(cal.account, { isBuy: true }), away)).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
    })
    expect(h.asked()).toBe(before)
    const sale = await h.world.during(
      h.api.order(await h.orderOf(cal.account, { isBuy: false, reduceOnly: true }), away),
      3_000,
    )
    expect(sale.status, sale.status === 'rejected' ? sale.detail : '').toBe('filled')
  })
})

describe('the faucet, a deposit, a session key and its retirement', () => {
  const h = new Harness()
  let dee: DeskClient

  beforeAll(async () => {
    await h.start()
    dee = await h.world.client('every request: dee, who registers keys', 20_000n)
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('gives the faucet to anybody as a stranger, refuses at no cost a wallet it knows had its grant, keeps the place of the hour of a grant refused after a read of the chain, and gives nothing to a turned-away address', async () => {
    const { api, world } = h
    const from = '198.51.100.30'
    const newcomer = localAccount('every request: a newcomer').address
    expect(await h.outcome(api.faucet({ address: newcomer }, from))).toBe('taken')
    const { lastHour } = api.faucetView()
    // Sent again, from anywhere, for the wallet it paid: refused at no cost, and no place of the hour is taken. The review's
    // ninth pass had ten network addresses take all thirty grants of an hour by asking for such a wallet again and again.
    await world.chain.scheduler.advanceBy(31_000)
    expect(await h.noCost(() => api.faucet({ address: newcomer }, '198.51.100.33'))).toMatch(
      /^this address has had its test collateral/,
    )
    expect(api.faucetView().lastHour).toBe(lastHour)
    // A wallet that had its grant some other way is refused after a read of the chain, and the hour keeps that place.
    // Asked for again, it is refused at no cost.
    const elsewhere = localAccount('every request: granted without the desk').address
    await world.during(
      world.stack.relayer.faucet(elsewhere).then((sent) => sent.wait()),
      3_000,
    )
    await world.chain.scheduler.advanceBy(11_000)
    expect(await h.outcome(api.faucet({ address: elsewhere }, '198.51.100.34'))).toMatch(
      /^this address has had its test collateral/,
    )
    expect(api.faucetView().lastHour).toBe(lastHour + 1)
    expect(await h.noCost(() => api.faucet({ address: elsewhere }, '198.51.100.35'))).toMatch(
      /^this address has had its test collateral/,
    )
    expect(api.faucetView().lastHour).toBe(lastHour + 1)
    const away = '203.0.113.31'
    api.turnAway([away])
    await h.noCost(() =>
      api.faucet({ address: localAccount('every request: another newcomer').address }, away),
    )
  })

  it('refuses at no cost a deposit of nothing and one of more than the wallet holds, and counts one whose permit its owner did not sign, or signed before, against its sender alone', async () => {
    const { api, world } = h
    const from = '198.51.100.32'
    const funded = await world.during(
      world.operator.fundTeamAccount(dee.address, 2n * USD_UNITS),
      1_500,
    )
    expect(funded.status).toBe('success')
    // Read after the read of before is old: what the desk knows now holds the wallet's 2.00.
    await world.chain.scheduler.advanceBy(TEN_MINUTES)
    expect((await world.during(api.account(dee.address, from), 500)).wallet).toBe(2n * USD_UNITS)
    const config = api.config()
    const deadline = h.deadline()
    const permitOf = async (amount: bigint, signer: PrivateKeyAccount): Promise<unknown> => {
      const permit = {
        owner: dee.address,
        spender: config.contracts.vault,
        value: amount,
        nonce: await world.stack.reader.permitNonce(dee.address),
        deadline,
      }
      const signature = await signer.sign({ hash: hashPermit(config.domains.collateral, permit) })
      return h.asJson({ owner: dee.address, amount, deadline, signature })
    }
    expect(await h.noCost(async () => api.deposit(await permitOf(0n, dee.account), from))).toBe(
      'a deposit of nothing: the vault refuses it',
    )
    expect(
      await h.noCost(async () => api.deposit(await permitOf(3n * USD_UNITS, dee.account), from)),
    ).toMatch(/^the wallet holds less than that, 2\.00 as the desk last read it/)
    // A permit that somebody else signed is a stranger's: its trial is refused, and it counts against the address it
    // came from, not against dee.
    const stranger = '198.51.100.33'
    const hers = h.countOf('trader', dee.address)
    const theirs = h.countOf('caller', stranger)
    expect(
      await h.outcome(
        api.deposit(await permitOf(USD_UNITS, localAccount('every request: not dee')), stranger),
      ),
    ).toMatch(/would revert/)
    expect(h.countOf('caller', stranger)).toBeGreaterThan(theirs)
    expect(h.countOf('trader', dee.address)).toBe(hers)
    // Sent again, it is a copy of a deposit the desk relayed: refused at no cost, as a refusal of whoever sent it.
    const own = await permitOf(USD_UNITS, dee.account)
    expect(await h.outcome(api.deposit(own, from))).toBe('taken')
    expect(await h.noCost(() => api.deposit(own, '198.51.100.34'))).toBe(
      'this request was taken already: a request is taken once, sign a new one',
    )
    // From a network address that is turned away, no deposit, at no cost.
    const away = '203.0.113.35'
    api.turnAway([away])
    await h.noCost(async () => api.deposit(await permitOf(USD_UNITS, dee.account), away))
  })

  it('refuses at no cost a session key of the zero address, one whose time is over, one it knows, and any from a turned-away address', async () => {
    const { api, world } = h
    const from = '198.51.100.36'
    const now = BigInt(Math.floor(world.chain.scheduler.now() / 1_000))
    const sessionOf = async (key: Hex, validUntil: bigint): Promise<unknown> => {
      const session = { trader: dee.address, key, validUntil, maxNotionalPerOrder: 10n ** 12n }
      const signature = await dee.account.sign({
        hash: hashSession(world.stack.domains.settlement, session),
      })
      return h.asJson({ session, signature })
    }
    const key = localAccount('every request: a key of dee').address
    expect(
      await h.noCost(async () =>
        api.session(
          await sessionOf('0x0000000000000000000000000000000000000000', now + 3_600n),
          from,
        ),
      ),
    ).toBe('the zero address is no session key: the contract refuses it')
    expect(await h.noCost(async () => api.session(await sessionOf(key, now - 1n), from))).toBe(
      "the session key's time is over before it would be registered: the contract refuses it",
    )
    const body = await sessionOf(key, now + 3_600n)
    expect(await h.outcome(api.session(body, from))).toBe('taken')
    // Sent again by anybody: refused at no cost, against whoever sent it.
    expect(await h.noCost(() => api.session(body, '198.51.100.37'))).toMatch(
      /^this session key was registered already/,
    )
    const away = '203.0.113.38'
    api.turnAway([away])
    await h.noCost(async () =>
      api.session(
        await sessionOf(localAccount('every request: another key').address, now + 3_600n),
        away,
      ),
    )
  })

  it('counts a registration that its wallet did not sign against its sender alone, whose trial the contract refuses', async () => {
    const { api, world } = h
    const from = '198.51.100.39'
    const session = {
      trader: dee.address,
      key: localAccount('every request: a key that dee never signed for').address,
      validUntil: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 3_600),
      maxNotionalPerOrder: 10n ** 12n,
    }
    const signature = await localAccount('every request: not dee either').sign({
      hash: hashSession(world.stack.domains.settlement, session),
    })
    const hers = h.countOf('trader', dee.address)
    const theirs = h.countOf('caller', from)
    expect(await h.outcome(api.session(h.asJson({ session, signature }), from))).toMatch(
      /would revert/,
    )
    expect(h.countOf('caller', from)).toBeGreaterThan(theirs)
    expect(h.countOf('trader', dee.address)).toBe(hers)
  })

  it('counts a retirement that nobody of the account signed against its sender, takes a live key retired from a turned-away address within its tenth, and refuses one sent again at no cost', async () => {
    const { api, world } = h
    const key = localAccount('every request: a key dee retires')
    const started = await world.during(dee.startSession(key, 10n ** 12n), 3_000)
    expect(started.status).toBe('success')
    const revocation = { trader: dee.address, key: key.address }
    const forged = await localAccount('every request: a forger').sign({
      hash: hashSessionRevoke(world.stack.domains.settlement, revocation),
    })
    const stranger = '198.51.100.40'
    const theirs = h.countOf('caller', stranger)
    const hers = h.countOf('trader', dee.address)
    expect(
      await h.outcome(api.revokeSession(h.asJson({ revocation, signature: forged }), stranger)),
    ).toMatch(/would revert/)
    expect(h.countOf('caller', stranger)).toBeGreaterThan(theirs)
    expect(h.countOf('trader', dee.address)).toBe(hers)
    // The key signs it, from a network address that is turned away: dee is not, so it is taken.
    const away = '203.0.113.41'
    api.turnAway([away])
    const signature = await key.sign({
      hash: hashSessionRevoke(world.stack.domains.settlement, revocation),
    })
    const body = h.asJson({ revocation, signature })
    expect(await h.outcome(api.revokeSession(body, away))).toBe('taken')
    expect(await h.noCost(() => api.revokeSession(body, '198.51.100.42'))).toBe(
      'this session key was retired already: a retirement is taken once',
    )
  })
})

describe('a margin top-up', () => {
  const h = new Harness()
  let eve: DeskClient
  let fay: DeskClient

  beforeAll(async () => {
    await h.start()
    eve = await h.world.client('every request: eve, who tops up', 20_000n)
    fay = await h.world.client('every request: fay, who is turned away', 20_000n)
    await h.opened(eve, '192.0.2.50')
    await h.opened(fay, '192.0.2.50')
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('refuses at no cost a top-up below 1.00, one of more than is free, one of a position not held, and one sent again', async () => {
    const { api, world } = h
    const from = '198.51.100.50'
    // Read now: what follows is judged by what the desk knows of the account at this moment.
    await world.chain.scheduler.advanceBy(TEN_MINUTES)
    const facts = await world.during(api.account(eve.address, from), 500)
    expect(
      await h.noCost(async () => api.addMargin((await h.topUpOf(eve, USD_UNITS / 2n)).body, from)),
    ).toMatch(/1\.00/)
    expect(
      await h.noCost(async () => api.addMargin((await h.topUpOf(eve, facts.free + 1n)).body, from)),
    ).toMatch(/^the account holds less than that free/)
    expect(
      await h.noCost(async () =>
        api.addMargin((await h.topUpOf(eve, USD_UNITS, { symbolId: INDEX })).body, from),
      ),
    ).toBe(
      'there is no position in this symbol, as the desk last read the account, so the contract would refuse the top-up',
    )
    const { body } = await h.topUpOf(eve, USD_UNITS)
    expect(await h.outcome(api.addMargin(body, '198.51.100.51'))).toBe('taken')
    expect(await h.noCost(() => api.addMargin(body, '198.51.100.52'))).toBe(
      'this request was taken already: a request is taken once, sign a new one',
    )
  })

  it('counts a top-up that a stranger signed against its sender alone', async () => {
    const from = '198.51.100.53'
    const hers = h.countOf('trader', eve.address)
    const theirs = h.countOf('caller', from)
    const { body } = await h.topUpOf(eve, USD_UNITS, {
      signer: localAccount('every request: not eve'),
    })
    expect(await h.outcome(h.api.addMargin(body, from))).toMatch(/would revert/)
    expect(h.countOf('caller', from)).toBeGreaterThan(theirs)
    expect(h.countOf('trader', eve.address)).toBe(hers)
  })

  it('counts a top-up whose trial the contract refuses against the account and the address, keeps its place of the ten, and holds both for a minute after five', async () => {
    const { api, world } = h
    await world.chain.scheduler.advanceBy(TEN_MINUTES + 60_000)
    const from = '198.51.100.54'
    const hers = h.countOf('trader', eve.address)
    const theirs = h.countOf('caller', from)
    // Five top-ups signed by a key that eve retired on the contract herself: each is refused in its trial.
    const key = await h.retiredKeyOf(eve, 'every request: a key that eve retired herself')
    for (let one = 0; one < 5; one += 1) {
      const { body } = await h.topUpOf(eve, USD_UNITS, { signer: key })
      expect(await h.outcome(api.addMargin(body, from))).toMatch(/would revert/)
    }
    expect(h.countOf('trader', eve.address)).toBeGreaterThan(hers)
    expect(h.countOf('caller', from)).toBeGreaterThan(theirs)
    // The minute holds every kind of her request now, from anywhere, what gets her out included, at no cost.
    const elsewhere = '198.51.100.55'
    const before = h.asked()
    expect(
      await h.turnedAway(async () =>
        api.addMargin((await h.topUpOf(eve, USD_UNITS)).body, elsewhere),
      ),
    ).toMatch(MINUTE_OF_THE_TRADER)
    expect(
      await h.turnedAway(async () =>
        api.requestClose(await h.closeRequestOf(eve, FX, true), elsewhere),
      ),
    ).toMatch(MINUTE_OF_THE_TRADER)
    expect(h.asked()).toBe(before)
    // After the minute five more are taken, and no sixth: the five refused kept their places of the ten.
    await world.chain.scheduler.advanceBy(61_000)
    const outcomes: string[] = []
    for (let one = 0; one < 6; one += 1) {
      outcomes.push(
        await h.outcome(api.addMargin((await h.topUpOf(eve, USD_UNITS)).body, elsewhere)),
      )
    }
    expect(outcomes.slice(0, 5)).toEqual(['taken', 'taken', 'taken', 'taken', 'taken'])
    expect(outcomes[5]).toMatch(/^This account has had the 10 margin top-ups that the desk relays/)
  })

  it('counts a copy of a top-up that its account sent to the contract itself against its sender alone, and nothing of the account', async () => {
    const { api, world } = h
    await world.chain.scheduler.advanceBy(TEN_MINUTES + 60_000)
    const from = '198.51.100.58'
    const hers = h.countOf('trader', eve.address)
    const theirs = h.countOf('caller', from)
    // Five top-ups that eve sent to the contract herself, sent again through the desk by somebody else: each is refused
    // in its trial as used.
    for (let one = 0; one < 5; one += 1) {
      const { body, direct } = await h.topUpOf(eve, USD_UNITS)
      expect(await h.direct(direct)).toBe('success')
      expect(await h.outcome(api.addMargin(body, from))).toMatch(/would revert/)
    }
    // They are five refusals of the address they came from, and nothing of eve's: not her share, not her ten, not her
    // minute.
    expect(h.countOf('caller', from)).toBeGreaterThan(theirs)
    expect(h.countOf('trader', eve.address)).toBe(hers)
    // Her own top-up from that address is taken all the same: it protects her position, and the address's minute holds
    // nothing that an account that holds a position signs to protect it. The review's ninth pass had somebody with no
    // account behind a shared address hold every top-up behind it so.
    expect(await h.outcome(api.addMargin((await h.topUpOf(eve, USD_UNITS)).body, from))).toBe(
      'taken',
    )
    // Her ten are whole but for that one: nine more are taken from anywhere, and no tenth.
    const outcomes: string[] = []
    for (let one = 0; one < 10; one += 1) {
      outcomes.push(
        await h.outcome(api.addMargin((await h.topUpOf(eve, USD_UNITS)).body, '198.51.100.59')),
      )
    }
    expect(outcomes.slice(0, 9)).toEqual(Array.from({ length: 9 }, () => 'taken'))
    expect(outcomes[9]).toMatch(/^This account has had the 10 margin top-ups that the desk relays/)
  })

  it('takes a top-up from a turned-away network address of an account that is not, and none of an account that is', async () => {
    const { api, world } = h
    await world.chain.scheduler.advanceBy(TEN_MINUTES)
    const away = '203.0.113.56'
    api.turnAway([away, fay.address])
    expect(await h.outcome(api.addMargin((await h.topUpOf(eve, USD_UNITS)).body, away))).toBe(
      'taken',
    )
    await h.noCost(async () =>
      api.addMargin((await h.topUpOf(fay, USD_UNITS)).body, '198.51.100.57'),
    )
  })
})

describe('a request to close, and the taking back of one', () => {
  const h = new Harness()
  let gil: DeskClient
  let hal: DeskClient
  let ivy: DeskClient
  let jay: DeskClient

  beforeAll(async () => {
    await h.start()
    gil = await h.world.client('every request: gil, who asks to close', 20_000n)
    hal = await h.world.client('every request: hal, behind a turned-away address', 20_000n)
    ivy = await h.world.client('every request: ivy, behind it as well', 20_000n)
    jay = await h.world.client('every request: jay, whose request is sent again', 20_000n)
    for (const client of [gil, hal, ivy, jay]) await h.opened(client, '192.0.2.60')
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('refuses at no cost a request to close where nothing is held, the taking back of one where none stands, and one sent again', async () => {
    const { api, world } = h
    const from = '198.51.100.60'
    await world.during(api.account(gil.address, from), 500)
    expect(
      await h.noCost(async () => api.requestClose(await h.closeRequestOf(gil, INDEX, true), from)),
    ).toBe('there is no position in this symbol, as the desk last read the account')
    expect(
      await h.noCost(async () => api.requestClose(await h.closeRequestOf(gil, FX, false), from)),
    ).toBe('no request to close stands for this position, as the desk last read the account')
    const body = await h.closeRequestOf(jay, FX, true)
    expect(await h.outcome(api.requestClose(body, '198.51.100.66'))).toBe('taken')
    expect(await h.noCost(() => api.requestClose(body, '198.51.100.67'))).toBe(
      'this request was taken already: a request is taken once, sign a new one',
    )
  })

  it('counts a request to close that a stranger signed against its sender alone, and nothing of the account', async () => {
    const from = '198.51.100.61'
    const his = h.countOf('trader', gil.address)
    const theirs = h.countOf('caller', from)
    const body = await h.closeRequestOf(gil, FX, true, localAccount('every request: not gil'))
    expect(await h.outcome(h.api.requestClose(body, from))).toMatch(/would revert/)
    expect(h.countOf('caller', from)).toBeGreaterThan(theirs)
    expect(h.countOf('trader', gil.address)).toBe(his)
  })

  it('counts a request to close whose trial the contract refuses against the account and the address, and takes nothing of the four of what gets anybody out', async () => {
    const { api, world } = h
    const from = '198.51.100.62'
    // Gil retires his session key on the contract himself: the desk knows the key as live for a while yet.
    const key = localAccount('every request: a key of gil')
    expect((await world.during(gil.startSession(key, 10n ** 12n), 3_000)).status).toBe('success')
    const revocation = { trader: gil.address, key: key.address }
    const signature = await key.sign({
      hash: hashSessionRevoke(world.stack.domains.settlement, revocation),
    })
    expect(await h.direct(world.stack.calls.revokeSessionFor(revocation, signature))).toBe(
      'success',
    )
    const his = h.countOf('trader', gil.address)
    const theirs = h.countOf('caller', from)
    expect(
      await h.outcome(api.requestClose(await h.closeRequestOf(gil, FX, true, key), from)),
    ).toMatch(/would revert/)
    expect(h.countOf('trader', gil.address)).toBeGreaterThan(his)
    expect(h.countOf('caller', from)).toBeGreaterThan(theirs)
    // A request to close of an account that holds something is its own way out, held by its own ten and not by the four of
    // what gets anybody out from the address: four withdrawals are taken from it after the refused one, and no fifth.
    // The review's ninth pass had four withdrawals of one account hold everybody's requests to close behind a shared
    // address for ten minutes.
    const outcomes: string[] = []
    for (let one = 0; one < 5; one += 1) {
      outcomes.push(
        await h.outcome(api.requestWithdraw((await h.withdrawalOf(gil, USD_UNITS)).body, from)),
      )
    }
    expect(outcomes.slice(0, 4)).toEqual(['taken', 'taken', 'taken', 'taken'])
    expect(outcomes[4]).toMatch(
      /^The network address this came from has had 4 requests to close, withdrawals and payments of withdrawals/,
    )
  })

  it('takes one request to close in ten minutes from a network address that is turned away, whatever accounts it names', async () => {
    const { api } = h
    const away = '203.0.113.64'
    api.turnAway([away])
    expect(await h.outcome(api.requestClose(await h.closeRequestOf(hal, FX, true), away))).toBe(
      'taken',
    )
    expect(
      await h.noCost(async () => api.requestClose(await h.closeRequestOf(ivy, FX, true), away)),
    ).toMatch(
      /^The network address this came from is turned away, and has had what such an address may have of requests to close, withdrawals and payments of withdrawals in 10 minutes, one, whatever accounts they name\./,
    )
    // From an address of her own, ivy's is taken.
    expect(
      await h.outcome(api.requestClose(await h.closeRequestOf(ivy, FX, true), '198.51.100.65')),
    ).toBe('taken')
  })
})

describe('a withdrawal, and its payment', () => {
  const h = new Harness()
  let jon: DeskClient
  let kai: DeskClient
  let lea: DeskClient
  let max: DeskClient
  let sam: DeskClient

  beforeAll(async () => {
    await h.start()
    jon = await h.world.client('every request: jon, who withdraws', 20_000n)
    kai = await h.world.client('every request: kai, whose payment is asked for', 20_000n)
    lea = await h.world.client('every request: lea, behind a turned-away address')
    max = await h.world.client('every request: max, behind it as well')
    sam = await h.world.client('every request: sam, with nothing free')
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('refuses at no cost a withdrawal of nothing, one that its account did not sign, one sent again, and one of an account with nothing free', async () => {
    const { api, world } = h
    const from = '198.51.100.70'
    await world.during(api.account(jon.address, from), 500)
    expect(
      await h.noCost(async () => api.requestWithdraw((await h.withdrawalOf(jon, 0n)).body, from)),
    ).toBe('a withdrawal of nothing: the vault refuses it')
    expect(
      await h.noCost(async () =>
        api.requestWithdraw(
          (await h.withdrawalOf(jon, USD_UNITS, localAccount('every request: not jon'))).body,
          from,
        ),
      ),
    ).toMatch(/^the signature is not of this account's own key, so the vault would refuse it/)
    const { body } = await h.withdrawalOf(jon, USD_UNITS)
    expect(await h.outcome(api.requestWithdraw(body, '198.51.100.71'))).toBe('taken')
    expect(await h.noCost(() => api.requestWithdraw(body, '198.51.100.72'))).toBe(
      'this request was taken already: a request is taken once, sign a new one',
    )
    // An account whose free collateral is all in a position's margin.
    const at = '198.51.100.73'
    await h.opened(sam, at, 1_000n)
    const left = await world.during(api.account(sam.address, at), 500)
    expect(await h.outcome(api.addMargin((await h.topUpOf(sam, left.free)).body, at))).toBe('taken')
    expect((await world.during(api.account(sam.address, at), 500)).free).toBe(0n)
    expect(
      await h.noCost(async () =>
        api.requestWithdraw((await h.withdrawalOf(sam, USD_UNITS)).body, '198.51.100.74'),
      ),
    ).toMatch(
      /^nothing of this account is free, as the desk last read the account, so the vault would pay nothing/,
    )
  })

  it('counts a copy of a withdrawal that its account sent to the vault itself against its sender alone: its place of the four is kept, and nothing of the account is taken', async () => {
    const { api } = h
    await h.world.chain.scheduler.advanceBy(TEN_MINUTES + 60_000)
    const from = '198.51.100.75'
    const { body, direct } = await h.withdrawalOf(jon, USD_UNITS)
    expect(await h.direct(direct)).toBe('success')
    const his = h.countOf('trader', jon.address)
    const theirs = h.countOf('caller', from)
    expect(await h.outcome(api.requestWithdraw(body, from))).toMatch(/would revert/)
    expect(h.countOf('caller', from)).toBeGreaterThan(theirs)
    expect(h.countOf('trader', jon.address)).toBe(his)
    // Sent once more, the desk knows it as taken.
    expect(await h.noCost(() => api.requestWithdraw(body, '198.51.100.83'))).toBe(
      'this request was taken already: a request is taken once, sign a new one',
    )
    // The address had its four with the copy and three more. The account has its ten in full: ten more are taken.
    const outcomes: string[] = []
    for (const [address, times] of [
      [from, 4],
      ['198.51.100.76', 4],
      ['198.51.100.77', 3],
    ] as const) {
      for (let one = 0; one < times; one += 1) {
        outcomes.push(
          await h.outcome(
            api.requestWithdraw((await h.withdrawalOf(jon, USD_UNITS)).body, address),
          ),
        )
      }
    }
    expect(outcomes.slice(0, 3)).toEqual(['taken', 'taken', 'taken'])
    expect(outcomes[3]).toMatch(/^The network address this came from has had 4 requests to close/)
    expect(outcomes.slice(4)).toEqual(Array.from({ length: 7 }, () => 'taken'))
    expect(
      await h.outcome(
        api.requestWithdraw((await h.withdrawalOf(jon, USD_UNITS)).body, '198.51.100.78'),
      ),
    ).toMatch(/^This account has had 10 requests to close and withdrawals taken in 10 minutes/)
  })

  it('pays a withdrawal for anybody only when the record shows it ready, counts one whose trial the vault refuses against the sender alone, and tries none again until the account is read', async () => {
    const { api, world } = h
    const stranger = '198.51.100.79'
    expect(await h.noCost(() => api.executeWithdraw({ trader: kai.address }, stranger))).toMatch(
      /^no withdrawal of this account is waiting/,
    )
    expect(
      await h.outcome(
        api.requestWithdraw((await h.withdrawalOf(kai, USD_UNITS)).body, '198.51.100.80'),
      ),
    ).toBe('taken')
    await world.chain.scheduler.advanceBy(61_000)
    // Kai has the vault pay it himself: the desk's record still shows it ready.
    expect(await h.direct(world.stack.calls.executeWithdraw(kai.address))).toBe('success')
    const his = h.countOf('trader', kai.address)
    const theirs = h.countOf('caller', stranger)
    expect(await h.outcome(api.executeWithdraw({ trader: kai.address }, stranger))).toMatch(
      /would revert/,
    )
    expect(h.countOf('caller', stranger)).toBeGreaterThan(theirs)
    expect(h.countOf('trader', kai.address)).toBe(his)
    expect(await h.noCost(() => api.executeWithdraw({ trader: kai.address }, stranger))).toMatch(
      /^the desk tried the payment of this account's withdrawal at /,
    )
  })

  it('takes from a network address that is turned away one request that gets out in ten minutes: the whole free balance of an account behind it, and nothing of part', async () => {
    const { api, world } = h
    const away = '203.0.113.81'
    api.turnAway([away])
    const leas = await world.during(api.account(lea.address, '198.51.100.82'), 500)
    const maxs = await world.during(api.account(max.address, '198.51.100.82'), 500)
    expect(
      await h.turnedAway(async () =>
        api.requestWithdraw((await h.withdrawalOf(lea, USD_UNITS)).body, away),
      ),
    ).toMatch(
      /Of the withdrawals of an account the desk takes one a day, of the account's whole free balance/,
    )
    expect(
      await h.outcome(api.requestWithdraw((await h.withdrawalOf(lea, leas.free)).body, away)),
    ).toBe('taken')
    expect(
      await h.noCost(async () =>
        api.requestWithdraw((await h.withdrawalOf(max, maxs.free)).body, away),
      ),
    ).toMatch(
      /^The network address this came from is turned away, and has had what such an address may have/,
    )
  })
})

describe('the minute after five refusals', () => {
  const h = new Harness()
  let ned: DeskClient
  let ora: DeskClient

  beforeAll(async () => {
    await h.start()
    ned = await h.world.client('every request: ned, whose requests the contracts refused', 20_000n)
    ora = await h.world.client('every request: ora, behind the same network address')
    await h.opened(ned, '192.0.2.90')
    // Ora's withdrawal is ready to be paid by the time the minute begins.
    const asked = await h.outcome(
      h.api.requestWithdraw((await h.withdrawalOf(ora, USD_UNITS)).body, '192.0.2.91'),
    )
    expect(asked).toBe('taken')
    await h.world.chain.scheduler.advanceBy(61_000)
  }, 240_000)

  afterAll(async () => {
    await h.stop()
  })

  it('holds every kind of request of an account and of an address after five refusals in their trial, getting out included, at no cost, and takes them after the minute', async () => {
    const { api, world } = h
    const from = '198.51.100.90'
    const elsewhere = '198.51.100.91'
    // Four requests to close and a top-up, signed by a key that ned retired on the contract himself: through the desk
    // each is refused in its trial, a refusal of ned's and of the address it came from.
    const key = await h.retiredKeyOf(ned, 'every request: a key that ned retired himself')
    for (let one = 0; one < 4; one += 1) {
      expect(
        await h.outcome(api.requestClose(await h.closeRequestOf(ned, FX, true, key), from)),
      ).toMatch(/would revert/)
    }
    const topUp = await h.topUpOf(ned, USD_UNITS, { signer: key })
    expect(await h.outcome(api.addMargin(topUp.body, from))).toMatch(/would revert/)
    const before = h.asked()
    // Ned's, from anywhere: an order that only reduces, a request to close, a withdrawal and a top-up.
    expect(
      await api.order(await h.orderOf(ned.account, { isBuy: false, reduceOnly: true }), elsewhere),
    ).toMatchObject({
      reason: 'RATE_LIMIT',
      detail: expect.stringMatching(MINUTE_OF_THE_TRADER) as string,
    })
    const close = await h.closeRequestOf(ned, FX, true)
    expect(await h.turnedAway(() => api.requestClose(close, elsewhere))).toMatch(
      MINUTE_OF_THE_TRADER,
    )
    expect(
      await h.turnedAway(async () =>
        api.requestWithdraw((await h.withdrawalOf(ned, USD_UNITS)).body, elsewhere),
      ),
    ).toMatch(MINUTE_OF_THE_TRADER)
    expect(
      await h.turnedAway(async () =>
        api.addMargin((await h.topUpOf(ned, USD_UNITS)).body, elsewhere),
      ),
    ).toMatch(MINUTE_OF_THE_TRADER)
    // From the address they came from, the payment of ora's withdrawal that is ready waits for the minute: nobody signs
    // it.
    expect(await h.turnedAway(() => api.executeWithdraw({ trader: ora.address }, from))).toMatch(
      MINUTE_OF_THE_ADDRESS,
    )
    expect(h.asked()).toBe(before)
    // Ora's own withdrawal, signed by her and she holds collateral, is no work of the address's that its minute holds,
    // and ned's refused requests to close, his own way out, took nothing of the four of what gets anybody out from it.
    expect(
      await h.outcome(api.requestWithdraw((await h.withdrawalOf(ora, USD_UNITS)).body, from)),
    ).toBe('taken')
    // A minute later ned's request to close is taken from anywhere, and ora's payment from the address they came from.
    await world.chain.scheduler.advanceBy(61_000)
    expect(await h.outcome(api.requestClose(close, elsewhere))).toBe('taken')
    expect(await h.outcome(api.executeWithdraw({ trader: ora.address }, from))).toBe('taken')
  })
})
