import { localAccount } from '@desk/localchain'
import { DEMO } from '@desk/params'
import { hashSession } from '@desk/sdk'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/**
 * A session key through the desk.
 *
 * The relayer pays for the registration of a session key, and a wallet costs nothing to make. One network
 * address registered 36 keys for made-up wallets in 74 seconds, through the open API: each was a
 * transaction of the relayer's, and each read of a made-up account came out of the share of the budget
 * that all work of strangers has together, until a newcomer's grant of the faucet was refused. So the desk
 * registers a key only for a wallet that has had the faucet's grant or holds a deposit, and at most three
 * in any hour for the requests of one network address. A wallet with gas of its own registers more on the
 * settlement contract itself.
 */
describe('a session key through the desk', () => {
  let world: World
  let api: DeskApi
  let number = 0

  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  const outcomeOf = (work: Promise<{ readonly status: string }>): Promise<string> =>
    work.then(
      (result) => result.status,
      (error: unknown) =>
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    )
  /** Asks the desk to register a new key for a wallet, from a network address. */
  const register = async (wallet: PrivateKeyAccount, from: string): Promise<string> => {
    const session = {
      trader: wallet.address,
      key: localAccount(`a session key ${(number += 1)}`).address,
      validUntil: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 3_600),
      maxNotionalPerOrder: 1_000_000_000n,
    }
    const signature = await wallet.sign({
      hash: hashSession(world.stack.domains.settlement, session),
    })
    return outcomeOf(world.during(api.session(asJson({ session, signature }), from), 2_000))
  }
  /** A wallet that has had the faucet's grant, through the desk. */
  const granted = async (label: string): Promise<PrivateKeyAccount> => {
    const wallet = localAccount(label)
    const grant = await world.during(api.faucet({ address: wallet.address }, '192.0.2.99'), 2_000)
    expect(grant.status).toBe('success')
    return wallet
  }

  beforeAll(async () => {
    world = await startWorld()
    // The faucet's own hour is not what is played here.
    api = apiOf(world.stack, undefined, {
      faucetGrantsAnHour: 1_000,
      faucetGrantsOfOneSourceAnHour: 1_000,
    })
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is registered for a wallet that has had the faucet’s grant, and for none that has had no grant and holds no deposit', async () => {
    expect(await register(localAccount('a wallet that nobody funded'), '192.0.2.90')).toContain(
      "only for a wallet that has had the faucet's grant or holds a deposit",
    )
    expect(await register(await granted('a wallet with its grant'), '192.0.2.90')).toBe('success')
  })

  it('is registered three times an hour at the most for the requests of one network address', async () => {
    expect(DEMO.sessionKeysOfOneSourceAnHour).toBe(3)
    const from = '192.0.2.91'
    const outcomes: string[] = []
    for (let one = 0; one < 4; one += 1) {
      outcomes.push(await register(await granted(`a wallet of one network address ${one}`), from))
    }
    expect(outcomes.slice(0, 3)).toEqual(['success', 'success', 'success'])
    expect(outcomes[3]).toContain('TurnedAwayError')
    expect(outcomes[3]).toContain(
      'has had the 3 session keys the desk registers for one network address in an hour',
    )
    // Another network address has its own three.
    expect(await register(await granted('a wallet of another network address'), '192.0.2.92')).toBe(
      'success',
    )
  })

  it('keeps one network address with made-up wallets to three tries an hour, and a newcomer has its grant', async () => {
    const from = '192.0.2.93'
    const outcomes: string[] = []
    for (let one = 0; one < 36; one += 1) {
      outcomes.push(await register(localAccount(`a made-up wallet ${one}`), from))
    }
    // Three were looked at, and refused for want of a grant or a deposit. The rest cost nothing.
    const refused = outcomes.filter((one) =>
      one.includes("only for a wallet that has had the faucet's grant"),
    )
    const turnedAway = outcomes.filter((one) => one.includes('TurnedAwayError'))
    expect(refused).toHaveLength(3)
    expect(turnedAway).toHaveLength(33)
    // A newcomer from elsewhere has its grant, and then its key.
    const newcomer = await granted('a newcomer after the made-up wallets')
    expect(await register(newcomer, '192.0.2.94')).toBe('success')
  })
})
