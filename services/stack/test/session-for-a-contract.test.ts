import { localAccount } from '@desk/localchain'
import {
  hashCloseRequest,
  hashMarginAdd,
  hashOrder,
  hashSession,
  hashSessionRevoke,
  hashWithdraw,
  type Order,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex, type Address, type Hex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/**
 * Two traders that are contracts and answer by the block. `isValidSignature` says yes when the
 * block's number is even (EVEN) or odd (ODD), whatever it is asked, and otherwise burns all the
 * gas it is handed. Written by hand:
 *
 *   NUMBER PUSH1 1 AND [ISZERO] PUSH1 no JUMPI  PUSH4 1626ba7e PUSH1 e0 SHL PUSH1 0 MSTORE
 *   PUSH1 20 PUSH1 0 RETURN  no: JUMPDEST PUSH1 no JUMP
 */
const EVEN: Address = '0x00000000000000000000000000000000000e7e70'
const ODD: Address = '0x00000000000000000000000000000000000000dd'
const EVEN_CODE: Hex = '0x43600116601757631626ba7e60e01b60005260206000f35b601756'
const ODD_CODE: Hex = '0x4360011615601857631626ba7e60e01b60005260206000f35b601856'
const made = (number: number): Address => `0x${number.toString(16).padStart(40, '0')}`

/**
 * A session key for a trader that is a contract.
 *
 * The relayer pays for what it sends, and tries each transaction first as it will be sent. A trader
 * that is a contract is asked by the contracts whether it signed, and a contract can answer by the
 * block it runs in: the trial runs at the latest block and the transaction lands in a later one, so a
 * contract that says yes on an even block and no on an odd one passes every second trial and reverts
 * in its block. Anybody could have the relayer send such a registration through the open API, with
 * no key, at up to 177,065 gas each; and a registration that reverted in its block was not one of its
 * caller's refusals.
 *
 * Now the open API asks the node whether the trader has code, and the relayer sends no registration
 * for one that has: such a trader registers its key on the settlement contract itself. A request that
 * the contracts refuse in its block counts among its caller's refusals, as one refused in its trial
 * does. From a lead of the independent review.
 */
describe('a session key for a trader that is a contract', () => {
  let world: World
  let api: DeskApi

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const sent = (label: string): number =>
    said('transaction sent').filter((line) => line.fields.label === label).length
  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  const outcomeOf = (work: Promise<{ readonly status: string }>): Promise<string> =>
    work.then(
      (result) => result.status,
      (error: unknown) =>
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    )
  /** The next instant just after a block. */
  const afterABlock = async (): Promise<void> => {
    const now = world.chain.scheduler.now()
    await world.chain.scheduler.advanceTo(Math.floor(now / 1_000) * 1_000 + 1_100)
  }

  beforeAll(async () => {
    world = await startWorld()
    // The hour of session keys of one network address, and of the faucet's grants, is held here wide: what
    // is played is what the contracts' answer leads to. The traders have had the faucet's grant, so that it
    // is their code that the desk refuses them for, and not their want of a grant.
    api = apiOf(world.stack, undefined, {
      sessionKeysOfOneSourceAnHour: 100,
      faucetGrantsOfOneSourceAnHour: 100,
    })
    await world.chain.test.setCode({ address: EVEN, bytecode: EVEN_CODE })
    await world.chain.test.setCode({ address: ODD, bytecode: ODD_CODE })
    await world.goTo(world.at(0, 0.1))
    for (const trader of [EVEN, ODD]) {
      const granted = await world.during(api.faucet({ address: trader }, '192.0.2.79'), 2_000)
      expect(granted.status).toBe('success')
    }
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is not sent, whatever the contract answers in a trial, and costs the relayer nothing', async () => {
    const { chain } = world
    const relayer = chain.operators.relayer.address
    const paidBefore = await chain.public.getBalance({ address: relayer })
    const registrations = sent('registerSession')
    const outcomes: string[] = []
    let key = 0x100
    // Four rounds, each signer a block after the other: one of the two is tried at a block of its yes.
    for (let round = 0; round < 4; round += 1) {
      for (const trader of [EVEN, ODD]) {
        const now = BigInt(Math.floor(chain.scheduler.now() / 1_000))
        const session = {
          trader,
          key: made((key += 1)),
          validUntil: now + 3_600n,
          maxNotionalPerOrder: 1n,
        }
        outcomes.push(
          await outcomeOf(
            world.during(api.session(asJson({ session, signature: '0x00' }), '192.0.2.80'), 2_000),
          ),
        )
      }
    }
    // Nothing was sent, and the relayer paid for nothing.
    expect(sent('registerSession')).toBe(registrations)
    expect(await chain.public.getBalance({ address: relayer })).toBe(paidBefore)
    // Each was refused before the relayer, as a trader that is a contract, and those refusals are the
    // caller's: after five in a minute it is turned away.
    for (const outcome of outcomes.slice(0, 5)) {
      expect(outcome).toContain('InvalidRequestError')
      expect(outcome).toContain('is a contract')
    }
    for (const outcome of outcomes.slice(5)) expect(outcome).toContain('TurnedAwayError')
  })

  it('a registration that its block refuses is one of its caller’s refusals', async () => {
    const outcomes: string[] = []
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // The trader has had the faucet's grant: the desk registers a key only for such a wallet.
      const trader = localAccount(`trader: a session that runs out ${attempt}`)
      const granted = await world.during(
        api.faucet({ address: trader.address }, '192.0.2.79'),
        2_000,
      )
      expect(granted.status).toBe('success')
      // Just after a block: the trial runs at a block of this second, the transaction lands in the next.
      await afterABlock()
      const now = BigInt(Math.floor(world.chain.scheduler.now() / 1_000))
      // The key's time ends in the second of the block that takes it: the trial takes it, the block not.
      const session = {
        trader: trader.address,
        key: made(0x900 + attempt),
        validUntil: now + 1n,
        maxNotionalPerOrder: 1n,
      }
      const signature = await trader.sign({
        hash: hashSession(world.stack.domains.settlement, session),
      })
      outcomes.push(
        await outcomeOf(
          world.during(api.session(asJson({ session, signature }), '192.0.2.81'), 2_000),
        ),
      )
    }
    // Five reverted in their block, and the sixth was not tried: the caller is turned away for a minute.
    expect(outcomes.slice(0, 5)).toEqual([
      'reverted',
      'reverted',
      'reverted',
      'reverted',
      'reverted',
    ])
    expect(outcomes[5]).toContain('TurnedAwayError')
  })

  it('has no retirement of a key that the contract signed itself sent either, and the relayer pays nothing', async () => {
    const { chain } = world
    const relayer = chain.operators.relayer.address
    const paidBefore = await chain.public.getBalance({ address: relayer })
    const before = sent('revokeSessionFor')
    const outcomes: string[] = []
    let key = 0x500
    for (let round = 0; round < 6; round += 1) {
      for (const trader of [EVEN, ODD]) {
        // A network address of its own for each try: the refusals of one caller do not stop the next.
        const caller = `192.0.2.${110 + round * 2 + (trader === EVEN ? 0 : 1)}`
        const revocation = { trader, key: made((key += 1)) }
        // The desk knows the key as one of the trader's, so that what is asked is whether the trader has code.
        world.stack.engine.noteSession(trader, revocation.key, 10n ** 12n)
        outcomes.push(
          await outcomeOf(
            world.during(
              api.revokeSession(asJson({ revocation, signature: '0x00' }), caller),
              2_000,
            ),
          ),
        )
      }
    }
    // Before, the six of the trader that says yes on an odd block were sent, and reverted in their block.
    expect(sent('revokeSessionFor')).toBe(before)
    expect(await chain.public.getBalance({ address: relayer })).toBe(paidBefore)
    for (const outcome of outcomes) {
      expect(outcome).toContain('InvalidRequestError')
      expect(outcome).toContain('revokeSession on the settlement contract')
    }
  })

  it('has no retirement sent whose key is a contract, for a trader without code, and the relayer pays nothing', async () => {
    // F-15 of the review's fourth pass, from its reader's test: a signature that no key's can be read of may be the
    // key's own, which the contracts ask the key for by ERC-1271. Before, four of eight were sent and reverted.
    const { chain } = world
    const relayer = chain.operators.relayer.address
    const paidBefore = await chain.public.getBalance({ address: relayer })
    const before = sent('revokeSessionFor')
    const outcomes: string[] = []
    for (let round = 0; round < 4; round += 1) {
      for (const key of [EVEN, ODD]) {
        const trader = localAccount(`a trader without code ${round} ${key}`).address
        const caller = `192.0.2.${130 + round * 2 + (key === EVEN ? 0 : 1)}`
        // The desk knows the key as one of the trader's, so that what is asked is whether the key has code.
        world.stack.engine.noteSession(trader, key, 10n ** 12n)
        outcomes.push(
          await outcomeOf(
            world.during(
              api.revokeSession(asJson({ revocation: { trader, key }, signature: '0x00' }), caller),
              2_000,
            ),
          ),
        )
      }
    }
    expect(sent('revokeSessionFor')).toBe(before)
    expect(await chain.public.getBalance({ address: relayer })).toBe(paidBefore)
    for (const outcome of outcomes) {
      expect(outcome).toContain('InvalidRequestError: the key is a contract')
    }
  })
})

/**
 * An account that has given its address code answers for itself whether it signed, as a contract does: the
 * contracts ask it by ERC-1271, and it can answer by the block. So the relayer sends nothing that such a
 * trader's own signature authorises: a margin top-up, a request to close, the taking back of one, the retiring
 * of a session key and a withdrawal. A session key's signature is an ordinary key's, which the contracts take
 * whatever the trader answers, and what it signs is sent as before.
 */
describe('what a trader with code signed itself', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  /** Her session keys: one that signs, and one that is retired. */
  const signing = localAccount('a session key of alice, who gives her address code')
  const retired = localAccount('a second session key of alice')
  let nonce = 70_000n

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const sent = (label: string): number =>
    said('transaction sent').filter((line) => line.fields.label === label).length
  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  const deadline = (): bigint => BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600)
  const outcomeOf = (work: Promise<{ readonly status: string }>): Promise<string> =>
    work.then(
      (result) => result.status,
      (error: unknown) =>
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    )

  beforeAll(async () => {
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
    })
    api = apiOf(world.stack)
    alice = await world.client('trader: alice, who gives her address code', 5_000n)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
    for (const key of [signing, retired]) {
      const session = {
        trader: alice.address,
        key: key.address,
        validUntil: deadline() + 3_600n,
        maxNotionalPerOrder: 10_000_000_000n,
      }
      const signature = await alice.account.sign({
        hash: hashSession(world.stack.domains.settlement, session),
      })
      const registered = await world.during(
        api.session(asJson({ session, signature }), '192.0.2.90'),
        2_000,
      )
      expect(registered.status).toBe('success')
    }
    // A position in the pair, signed by the session key.
    const config = api.config()
    const ask = (await api.quotes({ symbolId: 1 })).quotes[0]?.quote.ask ?? 0n
    const order: Order = {
      trader: alice.address,
      symbolId: 1n,
      isBuy: true,
      size: 1_000n,
      worstPrice: (ask * 10_100n) / 10_000n,
      marginBps: 400n,
      reduceOnly: false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const orderSig = await signing.sign({ hash: hashOrder(config.domains.settlement, order) })
    const filled = await world.during(
      api.order(asJson({ order, signature: orderSig }), '192.0.2.90'),
      3_000,
    )
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    await api.account(alice.address)
    // Then she gives her address code that says yes on an odd block, as a delegation of her account could.
    await world.chain.test.setCode({ address: alice.address, bytecode: ODD_CODE })
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is not sent, and the relayer pays for none of it', async () => {
    const { domains } = world.stack
    const relayer = world.chain.operators.relayer.address
    const paidBefore = await world.chain.public.getBalance({ address: relayer })
    const labels = ['addMarginFor', 'requestCloseFor', 'revokeSessionFor', 'requestWithdrawFor']
    const before = labels.map(sent)
    const margin = {
      trader: alice.address,
      symbolId: 1n,
      amount: 1_000_000n,
      nonce: (nonce += 1n),
      deadline: deadline(),
    }
    const close = (asks: boolean) => ({
      trader: alice.address,
      symbolId: 1n,
      close: asks,
      nonce: (nonce += 1n),
      deadline: deadline(),
    })
    const withdrawal = {
      trader: alice.address,
      amount: 1_000_000n,
      nonce: (nonce += 1n),
      deadline: deadline(),
    }
    const asks = close(true)
    const back = close(false)
    const revocation = { trader: alice.address, key: retired.address }
    const outcomes = [
      await outcomeOf(
        world.during(
          api.addMargin(
            asJson({
              request: margin,
              signature: await alice.account.sign({
                hash: hashMarginAdd(domains.settlement, margin),
              }),
            }),
            '192.0.2.91',
          ),
          2_000,
        ),
      ),
      await outcomeOf(
        world.during(
          api.requestClose(
            asJson({
              request: asks,
              signature: await alice.account.sign({
                hash: hashCloseRequest(domains.settlement, asks),
              }),
            }),
            '192.0.2.92',
          ),
          2_000,
        ),
      ),
      await outcomeOf(
        world.during(
          api.revokeSession(
            asJson({
              revocation,
              signature: await alice.account.sign({
                hash: hashSessionRevoke(domains.settlement, revocation),
              }),
            }),
            '192.0.2.93',
          ),
          2_000,
        ),
      ),
      await outcomeOf(
        world.during(
          api.requestWithdraw(
            asJson({
              request: withdrawal,
              signature: await alice.account.sign({
                hash: hashWithdraw(domains.vault, withdrawal),
              }),
            }),
            '192.0.2.94',
          ),
          2_000,
        ),
      ),
    ]
    for (const outcome of outcomes)
      expect(outcome).toMatch(
        /^InvalidRequestError: the trader is a contract, or an account with code/,
      )
    expect(outcomes[3]).toContain('requestWithdraw on the vault')
    expect(labels.map(sent)).toEqual(before)
    expect(await world.chain.public.getBalance({ address: relayer })).toBe(paidBefore)
    // What her session key signs is sent, as for anybody: a top-up, a request to close and its taking back.
    const keyMargin = { ...margin, nonce: (nonce += 1n) }
    expect(
      await outcomeOf(
        world.during(
          api.addMargin(
            asJson({
              request: keyMargin,
              signature: await signing.sign({ hash: hashMarginAdd(domains.settlement, keyMargin) }),
            }),
            '192.0.2.95',
          ),
          2_000,
        ),
      ),
    ).toBe('success')
    expect(
      await outcomeOf(
        world.during(
          api.requestClose(
            asJson({
              request: asks,
              signature: await signing.sign({ hash: hashCloseRequest(domains.settlement, asks) }),
            }),
            '192.0.2.95',
          ),
          2_000,
        ),
      ),
    ).toBe('success')
    expect(
      await outcomeOf(
        world.during(
          api.requestClose(
            asJson({
              request: back,
              signature: await signing.sign({ hash: hashCloseRequest(domains.settlement, back) }),
            }),
            '192.0.2.95',
          ),
          2_000,
        ),
      ),
    ).toBe('success')
    // And a key retires itself with its own signature.
    expect(
      await outcomeOf(
        world.during(
          api.revokeSession(
            asJson({
              revocation,
              signature: await retired.sign({
                hash: hashSessionRevoke(domains.settlement, revocation),
              }),
            }),
            '192.0.2.95',
          ),
          2_000,
        ),
      ),
    ).toBe('success')
  })
})
