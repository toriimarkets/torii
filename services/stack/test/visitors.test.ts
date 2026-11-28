import { STARTING_VALUES } from '@desk/params'
import type { RpcClient } from '@desk/wire'
import { describe, expect, it } from 'vitest'
import {
  cooledDetail,
  countKey,
  NodeBudget,
  OrderOutcomes,
  Refusals,
  turnsAwayByItself,
} from '../src/api/visitors.ts'
import { deskNodeRequests } from '../src/wire/ports.ts'

/** A clock that a test moves by hand. */
function clock(): { now: () => number; pass: (ms: number) => void } {
  let at = 1_000_000
  return {
    now: () => at,
    pass: (ms) => {
      at += ms
    },
  }
}

describe('the refusals of an address', () => {
  it('turn it away for a minute once there are five in a minute, with the reason of the last', () => {
    const time = clock()
    const refusals = new Refusals(time.now)
    expect(refusals.most).toBe(STARTING_VALUES.refusalsAMinute)
    for (let times = 0; times < 4; times += 1) {
      refusals.note('0xAbC', 'The first reason.')
      time.pass(1_000)
    }
    expect(refusals.cooled('0xabc')).toBeNull()
    refusals.note('0xabc', 'There is not enough free collateral.')
    // Told by the address however it is written.
    expect(refusals.cooled('0xABC')).toEqual({
      forMs: 60_000,
      reason: 'There is not enough free collateral.',
    })
    time.pass(59_999)
    expect(refusals.cooled('0xabc')?.forMs).toBe(1)
    time.pass(1)
    expect(refusals.cooled('0xabc')).toBeNull()
  })

  it('begin anew after that: four more are not five', () => {
    const time = clock()
    const refusals = new Refusals(time.now)
    for (let times = 0; times < 5; times += 1) refusals.note('a', 'No.')
    time.pass(60_000)
    for (let times = 0; times < 4; times += 1) refusals.note('a', 'No.')
    expect(refusals.cooled('a')).toBeNull()
    refusals.note('a', 'No.')
    expect(refusals.cooled('a')).not.toBeNull()
  })

  it('are five within one minute, and not five in two', () => {
    const time = clock()
    const refusals = new Refusals(time.now)
    for (let times = 0; times < 4; times += 1) refusals.note('a', 'No.')
    time.pass(60_000)
    // The four are a minute old. This one is the first of a new minute.
    refusals.note('a', 'No.')
    expect(refusals.cooled('a')).toBeNull()
  })

  it('are counted for each address by itself', () => {
    const time = clock()
    const refusals = new Refusals(time.now)
    for (let times = 0; times < 5; times += 1) refusals.note('a', 'No.')
    expect(refusals.cooled('a')).not.toBeNull()
    expect(refusals.cooled('b')).toBeNull()
  })

  it('are counted for the addresses of one IPv6 /64 together, and for an IPv4 address written as IPv6 as for itself', () => {
    const time = clock()
    const refusals = new Refusals(time.now)
    for (const written of [
      '2001:db8:1:2::1',
      '2001:db8:1:2::2',
      '2001:DB8:1:2:0:0:0:3',
      '2001:db8:1:2::4',
    ]) {
      refusals.note(`caller:${written}`, 'No.')
    }
    expect(refusals.cooled('caller:2001:db8:1:2::ffff')).toBeNull()
    refusals.note('caller:2001:db8:1:2::5', 'No.')
    expect(refusals.cooled('caller:2001:db8:1:2::ffff')).not.toBeNull()
    expect(refusals.cooled('caller:2001:db8:1:3::1')).toBeNull()
    for (let times = 0; times < 5; times += 1) refusals.note('caller:::ffff:192.0.2.9', 'No.')
    expect(refusals.cooled('caller:192.0.2.9')).not.toBeNull()
    expect(countKey('caller:2001:db8:1:2::9')).toBe('caller:2001:db8:1:2::/64')
    expect(countKey('trader:0xAbC')).toBe('trader:0xabc')
  })

  it('are told with how long the address is turned away for, in whole seconds', () => {
    expect(cooledDetail('trader', { forMs: 41_200, reason: 'The price has moved.' }, 5)).toBe(
      "The trader's address was refused 5 times within a minute and is taken again in 42 s. The last refusal: The price has moved.",
    )
    expect(cooledDetail('caller', { forMs: 1, reason: 'No.' }, 5)).toBe(
      'The address this came from was refused 5 times within a minute and is taken again in 1 s. The last refusal: No.',
    )
  })
})

describe('the orders of an address that the desk worked', () => {
  const MOST = STARTING_VALUES.autoTurnAwayOrders

  it('turn it away by the desk itself at twenty, none filled and four in five refused for a reason of their own', () => {
    expect(MOST).toBe(20)
    expect(turnsAwayByItself({ worked: 20, filled: 0, own: 16 })).toBe(true)
    expect(turnsAwayByItself({ worked: 20, filled: 0, own: 15 })).toBe(false)
    expect(turnsAwayByItself({ worked: 19, filled: 0, own: 19 })).toBe(false)
    // One fill among them, and the address is never one.
    expect(turnsAwayByItself({ worked: 100, filled: 1, own: 99 })).toBe(false)
  })

  it('are counted for each address over the minutes of the budget, and leave the count after them', () => {
    const time = clock()
    const orders = new OrderOutcomes(time.now)
    for (let order = 0; order < MOST - 1; order += 1) {
      expect(orders.note('trader:0xAbC', order < 4 ? 'other' : 'own')).toBe(false)
      time.pass(1_000)
    }
    expect(orders.of('trader:0xabc')).toEqual({ worked: MOST - 1, filled: 0, own: MOST - 5 })
    // Another address is another count.
    expect(orders.of('caller:203.0.113.1')).toEqual({ worked: 0, filled: 0, own: 0 })
    // The twentieth: sixteen of twenty are refused for a reason of their own.
    expect(orders.note('trader:0xABC', 'own')).toBe(true)
    // Ten minutes after the first, it has left the count, and the rest are nineteen again.
    time.pass(STARTING_VALUES.nodeRequestsOverMinutes * 60_000 - (MOST - 1) * 1_000)
    expect(orders.of('trader:0xabc').worked).toBe(MOST - 1)
  })

  it('are not those of an address whose orders fill', () => {
    const time = clock()
    const orders = new OrderOutcomes(time.now)
    orders.note('caller:203.0.113.2', 'filled')
    for (let order = 0; order < 3 * MOST; order += 1) {
      expect(orders.note('caller:203.0.113.2', 'own')).toBe(false)
    }
    expect(orders.of('caller:203.0.113.2')).toEqual({
      worked: 3 * MOST + 1,
      filled: 1,
      own: 3 * MOST,
    })
  })
})

describe('what the desk may ask its node', () => {
  /** A budget over a count that the test sets: sixty a minute over ten minutes unless told otherwise. */
  function budgetOver(aMinute?: number) {
    const time = clock()
    const desk = { used: 0 }
    const budget = new NodeBudget({
      used: () => Promise.resolve(desk.used),
      now: time.now,
      ...(aMinute === undefined ? {} : { aMinute }),
    })
    return { time, desk, budget }
  }

  it('is sixty requests a minute held over ten minutes, with the alarm at four fifths, a quarter for a trader and half for a caller', () => {
    const { budget } = budgetOver()
    expect(budget.use).toEqual({
      used: 0,
      underWay: 0,
      budget: 600,
      alarmAt: 480,
      exitsAt: 555,
      share: 150,
      callerShare: 300,
      overMinutes: 10,
      turnedAway: 0,
      strangers: { used: 0, share: 180, turnedAway: 0 },
    })
    // A day at the whole of it is what a plan of three million requests a month carries.
    expect((budget.budget / budget.overMinutes) * 1_440).toBe(86_400)
    expect((budget.budget / budget.overMinutes) * 1_440 * 31).toBeLessThan(3_000_000)
  })

  it('takes work that opens up to the alarm, what reduces up to the part kept for getting out, and what gets out up to the whole', async () => {
    const { desk, budget } = budgetOver()
    desk.used = 470
    await budget.look()
    // Ten requests fit under 480. Eleven do not.
    const fits = budget.room(10, { trader: 'a' })
    expect(fits.ok).toBe(true)
    const tooMuch = budget.room(1, { trader: 'b' })
    expect(tooMuch).toMatchObject({ ok: false, why: 'desk' })
    expect(tooMuch.ok ? '' : tooMuch.detail).toBe(
      'The desk has asked its node nearly as much as it may in 10 minutes. Until there is room again it takes only what reduces a position or protects one, and what gets a client out.',
    )
    // What reduces is taken up to 555: 470 and the ten under way leave 75.
    expect(budget.room(75, { trader: 'c', kind: 'reduce' }).ok).toBe(true)
    const kept = budget.room(1, { trader: 'd', kind: 'reduce' })
    expect(kept.ok ? '' : kept.detail).toBe(
      'The desk has asked its node nearly as much as it may in 10 minutes. Until there is room again it takes only what gets a client out: a request to close, or a withdrawal.',
    )
    // What gets a client with a deposit out is taken up to 600, one account's at a time in the last part.
    expect(budget.room(25, { trader: 'e', kind: 'exit' }).ok).toBe(true)
    const again = budget.room(5, { trader: 'e', kind: 'exit' })
    expect(again).toMatchObject({ ok: false, why: 'turn' })
    expect(again.ok ? '' : again.detail).toBe(
      'The desk has asked its node nearly as much as it may in 10 minutes, and serves what gets clients out one account and one network address at a time: the next of this account is taken in 60 s.',
    )
    // Another account goes first, and a stranger has no part of what is kept for getting out.
    expect(budget.room(10, { trader: 'f', kind: 'exit' }).ok).toBe(true)
    expect(budget.room(10, { trader: 'g', kind: 'exit', stranger: true }).ok).toBe(false)
    const full = budget.room(11, { trader: 'h', kind: 'exit' })
    expect(full.ok ? '' : full.detail).toBe(
      'The desk has asked its node as much as it may in 10 minutes. It takes nothing more from visitors until there is room again.',
    )
    expect(budget.use.underWay).toBe(120)
  })

  it("serves the part kept for getting out one network address at a time as well, and a payment in its caller's turn alone", async () => {
    const { desk, budget } = budgetOver()
    desk.used = 560
    await budget.look()
    // Two accounts behind one network address: the second waits for the address's turn.
    expect(budget.room(5, { trader: 'a', caller: '198.51.100.1', kind: 'exit' }).ok).toBe(true)
    const behind = budget.room(5, { trader: 'b', caller: '198.51.100.1', kind: 'exit' })
    expect(behind).toMatchObject({ ok: false, why: 'turn' })
    expect(behind.ok ? '' : behind.detail).toMatch(
      /one account and one network address at a time: the next from this network address is taken in 60 s\.$/,
    )
    // From another address it is served.
    expect(budget.room(5, { trader: 'b', caller: '198.51.100.2', kind: 'exit' }).ok).toBe(true)
    // The payment of a withdrawal names no account of its own: it takes its caller's turn, and leaves the account's.
    expect(budget.room(5, { caller: '198.51.100.3', kind: 'exit' }).ok).toBe(true)
    expect(budget.room(5, { caller: '198.51.100.3', kind: 'exit' })).toMatchObject({
      ok: false,
      why: 'turn',
    })
    expect(budget.room(5, { trader: 'c', caller: '198.51.100.4', kind: 'exit' }).ok).toBe(true)
  })

  it('takes what only reduces while its account is below its share, so that a client who sells once a minute is never refused for it', async () => {
    const { budget } = budgetOver()
    await budget.look()
    // Ten fills of 14 in the minutes that are counted: 140 of the 150.
    const ten = budget.room(16, { trader: '0xseller', kind: 'reduce' })
    if (ten.ok) ten.done(140)
    // The eleventh is taken, below the share, though it may ask 16 more.
    const eleventh = budget.room(16, { trader: '0xseller', kind: 'reduce' })
    expect(eleventh.ok).toBe(true)
    if (eleventh.ok) eleventh.done(14)
    // At the share, the next is refused, and the refusal is the account's own.
    expect(budget.room(1, { trader: '0xseller', kind: 'reduce' })).toMatchObject({
      ok: false,
      why: 'share',
      ofAccount: true,
    })
    // What opens stays within the share.
    const opener = budget.room(16, { trader: '0xopener' })
    if (opener.ok) opener.done(140)
    expect(budget.room(16, { trader: '0xopener' })).toMatchObject({ ok: false, why: 'share' })
  })

  it('shares what only reduces equally past the alarm level among the accounts that reduce', async () => {
    const { desk, budget } = budgetOver()
    await budget.look()
    // Seven accounts reduce, one of them a lot.
    const heavy = budget.room(16, { trader: '0xheavy', kind: 'reduce' })
    if (heavy.ok) heavy.done(140)
    for (let one = 0; one < 6; one += 1) {
      const light = budget.room(16, { trader: `0xlight${one}`, kind: 'reduce' })
      if (light.ok) light.done(14)
    }
    // Below the alarm level each has its share.
    expect(budget.room(1, { trader: '0xheavy', kind: 'reduce' }).ok).toBe(true)
    // Past it, each is taken while it is below an equal part of 555: a seventh of it is 79.
    desk.used = 500
    await budget.look()
    const refused = budget.room(16, { trader: '0xheavy', kind: 'reduce' })
    expect(refused).toMatchObject({ ok: false, why: 'share', ofAccount: true })
    expect(refused.ok ? '' : refused.detail).toBe(
      'The desk has asked its node nearly as much as it may in 10 minutes, and shares what only reduces equally among the 7 accounts that reduce: this account has had its part, 79 requests in 10 minutes. Try again in a minute, or ask the desk to close the position.',
    )
    expect(budget.room(16, { trader: '0xlight0', kind: 'reduce' }).ok).toBe(true)
    expect(budget.room(16, { trader: '0xnewcomer', kind: 'reduce' }).ok).toBe(true)
  })

  it('names an account that asks for much of what gets it out among the heaviest, apart from its share', async () => {
    const { budget } = budgetOver()
    await budget.look()
    for (let one = 0; one < 3; one += 1) {
      const out = budget.room(6, { trader: '0xleaver', caller: '198.51.100.9', kind: 'exit' })
      if (out.ok) out.done(6)
    }
    expect(budget.heaviest()).toContainEqual({ whose: 'trader', address: '0xleaver', requests: 18 })
    // Its share is untouched: what it opens is taken up to the whole of it.
    expect(budget.room(150, { trader: '0xleaver' }).ok).toBe(true)
  })

  it('holds a trader to its share for what reduces, and not for what gets it out', async () => {
    const { budget } = budgetOver()
    await budget.look()
    const reduce = budget.room(150, { trader: '0xabc', kind: 'reduce' })
    expect(reduce.ok).toBe(true)
    if (reduce.ok) reduce.done(150)
    expect(budget.room(1, { trader: '0xabc', kind: 'reduce' })).toMatchObject({
      ok: false,
      why: 'share',
    })
    expect(budget.room(16, { trader: '0xabc', kind: 'exit' }).ok).toBe(true)
  })

  it('gives an address that is turned away a tenth, for whatever is still taken from it, what gets out included', async () => {
    const { budget } = budgetOver()
    await budget.look()
    const first = budget.room(50, {
      trader: '0xa',
      caller: '203.0.113.9',
      kind: 'reduce',
      turnedAway: true,
    })
    expect(first.ok).toBe(true)
    if (first.ok) first.done(50)
    const second = budget.room(16, {
      trader: '0xb',
      caller: '203.0.113.9',
      kind: 'reduce',
      turnedAway: true,
    })
    expect(second.ok ? '' : second.detail).toBe(
      'The address this came from, which is turned away, has had the desk ask its node as much as one address may in 10 minutes. Try again in a few minutes.',
    )
    // What gets a client out has the same tenth: no exemption from the address's limits.
    expect(
      budget.room(16, { trader: '0xb', caller: '203.0.113.9', kind: 'exit', turnedAway: true }).ok,
    ).toBe(false)
  })

  it('holds what work under way may still ask, until the work is over', async () => {
    const { desk, budget } = budgetOver()
    desk.used = 400
    await budget.look()
    const first = budget.room(40, { trader: 'a' })
    const second = budget.room(40, { trader: 'b' })
    expect(first.ok && second.ok).toBe(true)
    // 400 asked and 80 that may still be asked: nothing that opens fits.
    expect(budget.room(1, { trader: 'c' }).ok).toBe(false)
    if (first.ok) {
      first.done(12)
      // Said twice, it is over once.
      first.done(12)
    }
    expect(budget.use.underWay).toBe(40)
    // The services have counted what the first one asked.
    desk.used = 412
    await budget.look()
    expect(budget.room(28, { trader: 'c' }).ok).toBe(true)
    expect(budget.room(1, { trader: 'd' }).ok).toBe(false)
  })

  it('gives one trader a quarter of it, at what the work was counted at', async () => {
    const { time, budget } = budgetOver()
    await budget.look()
    // Nine orders that were filled are counted at 14 each: 126 of the 150.
    for (let order = 0; order < 9; order += 1) {
      const room = budget.room(16, { trader: '0xAbC', caller: `a caller ${order}` })
      expect(room.ok).toBe(true)
      if (room.ok) room.done(14)
    }
    // A tenth may ask 16, and 142 is within the share. An eleventh may not, however the address is written.
    const tenth = budget.room(16, { trader: '0xabc', caller: 'another caller' })
    expect(tenth.ok).toBe(true)
    const eleventh = budget.room(16, { trader: '0xABC', caller: 'a third caller' })
    expect(eleventh).toMatchObject({ ok: false, why: 'share' })
    expect(eleventh.ok ? '' : eleventh.detail).toBe(
      "The trader's address has had the desk ask its node as much as one address may in 10 minutes. Try again in a few minutes.",
    )
    // Another trader has a count of its own.
    expect(budget.room(16, { trader: '0xdef' }).ok).toBe(true)
    // A refusal for the share is the address's own, and not the desk turning visitors away.
    expect(budget.use.turnedAway).toBe(0)
    // Ten minutes later what the nine orders cost is forgotten.
    if (tenth.ok) tenth.done(14)
    time.pass(600_000)
    expect(budget.room(16, { trader: '0xabc' }).ok).toBe(true)
  })

  it('gives the address a caller calls from half of it, whoever the traders are', async () => {
    const { budget } = budgetOver()
    await budget.look()
    // Several people behind one address: twenty orders of twenty traders, 280 of the 300.
    for (let trader = 0; trader < 20; trader += 1) {
      const room = budget.room(16, { trader: `trader ${trader}`, caller: '203.0.113.7' })
      expect(room.ok).toBe(true)
      if (room.ok) room.done(14)
    }
    // A relayed request of five fits, and after it an order does not.
    const relayed = budget.room(5, { caller: '203.0.113.7' })
    expect(relayed.ok).toBe(true)
    if (relayed.ok) relayed.done(5)
    const order = budget.room(16, { trader: 'trader 20', caller: '203.0.113.7' })
    expect(order.ok ? '' : order.detail).toBe(
      'The address this came from has had the desk ask its node as much as one address may in 10 minutes. Try again in a few minutes.',
    )
    // The same trader from another address is served, and so is the desk's own code, which names no caller.
    expect(budget.room(16, { trader: 'trader 20', caller: '198.51.100.9' }).ok).toBe(true)
    expect(budget.room(16, { trader: 'trader 21' }).ok).toBe(true)
  })

  it('gives the addresses of one IPv6 /64 the half of one caller together', async () => {
    const { budget } = budgetOver()
    await budget.look()
    // Twenty-one orders from twenty-one addresses of one /64: 294 of the 300.
    for (let order = 0; order < 21; order += 1) {
      const room = budget.room(16, {
        trader: `trader ${order}`,
        caller: `2001:db8:1:2::${(order + 1).toString(16)}`,
      })
      expect(room.ok).toBe(true)
      if (room.ok) room.done(14)
    }
    expect(budget.room(16, { trader: 'trader 21', caller: '2001:db8:1:2::ff' }).ok).toBe(false)
    expect(budget.room(16, { trader: 'trader 22', caller: '2001:db8:1:3::1' }).ok).toBe(true)
    expect(budget.heaviest()).toContainEqual({
      whose: 'caller',
      address: '2001:db8:1:2::/64',
      requests: 294,
    })
  })

  it('counts a trader and a caller apart, though one text names both', async () => {
    const { budget } = budgetOver()
    await budget.look()
    for (let order = 0; order < 10; order += 1) {
      const room = budget.room(16, { trader: 'same' })
      if (room.ok) room.done(14)
    }
    expect(budget.room(16, { trader: 'same' }).ok).toBe(false)
    expect(budget.room(16, { caller: 'same' }).ok).toBe(true)
  })

  it("holds no share against the desk's own labelled bots, and takes their work up to the whole", async () => {
    const { desk, budget } = budgetOver()
    await budget.look()
    for (let order = 0; order < 40; order += 1) {
      const room = budget.room(16, { trader: 'bot', caller: 'the operator', own: true })
      expect(room.ok).toBe(true)
      if (room.ok) room.done(14)
    }
    desk.used = 590
    await budget.look()
    expect(budget.room(10, { trader: 'bot', own: true }).ok).toBe(true)
    expect(budget.room(1, { trader: 'bot', own: true }).ok).toBe(false)
  })

  it('keeps the count it was last told when the services cannot be asked', async () => {
    const time = clock()
    let fails = false
    const budget = new NodeBudget({
      used: () => (fails ? Promise.reject(new Error('nobody answers')) : Promise.resolve(475)),
      now: time.now,
    })
    await budget.look()
    fails = true
    await budget.look()
    expect(budget.use.used).toBe(475)
    expect(budget.room(6, {}).ok).toBe(false)
  })

  it('is as large as it is told for a node whose plan carries more', () => {
    const { budget } = budgetOver(460)
    expect(budget.use).toMatchObject({
      budget: 4_600,
      alarmAt: 3_680,
      share: 1_150,
      callerShare: 2_300,
      strangers: { share: 1_380 },
    })
  })

  it('gives all work of addresses that have never deposited 30% of it together, from however many addresses', async () => {
    const { time, desk, budget } = budgetOver()
    await budget.look()
    // Fifty network addresses, each asking for a read of a new account: one request each, many times.
    let taken = 0
    let refused: ReturnType<NodeBudget['room']> | undefined
    for (let round = 0; round < 10 && !refused; round += 1) {
      for (let caller = 0; caller < 50; caller += 1) {
        const room = budget.room(1, { caller: `198.51.100.${caller}`, stranger: true })
        if (!room.ok) {
          refused = room
          break
        }
        room.done(1)
        taken += 1
      }
    }
    expect(taken).toBe(180)
    expect(refused).toMatchObject({ ok: false, why: 'strangers' })
    expect(refused?.ok === false ? refused.detail : '').toBe(
      'Requests of accounts that hold nothing at the desk, such as addresses that never deposited, and requests whose signer the desk cannot tell, have had the desk ask its node for as much as they may together in 10 minutes. Try again in a few minutes.',
    )
    // The services counted the reads. With the desk's own, that is far from the point where opening stops.
    desk.used = 180 + 160
    await budget.look()
    // An account that has deposited is not held back by them, and neither is what reduces.
    expect(budget.room(16, { trader: 'a depositor', caller: '198.51.100.7' }).ok).toBe(true)
    expect(budget.use.strangers).toEqual({ used: 180, share: 180, turnedAway: 1 })
    // What is under way of a stranger's counts against their share until it is over.
    time.pass(600_000)
    desk.used = 100
    await budget.look()
    const first = budget.room(170, { stranger: true })
    expect(first.ok).toBe(true)
    expect(budget.room(11, { stranger: true }).ok).toBe(false)
    expect(budget.room(10, { stranger: true }).ok).toBe(true)
  })

  it("holds the strangers' share at what each piece is reckoned to have cost, and the desk's own work outside it", async () => {
    const { desk, budget } = budgetOver()
    desk.used = 400
    await budget.look()
    // Strangers' work that opens still stops at the alarm, as everybody's does.
    expect(budget.room(100, { stranger: true })).toMatchObject({ ok: false, why: 'desk' })
    const room = budget.room(16, { stranger: true })
    expect(room.ok).toBe(true)
    // Reckoned at the two requests a refused order is, not at the sixteen it might have asked.
    if (room.ok) room.done(2)
    expect(budget.use.strangers.used).toBe(2)
    // The desk's labelled bots are never strangers.
    expect(budget.room(16, { stranger: true, own: true }).ok).toBe(true)
    expect(budget.use.strangers.used).toBe(2)
  })

  it('is a whole number of requests whatever it is told, and nothing for less than nothing', () => {
    expect(budgetOver(12.34).budget.use).toMatchObject({ budget: 123, alarmAt: 98, share: 30 })
    expect(budgetOver(-5).budget.use).toMatchObject({ budget: 0, alarmAt: 0, share: 0 })
  })
})

describe('what the whole desk asked its node, as the engine adds it up', () => {
  /**
   * A service that says what it asked, or cannot be reached. With `apart`, it also says what it asked the public
   * endpoint apart from the budget; without, it offers no such route, as a service of an older image.
   */
  function service(
    say: () => unknown,
    apart?: () => number,
  ): { client: RpcClient; asked: () => number } {
    let asked = 0
    const client = {
      call: (route: string) => {
        if (route === 'node.apart' && apart) return Promise.resolve(apart())
        if (route !== 'node.asked') return Promise.reject(new Error(`nothing at ${route}`))
        asked += 1
        try {
          return Promise.resolve(say())
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)))
        }
      },
    } as unknown as RpcClient
    return { client, asked: () => asked }
  }
  const schedulerOf = (time: { now: () => number }) =>
    ({ now: time.now }) as unknown as Parameters<typeof deskNodeRequests>[2]
  const engine = (asked: () => number, apart: () => number = () => 0) => ({
    name: 'engine',
    asked,
    apart,
  })

  it('is its own count and what each other service says of its own', async () => {
    const time = clock()
    const kernel = service(() => 31)
    const relayer = service(() => 12)
    const recon = service(() => 4)
    const all = deskNodeRequests(
      engine(() => 7),
      [
        { name: 'riskKernel', client: kernel.client },
        { name: 'relayer', client: relayer.client },
        { name: 'reconciliation', client: recon.client },
      ],
      schedulerOf(time),
    )
    expect(await all.used()).toBe(54)
  })

  it('says what each service asked, and apart from the budget what they asked the public endpoint', async () => {
    const time = clock()
    const kernel = service(
      () => 31,
      () => 20,
    )
    // A service of an older image says nothing of what it asked apart: it counts as having asked nothing apart.
    const relayer = service(() => 12)
    const recon = service(
      () => 4,
      () => 5,
    )
    const all = deskNodeRequests(
      engine(
        () => 7,
        () => 3,
      ),
      [
        { name: 'riskKernel', client: kernel.client },
        { name: 'relayer', client: relayer.client },
        { name: 'reconciliation', client: recon.client },
      ],
      schedulerOf(time),
    )
    expect(await all.used()).toBe(54)
    expect(all.detail()).toEqual({
      byService: { engine: 7, riskKernel: 31, relayer: 12, reconciliation: 4 },
      apart: 28,
    })
  })

  it('asks the others once a second at the most, however often it is asked itself', async () => {
    const time = clock()
    let own = 1
    const kernel = service(() => 10)
    const all = deskNodeRequests(
      engine(() => own),
      [{ name: 'riskKernel', client: kernel.client }],
      schedulerOf(time),
    )
    expect(await all.used()).toBe(11)
    own = 2
    expect(await Promise.all([all.used(), all.used(), all.used()])).toEqual([12, 12, 12])
    expect(kernel.asked()).toBe(1)
    time.pass(1_000)
    expect(await all.used()).toBe(12)
    expect(kernel.asked()).toBe(2)
  })

  it('counts a service that does not answer as it last said, and takes no nonsense for a count', async () => {
    const time = clock()
    let said: unknown = 40
    let away = false
    const kernel = service(() => {
      if (away) throw new Error('the risk kernel cannot be reached')
      return said
    })
    const all = deskNodeRequests(
      engine(() => 5),
      [{ name: 'riskKernel', client: kernel.client }],
      schedulerOf(time),
    )
    expect(await all.used()).toBe(45)
    away = true
    time.pass(1_000)
    expect(await all.used()).toBe(45)
    away = false
    for (const nonsense of ['many', -3, Number.NaN, null]) {
      said = nonsense
      time.pass(1_000)
      expect(await all.used()).toBe(45)
    }
    said = 2
    time.pass(1_000)
    expect(await all.used()).toBe(7)
  })
})
