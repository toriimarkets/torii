import type { Address } from 'viem'
import { describe, expect, it } from 'vitest'
import { KeptAccounts, TooBusyError } from '../src/api/kept.ts'

/**
 * The open API reads the chain for sixty accounts a minute. One allowance for everybody
 * would be one caller's to use up: ten made-up addresses a second, and nobody's account is
 * read any more. So part of the minute is kept for the accounts the desk itself marked as
 * changed, and of the rest one caller gets a few.
 */
const made = (number: number): Address => `0x${number.toString(16).padStart(40, '0')}`

function kept() {
  let nowMs = 1_000_000
  const reads: Address[] = []
  const accounts = new KeptAccounts<number>(
    (account) => {
      reads.push(account)
      return Promise.resolve(reads.length)
    },
    () => nowMs,
  )
  return {
    accounts,
    reads,
    pass: (ms: number) => {
      nowMs += ms
    },
  }
}

const busy = (ask: () => unknown): boolean => {
  try {
    ask()
    return false
  } catch (error) {
    if (error instanceof TooBusyError) return true
    throw error
  }
}

describe('the reads of accounts in a minute', () => {
  it('one caller with made-up addresses gets a few of them, and the others are still answered', async () => {
    const { accounts, reads, pass } = kept()
    // A real client was read a while ago, and has just filled an order.
    await accounts.get(made(1), 'the client')
    pass(120_000)
    // Ten made-up addresses a second from one caller, for ten minutes.
    let refused = 0
    let strangerNumber = 100
    let newWalletsAnswered = 0
    for (let second = 0; second < 600; second += 1) {
      for (let one = 0; one < 10; one += 1) {
        strangerNumber += 1
        if (busy(() => accounts.get(made(strangerNumber), 'the stranger'))) refused += 1
      }
      // Every third second a new wallet looks at its own account for the first time.
      if (second % 3 === 0) {
        const wallet = `visitor ${second}`
        if (!busy(() => accounts.get(made(1_000_000 + second), wallet))) newWalletsAnswered += 1
      }
      // The client's fill of second 30 is shown at once.
      if (second === 30) {
        accounts.changed(made(1))
        expect(await accounts.get(made(1), 'the client')).toBe(reads.length)
        expect(reads.at(-1)).toBe(made(1))
      }
      pass(1_000)
    }
    // The stranger got twelve reads a minute, a hundred and thirty-odd in ten minutes, of six thousand asked for.
    expect(6_000 - refused).toBeLessThanOrEqual(132)
    // Twenty new wallets a minute came, and the minute had room for them beside the stranger.
    expect(newWalletsAnswered).toBe(200)
    expect(accounts.readsLastMinute).toBeLessThanOrEqual(60)
  })

  it('keeps part of the minute for accounts the desk marked as changed, whoever uses up the rest', async () => {
    const { accounts, reads } = kept()
    for (let one = 0; one < 30; one += 1) await accounts.get(made(one), `client ${one}`)
    // Many callers, each inside its own share, use up everything that is not kept back.
    for (let one = 0; one < 200; one += 1) {
      busy(() => accounts.get(made(10_000 + one), `caller ${one % 50}`))
    }
    expect(accounts.readsLastMinute).toBe(40)
    expect(busy(() => accounts.get(made(99_999), 'one more'))).toBe(true)
    // Twenty accounts fill an order each: each is read again in the same minute.
    const before = reads.length
    for (let one = 0; one < 20; one += 1) {
      accounts.changed(made(one))
      await accounts.get(made(one), `client ${one}`)
    }
    expect(reads.length - before).toBe(20)
    expect(accounts.readsLastMinute).toBe(60)
    // Past sixty nothing is read. An account that was read before is shown as it was.
    accounts.changed(made(25))
    const shown = await accounts.get(made(25), 'client 25')
    expect(reads.length - before).toBe(20)
    expect(shown).toBe(26)
  })

  // From the independent review's check of the first fix: four callers, each inside its own share, used
  // up everything that is not kept back, and 191 of 200 new wallets were answered BUSY.
  it('reads a new account that the desk has just touched, while many callers use up the rest', () => {
    const { accounts, reads, pass } = kept()
    let refused = 0
    let newcomers = 0
    for (let tenth = 1; tenth <= 1_200; tenth += 1) {
      pass(100)
      // Four strangers, ten made-up addresses a second between them.
      busy(() => accounts.get(made(1_000_000 + tenth), `stranger ${tenth % 4}`))
      if (tenth % 30 !== 0) continue
      // Every three seconds a new wallet takes the faucet's grant, and its page asks for the account.
      const wallet = made(2_000_000 + tenth)
      accounts.changed(wallet)
      newcomers += 1
      if (busy(() => accounts.get(wallet, `newcomer ${tenth}`))) refused += 1
      else expect(reads.at(-1)).toBe(wallet)
    }
    expect(newcomers).toBe(40)
    expect(refused).toBe(0)
    // A wallet the desk did not touch has no such place: it waits with the others.
    expect(busy(() => accounts.get(made(3_000_000), 'somebody else'))).toBe(true)
  })

  it('does not take every account for changed when everything is marked at once', async () => {
    const { accounts, reads } = kept()
    // Forty accounts were read a moment ago, which is all that a minute has for accounts that are not marked.
    for (let one = 0; one < 40; one += 1) await accounts.get(made(one))
    const before = reads.length
    accounts.changedAll()
    // Marked all at once they are read again like any account, by the caller's share: not from what is kept back.
    for (let one = 0; one < 40; one += 1) await accounts.get(made(one), 'the stranger')
    expect(reads.length - before).toBe(0)
  })

  it("counts the desk's own code by the minute and not by caller", async () => {
    const { accounts, reads } = kept()
    for (let one = 0; one < 45; one += 1) busy(() => accounts.get(made(one)))
    expect(reads).toHaveLength(40)
    await expect(accounts.get(made(3))).resolves.toBe(4)
  })
})

describe("a read that the chain's events asked for", () => {
  it('counts only if it is of their block or later: one of an older block is shown, and read again', async () => {
    let nowMs = 1_000_000
    // The node of the reads answers at a block that the test sets: it may be behind the node of the events.
    let block = 100n
    let reads = 0
    const accounts = new KeptAccounts<{ readonly block: bigint; readonly read: number }>(
      () => {
        reads += 1
        return Promise.resolve({ block, read: reads })
      },
      () => nowMs,
      {},
      (value) => value.block,
    )
    expect(await accounts.get(made(1))).toEqual({ block: 100n, read: 1 })
    // An event of block 105 says the account changed. The node of the reads is still at block 103.
    block = 103n
    accounts.changed(made(1), 105n)
    expect(await accounts.get(made(1))).toEqual({ block: 103n, read: 2 })
    // That read is shown, and the next ask reads again, until a read is of the event's block or later.
    nowMs += 1_000
    block = 105n
    expect(await accounts.get(made(1))).toEqual({ block: 105n, read: 3 })
    expect(await accounts.get(made(1))).toEqual({ block: 105n, read: 3 })
    expect(reads).toBe(3)
  })
})
