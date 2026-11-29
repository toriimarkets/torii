import { INSTRUMENTS } from '@desk/params'
import { memoryLogger, memoryStore, VirtualScheduler, type Store } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import { AlertWatch, inMessages, keyOf, type AlertsKept } from '../src/alerts.ts'
import {
  eventsFailingAlarm,
  leftOutAlarm,
  nodeAlarm,
  remindAfterMs,
  strangersAlarm,
} from '../src/status.ts'

function world(remindEveryMs?: (alarm: string) => number) {
  const scheduler = new VirtualScheduler(1_000_000)
  const log = memoryLogger()
  const sent: string[] = []
  const state = { alarms: [] as string[], fails: false, sendFails: false }
  const watch = new AlertWatch({
    read: () =>
      state.fails ? Promise.reject(new Error('no answer')) : Promise.resolve(state.alarms),
    send: (text) => {
      if (state.sendFails) return Promise.reject(new Error('the webhook answered 500'))
      sent.push(text)
      return Promise.resolve()
    },
    unreadable: 'The open API does not answer.',
    scheduler,
    logger: log.logger,
    title: 'Desk',
    ...(remindEveryMs ? { remindEveryMs } : {}),
  })
  return { scheduler, log, sent, state, watch }
}

describe('telling a person when something needs one', () => {
  it('says nothing while nothing needs a person', async () => {
    const { scheduler, sent, watch } = world()
    watch.start()
    await scheduler.advanceBy(600_000)
    expect(sent).toEqual([])
  })

  it('says what is new once, and what is over once', async () => {
    const { scheduler, sent, state, watch } = world()
    watch.start()
    state.alarms = [
      'Toyota Motor is frozen (locked at its upper limit) and stays so until a person reopens it.',
    ]
    await scheduler.advanceBy(31_000)
    expect(sent).toEqual([`Desk\nNEW: ${state.alarms[0]}`])
    await scheduler.advanceBy(600_000)
    expect(sent).toHaveLength(1)

    const first = state.alarms[0] ?? ''
    state.alarms = [first, 'The relayer key is low on gas.']
    await scheduler.advanceBy(31_000)
    expect(sent[1]).toBe(`Desk\nNEW: The relayer key is low on gas.\nSTILL: ${first}`)

    state.alarms = []
    await scheduler.advanceBy(31_000)
    expect(sent[2]).toBe(
      `Desk\nOVER: ${first}\nOVER: The relayer key is low on gas.\nNothing needs a person now.`,
    )
    expect(sent).toHaveLength(3)
  })

  it('takes an alarm whose figures move for the same alarm', async () => {
    const { scheduler, sent, state, watch } = world()
    watch.start()
    for (const minutes of [37, 36, 35]) {
      state.alarms = [
        `The statement of day 12 is not onchain: nothing new can be opened. The escape hatch opens in ${minutes} min.`,
      ]
      await scheduler.advanceBy(60_000)
    }
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('opens in 37 min')
  })

  it('tells once of a watch whose looks have failed for five minutes, however its minutes go on, and once when it reads again', async () => {
    const { scheduler, sent, state, watch } = world()
    watch.start()
    const sinceMs = scheduler.now()
    const alarmAt = (minutes: number): string =>
      eventsFailingAlarm(
        'the risk kernel',
        { sinceMs, looks: 2 * minutes, block: 64_777_574 },
        sinceMs + minutes * 60_000,
      ) ?? ''
    for (const minutes of [5, 6, 7, 8]) {
      state.alarms = [alarmAt(minutes)]
      await scheduler.advanceBy(60_000)
    }
    expect(sent).toEqual([
      `Desk\nNEW: Every look of the risk kernel at the chain's events has failed for 5 min, 10 in a row: it stands at block 64777574 and hears of nothing done on the chain since. Look at the node of the events.`,
    ])
    state.alarms = []
    await scheduler.advanceBy(31_000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatch(
      /^Desk\nOVER: Every look of the risk kernel at the chain's events has failed for \d+ min/,
    )
  })

  it('takes a watch for failing after five minutes and three looks in a row, and not before both', () => {
    const at = (minutes: number, looks: number): string | null =>
      eventsFailingAlarm('the engine', { sinceMs: 0, looks, block: 1_234 }, minutes * 60_000)
    // The engine's watch may look once in ten minutes: one look that failed is not an alarm, however long ago.
    expect(at(10, 1)).toBeNull()
    expect(at(4, 8)).toBeNull()
    expect(at(5, 2)).toBeNull()
    expect(at(5, 3)).toMatch(
      /^Every look of the engine at the chain's events has failed for 5 min, 3 in a row/,
    )
    expect(at(20, 3)).toContain('it stands at block 1234')
  })

  it('says again what still stands after three hours, and not before', async () => {
    const { scheduler, sent, state, watch } = world()
    watch.start()
    state.alarms = ['The relayer is not running: nothing reaches the chain.']
    await scheduler.advanceBy(31_000)
    await scheduler.advanceBy(2 * 3_600_000)
    expect(sent).toHaveLength(1)
    await scheduler.advanceBy(3_600_000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBe('Desk\nSTILL: The relayer is not running: nothing reaches the chain.')
  })

  it('takes two looks without an answer for news of its own, and keeps what stood', async () => {
    const { scheduler, sent, state, watch, log } = world()
    watch.start()
    state.alarms = ['The relayer key is low on gas.']
    await scheduler.advanceBy(11_000)
    state.fails = true
    await scheduler.advanceBy(10_000)
    // One look failed: that may be nothing.
    expect(sent).toHaveLength(1)
    await scheduler.advanceBy(10_000)
    expect(sent[1]).toBe(
      'Desk\nNEW: The open API does not answer.\nSTILL: The relayer key is low on gas.',
    )
    expect(
      log.lines.filter((line) => line.event === 'what needs a person could not be read'),
    ).toHaveLength(1)
    await scheduler.advanceBy(300_000)
    expect(sent).toHaveLength(2)

    state.fails = false
    await scheduler.advanceBy(11_000)
    expect(sent[2]).toBe(
      'Desk\nOVER: The open API does not answer.\nSTILL: The relayer key is low on gas.',
    )
  })

  it('says a forced action that stays undone again every five minutes, and only that', async () => {
    const { scheduler, sent, state, watch } = world(remindAfterMs)
    const undone =
      'A forced reduction in Toyota Motor has been due for more than a minute and is not done: the engine has not carried out what the risk kernel decided.'
    const closed =
      'Sony Group is close-only (no hedge channel) and stays so until a person reopens it.'
    watch.start()
    state.alarms = [closed, undone]
    await scheduler.advanceBy(11_000)
    expect(sent).toEqual([`Desk\nNEW: ${closed}\nNEW: ${undone}`])
    // Four minutes on, nothing is said again.
    await scheduler.advanceBy(240_000)
    expect(sent).toHaveLength(1)
    // After five, the one that must not be left standing is said again, and not the other.
    await scheduler.advanceBy(60_000)
    expect(sent[1]).toBe(`Desk\nSTILL: ${undone}`)
    await scheduler.advanceBy(300_000)
    expect(sent[2]).toBe(`Desk\nSTILL: ${undone}`)
    expect(sent).toHaveLength(3)
    // Three hours after it was first said, the other is said again too.
    await scheduler.advanceBy(3 * 3_600_000 - 600_000)
    expect(sent.at(-1)).toContain(`STILL: ${closed}`)
    // Once the reduction is done, that is said once, with what still stands.
    state.alarms = [closed]
    const before = sent.length
    await scheduler.advanceBy(11_000)
    expect(sent[before]).toBe(`Desk\nOVER: ${undone}\nSTILL: ${closed}`)
  })

  it('writes to the log when a message could not be sent, and never the address', async () => {
    const { scheduler, sent, state, watch, log } = world()
    watch.start()
    state.sendFails = true
    state.alarms = ['The relayer key is low on gas.']
    await scheduler.advanceBy(31_000)
    expect(sent).toEqual([])
    const line = log.lines.find((one) => one.event === 'an alert could not be sent')
    expect(line?.fields).toEqual({ error: 'the webhook answered 500' })
  })
})

/**
 * What the watch sent is in its log, so that a message that seems lost can be looked for, and once a day it says what
 * stands, or that nothing does, so that silence on a calm day is no sign of a watch that has stopped.
 */
describe('what the watch sends, in its log and once a day', () => {
  const SAYS = 'This message comes once a day.'
  const FROZEN =
    'Toyota Motor is frozen (locked at its upper limit) and stays so until a person reopens it.'
  const at = (iso: string): number => Date.parse(iso)
  /** A watch with a daily message at midnight UTC, on a store. The service numbers what it is sent. */
  function world(
    startMs: number,
    store: Store = memoryStore(),
    scheduler = new VirtualScheduler(startMs),
  ) {
    const log = memoryLogger()
    const sent: string[] = []
    const state = { alarms: [] as string[] }
    const watch = new AlertWatch({
      read: () => Promise.resolve(state.alarms),
      send: (text) => {
        sent.push(text)
        return Promise.resolve(String(4_200 + sent.length))
      },
      unreadable: 'The open API does not answer.',
      scheduler,
      logger: log.logger,
      title: 'Desk',
      kept: store.slot<AlertsKept>('alert-watch'),
      daily: { atMs: 0, says: SAYS, kept: store.slot<number>('alert-daily') },
    })
    return { scheduler, log, sent, state, watch, store }
  }

  it('writes each message it sends to the log, with the number the service gave it and its first line', async () => {
    const { scheduler, log, state, watch } = world(at('2026-11-28T12:00:00Z'))
    watch.start()
    state.alarms = ['The relayer is not running: nothing reaches the chain.', FROZEN]
    await scheduler.advanceBy(11_000)
    expect(
      log.lines.filter((line) => line.event === 'an alert was sent').map((line) => line.fields),
    ).toEqual([
      { number: '4201', first: 'NEW: The relayer is not running: nothing reaches the chain.' },
    ])
  })

  it('says once a day at its hour that nothing needs a person, from the day after it began', async () => {
    const { scheduler, sent, watch } = world(at('2026-11-28T12:00:00Z'))
    watch.start()
    // Begun at noon: the first daily message is the next midnight's, and nothing comes before it.
    await scheduler.advanceTo(at('2026-11-28T23:59:55Z'))
    expect(sent).toEqual([])
    await scheduler.advanceBy(10_000)
    expect(sent).toEqual([`Desk\nNothing needs a person now.\nDAILY: ${SAYS}`])
    // Once that day, however long it runs, and again the next day.
    await scheduler.advanceTo(at('2026-11-29T23:59:55Z'))
    expect(sent).toHaveLength(1)
    await scheduler.advanceBy(10_000)
    expect(sent).toHaveLength(2)
  })

  it('says what stands with it, once that day after it starts again, and the reminder counts from it', async () => {
    const first = world(at('2026-11-28T23:59:00Z'))
    const stop = first.watch.start()
    first.state.alarms = [FROZEN]
    await first.scheduler.advanceBy(11_000)
    await first.scheduler.advanceTo(at('2026-11-29T00:00:15Z'))
    expect(first.sent).toEqual([`Desk\nNEW: ${FROZEN}`, `Desk\nSTILL: ${FROZEN}\nDAILY: ${SAYS}`])
    stop()

    // The process ends, and another begins on the same store: that day's message was said.
    const second = world(0, first.store, first.scheduler)
    second.state.alarms = [FROZEN]
    second.watch.start()
    await first.scheduler.advanceTo(at('2026-11-29T02:59:00Z'))
    expect(second.sent).toEqual([])
    // Three hours after the daily message, the reminder of what still stands.
    await first.scheduler.advanceTo(at('2026-11-29T03:00:20Z'))
    expect(second.sent).toEqual([`Desk\nSTILL: ${FROZEN}`])
  })
})

/**
 * From a finding of the independent review: five ways in which an alert was lost or was false. The
 * fifth, an alarm for a statement that is seconds late on a working desk, is the status's and is
 * tested with it.
 */
describe('an alert that must not be lost, and one that must not be sent', () => {
  const CLOSED = (name: string): string =>
    `${name} is close-only (no hedge channel) and stays so until a person reopens it.`
  /** A watch on a store, in a world a test decides. Time is the scheduler's, and outlives a watch. */
  function world(store: Store = memoryStore(), scheduler = new VirtualScheduler(1_000_000)) {
    const log = memoryLogger()
    const sent: string[] = []
    const state = { alarms: [] as string[], sendFails: false }
    const watch = new AlertWatch({
      read: () => Promise.resolve(state.alarms),
      send: (text) => {
        if (state.sendFails) return Promise.reject(new Error('the webhook answered 500'))
        sent.push(text)
        return Promise.resolve()
      },
      unreadable: 'The open API does not answer.',
      scheduler,
      logger: log.logger,
      title: 'Desk',
      kept: store.slot<AlertsKept>('alert-watch'),
    })
    return { scheduler, log, sent, state, watch, store }
  }

  it('says again at its next look what it could not send, and not three hours later', async () => {
    const { scheduler, sent, state, watch, log } = world()
    watch.start()
    state.alarms = ['The risk kernel is not running: nothing settles.']
    state.sendFails = true
    await scheduler.advanceBy(25_000)
    expect(sent).toEqual([])
    expect(
      log.lines.filter((line) => line.event === 'an alert could not be sent').length,
    ).toBeGreaterThanOrEqual(2)
    // The webhook answers again: the alarm is still new to the person, and is said as new.
    state.sendFails = false
    await scheduler.advanceBy(10_000)
    expect(sent).toEqual(['Desk\nNEW: The risk kernel is not running: nothing settles.'])
    // And an alarm that ended while nothing could be sent is not said at all.
    state.sendFails = true
    state.alarms = [...state.alarms, 'The relayer is not running: nothing reaches the chain.']
    await scheduler.advanceBy(10_000)
    state.alarms = state.alarms.slice(0, 1)
    state.sendFails = false
    await scheduler.advanceBy(600_000)
    expect(sent).toHaveLength(1)
  })

  it('sends a list that is longer than a chat channel takes as several messages', async () => {
    const { scheduler, sent, state, watch } = world()
    watch.start()
    // Every symbol closed for want of a provider, and a difference in each: some 2,500 characters.
    state.alarms = INSTRUMENTS.flatMap((instrument) => [
      CLOSED(instrument.name),
      `Reconciliation found a difference in ${instrument.name} (position): nothing new is opened in it until it is cleared.`,
    ])
    await scheduler.advanceBy(11_000)
    expect(sent.length).toBeGreaterThan(1)
    for (const message of sent) {
      expect(message.length).toBeLessThanOrEqual(1_800)
      expect(message.startsWith('Desk\nNEW: ')).toBe(true)
    }
    // Nothing is cut in the middle, and nothing is missing.
    const lines = sent.flatMap((message) => message.split('\n').slice(1))
    expect(lines).toEqual(state.alarms.map((alarm) => `NEW: ${alarm}`))
    // A single line that is longer than a message is cut, and still goes out whole.
    const long = inMessages('Desk', [`NEW: ${'x'.repeat(4_000)}`], 1_800)
    expect(long).toHaveLength(3)
    expect(long.map((message) => message.slice(5)).join('')).toBe(`NEW: ${'x'.repeat(4_000)}`)
  })

  it('tells two providers apart by their names, and takes a figure that moved for no news', async () => {
    const { scheduler, sent, state, watch } = world()
    watch.start()
    const full = (lp: string, share: number): string =>
      `${lp} holds margin for ${share}% of what it lets the desk use: no hedge that adds to it goes there.`
    state.alarms = [full('LP-01', 81)]
    await scheduler.advanceBy(11_000)
    // The figure moves: the same alarm. A second provider: a new one, with a message of its own.
    state.alarms = [full('LP-01', 84)]
    await scheduler.advanceBy(10_000)
    expect(sent).toHaveLength(1)
    state.alarms = [full('LP-01', 84), full('LP-02', 80)]
    await scheduler.advanceBy(10_000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBe(`Desk\nNEW: ${full('LP-02', 80)}\nSTILL: ${full('LP-01', 84)}`)
    // A number that is part of a name is no figure: a number that stands by itself is one.
    expect(keyOf('LP-01 is at 81.5% after 1,200 s on day 12')).toBe(
      'LP-01 is at #% after # s on day #',
    )
    expect(keyOf('0xAb12 holds 3 of Japan 225')).toBe('0xAb12 holds # of Japan #')
  })

  it('takes what the desk asked its node for one alarm, whatever the count is by now', () => {
    const node = {
      underWay: 0,
      budget: 600,
      alarmAt: 480,
      exitsAt: 555,
      share: 150,
      callerShare: 300,
      overMinutes: 10,
      strangers: { used: 0, share: 180, turnedAway: 0 },
    }
    const first = nodeAlarm({ ...node, used: 481, turnedAway: 0 })
    expect(first).toBe(
      'The desk asked its node for 481 requests in the last 10 minutes, of the 600 it may ask. From 480 it takes from visitors only what reduces a position, protects one or gets a client out, and from 555 only what gets a client out, one account and one network address at a time. Work of visitors refused for it in those minutes: 0.',
    )
    expect(keyOf(nodeAlarm({ ...node, used: 1_204, turnedAway: 37 }))).toBe(keyOf(first))
    // A node whose plan carries more is the same alarm too.
    expect(
      keyOf(nodeAlarm({ ...node, budget: 46_000, alarmAt: 36_800, used: 40_000, turnedAway: 2 })),
    ).toBe(keyOf(first))
  })

  it('says of a day left without a statement that it has none for good, and what to look into', () => {
    expect(leftOutAlarm([0])).toBe(
      'Day 0 was left without a statement onchain, for good: when reconciliation came to post it, the simulated providers kept no statement of that day. The next statement goes out as usual. Look into why: a reconciliation that was away for days, or a simulator that began after the day had ended.',
    )
    expect(leftOutAlarm([6, 5])).toMatch(
      /^Days 5, 6 were left without a statement onchain, for good: when reconciliation came to post them, the simulated providers kept no statement of those days\./,
    )
  })

  it('takes what strangers asked the node for one alarm too, and another than the desk', () => {
    const node = {
      used: 300,
      underWay: 0,
      budget: 600,
      alarmAt: 480,
      exitsAt: 555,
      share: 150,
      callerShare: 300,
      overMinutes: 10,
      turnedAway: 0,
    }
    const first = strangersAlarm({ ...node, strangers: { used: 180, share: 180, turnedAway: 3 } })
    expect(first).toBe(
      'Accounts that hold nothing at the desk, such as addresses that never deposited, and requests whose signer the desk cannot tell had the desk ask its node for 180 of the 180 requests they may have together in the last 10 minutes, and 3 of their requests waited for room. Until there is room, a first deposit of a wallet the desk cannot vouch for and the first look at a new account wait. The faucet has its own hour, and an account that holds a position or collateral at the desk is not held back by it, nor is what gets an account out that holds anything there.',
    )
    expect(
      keyOf(strangersAlarm({ ...node, strangers: { used: 179, share: 180, turnedAway: 41 } })),
    ).toBe(keyOf(first))
    expect(keyOf(first)).not.toBe(
      keyOf(nodeAlarm({ ...node, strangers: { used: 0, share: 180, turnedAway: 0 } })),
    )
  })

  it('says nothing a second time when the watch starts again, and says when what stood is over', async () => {
    const first = world()
    first.watch.start()
    first.state.alarms = [
      CLOSED('Toyota Motor'),
      'The risk kernel is not running: nothing settles.',
    ]
    await first.scheduler.advanceBy(11_000)
    expect(first.sent).toHaveLength(1)

    // The process ends, and another begins on the same store a minute later.
    const second = world(first.store, first.scheduler)
    second.state.alarms = [...first.state.alarms]
    await first.scheduler.advanceBy(60_000)
    second.watch.start()
    await second.scheduler.advanceBy(600_000)
    expect(second.sent).toEqual([])
    // One of the two is over: that is news, and what still stands is said with it.
    second.state.alarms = [CLOSED('Toyota Motor')]
    await second.scheduler.advanceBy(10_000)
    expect(second.sent).toEqual([
      `Desk\nOVER: The risk kernel is not running: nothing settles.\nSTILL: ${CLOSED('Toyota Motor')}`,
    ])
    // And the reminder comes three hours after it was last said, by the watch before or by this one.
    await second.scheduler.advanceBy(3 * 3_600_000)
    expect(second.sent).toHaveLength(2)
    expect(second.sent[1]).toBe(`Desk\nSTILL: ${CLOSED('Toyota Motor')}`)
  })
})
