import { localAccount } from '@desk/localchain'
import { USD_UNITS } from '@desk/params'
import { declarationText, DECLARE_FIRST, NOT_IN_THE_UNITED_STATES } from '@desk/sdk'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, serveApi, type ApiServer, type DeskApi, type DeskClient } from '../src/index.ts'
import type { Country } from '../src/api/where.ts'
import { FX, Harness } from './harness.ts'

// As the pinned release of the country file lists them.
const IN_THE_US = '12.0.0.1'
const ALSO_IN_THE_US = '12.0.0.2'
const IN_THE_US_V6 = '2601::1'
const ELSEWHERE = '133.1.0.1'
/** A private address: as a desk on one's own machine sees every caller. */
const NOT_KNOWN = '10.1.2.3'

/**
 * The open API takes no order that opens a position from a network address in the United States, and none of an
 * account that has not declared that its owner is not a U.S. person and not in the United States. What an order
 * closes is taken all the same, from anywhere, and so are a request to close, a withdrawal and the faucet. The
 * desk's own labelled bots open wherever the drills need them.
 */
describe('nothing opens from the United States, nor before its account has declared', () => {
  const h = new Harness()
  let alice: DeskClient
  let bob: DeskClient
  let carol: DeskClient

  const declarationOf = async (
    client: DeskClient | PrivateKeyAccount,
    signer: PrivateKeyAccount = 'account' in client ? client.account : client,
  ): Promise<unknown> => {
    const message = declarationText(client.address, h.api.config().chainId)
    return h.asJson({ account: client.address, signature: await signer.signMessage({ message }) })
  }
  const send = async (
    api: DeskApi,
    client: DeskClient,
    how: { readonly isBuy: boolean; readonly size?: bigint; readonly reduceOnly?: boolean },
    from: string,
    where: Country,
  ) => h.world.during(api.order(await h.orderOf(client.account, how), from, where), 3_000)
  const held = async (client: DeskClient): Promise<bigint> =>
    (await h.api.account(client.address)).positions.find((one) => one.symbolId === FX)?.size ?? 0n
  const filledOf = (result: {
    readonly status: string
    readonly fills?: readonly { size: bigint }[]
  }) => (result.fills ?? []).reduce((sum, fill) => sum + fill.size, 0n)

  beforeAll(async () => {
    await h.start()
    alice = await h.world.client('trader: alice of the declarations')
    bob = await h.world.client('trader: bob of the declarations')
    carol = await h.world.client('trader: carol of the declarations')
  }, 180_000)

  afterAll(async () => {
    await h.stop()
  })

  it('refuses an opening of an account that has not declared, and says what to do', async () => {
    const result = await send(h.api, bob, { isBuy: true }, ELSEWHERE, 'elsewhere')
    expect(result).toMatchObject({
      status: 'rejected',
      reason: 'DECLARATION_NEEDED',
      detail: DECLARE_FIRST,
    })
    expect((await h.api.account(bob.address)).declaredAtMs).toBeNull()
    // Once the account is read, another such order is refused from what is kept, at no cost.
    const before = h.asked()
    const again = await send(h.api, bob, { isBuy: true }, ELSEWHERE, 'elsewhere')
    expect(again).toMatchObject({ status: 'rejected', reason: 'DECLARATION_NEEDED' })
    expect(h.asked()).toBe(before)
  })

  it('takes a declaration that the account signed, once, and asks the node nothing for it', async () => {
    const before = h.asked()
    const at = h.world.chain.scheduler.now()
    expect(h.api.declare(await declarationOf(alice), ELSEWHERE, 'elsewhere')).toEqual({
      account: alice.address,
      declaredAtMs: at,
    })
    await h.world.chain.scheduler.advanceBy(5_000)
    // Given again, it stands at the time of the first.
    expect(h.api.declare(await declarationOf(alice), ELSEWHERE, 'elsewhere').declaredAtMs).toBe(at)
    expect(h.asked()).toBe(before)
    expect((await h.api.account(alice.address)).declaredAtMs).toBe(at)
    expect(h.world.stack.engine.declarations.at(alice.address)).toBe(at)
  })

  it('takes one that a session key of the account signed', async () => {
    const key = localAccount('a session key of carol of the declarations')
    const started = await h.world.during(carol.startSession(key, 10n ** 12n), 3_000)
    expect(started.status).toBe('success')
    expect(h.world.stack.engine.signsFor(carol.address, key.address)).toBe(true)
    expect(h.api.declare(await declarationOf(carol, key), ELSEWHERE, 'elsewhere')).toMatchObject({
      account: carol.address,
    })
  })

  it('takes none from the United States, none that another key signed, and none of an account that has not deposited', async () => {
    expect(() => h.api.declare({}, ELSEWHERE, 'elsewhere')).toThrow(/account/)
    const fromThere = await declarationOf(bob)
    expect(() => h.api.declare(fromThere, IN_THE_US, 'US')).toThrow(
      /^opening positions is not available in the United States, and no declaration is taken from there$/,
    )
    const stranger = localAccount('a key that is not bob of the declarations')
    const byAStranger = await declarationOf(bob, stranger)
    expect(() => h.api.declare(byAStranger, ELSEWHERE, 'elsewhere')).toThrow(
      /^a declaration is taken for an account that has deposited, signed by its own key or by a session key of it that the desk knows$/,
    )
    // Of another chain: the words name the chain.
    const elsewhereOnChain = h.asJson({
      account: bob.address,
      signature: await bob.account.signMessage({ message: declarationText(bob.address, 1) }),
    })
    expect(() => h.api.declare(elsewhereOnChain, ELSEWHERE, 'elsewhere')).toThrow(/deposited/)
    const nobody = localAccount('an account of the declarations that never deposited')
    const ofNobody = await declarationOf(nobody)
    expect(() => h.api.declare(ofNobody, ELSEWHERE, 'elsewhere')).toThrow(/deposited/)
    expect(h.world.stack.engine.declarations.at(bob.address)).toBeUndefined()
  })

  it('opens once the account has declared, from elsewhere and from an address of no known country, which is counted', async () => {
    const opened = await send(h.api, alice, { isBuy: true, size: 20_000n }, ELSEWHERE, 'elsewhere')
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    const counted = h.api.fromNoKnownCountry()
    const more = await send(h.api, alice, { isBuy: true, size: 1_000n }, NOT_KNOWN, 'unknown')
    expect(more.status, more.status === 'rejected' ? more.detail : '').toBe('filled')
    expect(h.api.fromNoKnownCountry()).toBe(counted + 1)
    expect(await held(alice)).toBe(21_000n)
  })

  it('from the United States: nothing opens, and what reduces is taken', async () => {
    const more = await send(h.api, alice, { isBuy: true, size: 5_000n }, IN_THE_US, 'US')
    expect(more).toMatchObject({
      status: 'rejected',
      reason: 'UNITED_STATES',
      detail: NOT_IN_THE_UNITED_STATES,
    })
    expect(await held(alice)).toBe(21_000n)
    // A sale that only reduces, sent as an ordinary order.
    const less = await send(h.api, alice, { isBuy: false, size: 6_000n }, IN_THE_US, 'US')
    expect(less.status, less.status === 'rejected' ? less.detail : '').toBe('filled')
    expect(filledOf(less)).toBe(6_000n)
    expect(await held(alice)).toBe(15_000n)
    // A sale past the position: what closes is filled, and nothing opens on the other side.
    const past = await send(h.api, alice, { isBuy: false, size: 20_000n }, IN_THE_US, 'US')
    expect(past).toMatchObject({
      status: 'filled',
      unfilled: 5_000n,
      rest: { reason: 'UNITED_STATES', detail: NOT_IN_THE_UNITED_STATES },
    })
    expect(filledOf(past)).toBe(15_000n)
    expect(await held(alice)).toBe(0n)
  })

  it('from the United States: a close that only reduces, a request to close and a withdrawal are taken', async () => {
    const opened = await send(h.api, alice, { isBuy: true, size: 10_000n }, ELSEWHERE, 'elsewhere')
    expect(opened.status).toBe('filled')
    const reduced = await send(
      h.api,
      alice,
      { isBuy: false, size: 4_000n, reduceOnly: true },
      IN_THE_US_V6,
      'US',
    )
    expect(reduced.status, reduced.status === 'rejected' ? reduced.detail : '').toBe('filled')
    expect(await held(alice)).toBe(6_000n)
    expect(
      await h.outcome(h.api.requestClose(await h.closeRequestOf(alice, FX, true), IN_THE_US)),
    ).toBe('taken')
    expect(
      await h.outcome(
        h.api.requestWithdraw((await h.withdrawalOf(alice, USD_UNITS)).body, IN_THE_US),
      ),
    ).toBe('taken')
  })

  it("lets the desk's own labelled bots open from anywhere, without a declaration", async () => {
    const bot = await h.world.client('bot: one of the declarations')
    const own = apiOf(h.world.stack, {
      bots: new Set([bot.address.toLowerCase()]),
      team: new Set(),
    })
    const result = await send(own, bot, { isBuy: true, size: 1_000n }, IN_THE_US, 'US')
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  })

  describe('over HTTP, behind the proxy that names the caller, as on the host', () => {
    let server: ApiServer
    let plain: ApiServer
    /** An account that has declared, and holds nothing yet. */
    let dave: DeskClient
    /** One that has declared and holds a position, and asks over HTTP for what gets it out. */
    let erin: DeskClient
    const url = (of: ApiServer, path: string) => `http://127.0.0.1:${String(of.port)}${path}`
    const ask = async (
      of: ApiServer,
      path: string,
      headers: Record<string, string>,
      body?: unknown,
    ): Promise<{ readonly status: number; readonly body: unknown }> => {
      const response = await h.world.during(
        fetch(url(of, path), {
          method: body === undefined ? 'GET' : 'POST',
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        3_000,
      )
      const answer: unknown = await response.json()
      return { status: response.status, body: answer }
    }
    /** Every other header in which a caller could name an address, each naming another country. */
    const spoofed = (address: string): Record<string, string> => ({
      'x-forwarded-for': address,
      'x-real-ip': address,
      'cf-connecting-ip': address,
      forwarded: `for=${address}`,
    })

    beforeAll(async () => {
      const common = {
        api: h.api,
        onHistory: () => undefined,
        port: 0,
        host: '127.0.0.1',
        scheduler: h.world.chain.scheduler,
        logger: h.world.stack.logger,
      }
      server = await serveApi({ ...common, clientAddressHeader: 'fly-client-ip' })
      plain = await serveApi(common)
      dave = await h.world.client('trader: dave of the declarations')
      erin = await h.world.client('trader: erin of the declarations')
      for (const client of [dave, erin]) {
        expect(h.api.declare(await declarationOf(client), ELSEWHERE, 'elsewhere')).toMatchObject({
          account: client.address,
        })
      }
      const opened = await send(h.api, erin, { isBuy: true, size: 2_000n }, ELSEWHERE, 'elsewhere')
      expect(opened.status).toBe('filled')
    }, 60_000)

    afterAll(async () => {
      await server.close()
      await plain.close()
    })

    it("says whether an opening is taken from where the request came from, by the proxy's header alone", async () => {
      expect(await ask(server, '/v1/here', { 'fly-client-ip': IN_THE_US })).toEqual({
        status: 200,
        body: { opens: false },
      })
      expect(await ask(server, '/v1/here', { 'fly-client-ip': IN_THE_US_V6 })).toEqual({
        status: 200,
        body: { opens: false },
      })
      expect(
        await ask(server, '/v1/here', { 'fly-client-ip': ELSEWHERE, ...spoofed(IN_THE_US) }),
      ).toEqual({ status: 200, body: { opens: true } })
      expect(
        await ask(server, '/v1/here', { 'fly-client-ip': IN_THE_US, ...spoofed(ELSEWHERE) }),
      ).toEqual({ status: 200, body: { opens: false } })
      // A server that is told of no proxy goes by the connection, whatever a header says: here a private address.
      expect(await ask(plain, '/v1/here', { 'fly-client-ip': IN_THE_US })).toEqual({
        status: 200,
        body: { opens: true },
      })
    })

    it('refuses a request whose header names more than one address, in either order, and takes one address with blanks around it', async () => {
      for (const list of [
        `${ELSEWHERE}, ${IN_THE_US}`,
        `${IN_THE_US}, ${ELSEWHERE}`,
        `${ELSEWHERE},${ELSEWHERE}`,
      ]) {
        expect(await ask(server, '/v1/here', { 'fly-client-ip': list }), list).toMatchObject({
          status: 400,
          body: { error: { code: 'INVALID_REQUEST' } },
        })
      }
      // An order sent so is refused before anything is asked of it.
      const order = await ask(
        server,
        '/v1/orders',
        { 'fly-client-ip': `${ELSEWHERE}, ${IN_THE_US}` },
        await h.orderOf(dave.account, { isBuy: true, size: 1_000n }),
      )
      expect(order).toMatchObject({ status: 400, body: { error: { code: 'INVALID_REQUEST' } } })
      expect(await ask(server, '/v1/here', { 'fly-client-ip': ` ${IN_THE_US} , ` })).toEqual({
        status: 200,
        body: { opens: false },
      })
    })

    it('refuses an opening from the United States, whatever else a request says, and takes one from elsewhere', async () => {
      const fromThere = await ask(
        server,
        '/v1/orders',
        { 'fly-client-ip': IN_THE_US, ...spoofed(ELSEWHERE) },
        await h.orderOf(dave.account, { isBuy: true, size: 1_000n }),
      )
      expect(fromThere).toMatchObject({
        status: 200,
        body: { status: 'rejected', reason: 'UNITED_STATES', detail: NOT_IN_THE_UNITED_STATES },
      })
      const fromElsewhere = await ask(
        server,
        '/v1/orders',
        { 'fly-client-ip': ELSEWHERE, ...spoofed(IN_THE_US) },
        await h.orderOf(dave.account, { isBuy: true, size: 1_000n }),
      )
      expect(fromElsewhere, JSON.stringify(fromElsewhere.body)).toMatchObject({
        status: 200,
        body: { status: 'filled' },
      })
    })

    it('refuses an opening of an account that has not declared, and takes no declaration from the United States', async () => {
      const order = await ask(
        server,
        '/v1/orders',
        { 'fly-client-ip': ELSEWHERE },
        await h.orderOf(bob.account, { isBuy: true, size: 1_000n }),
      )
      expect(order).toMatchObject({
        status: 200,
        body: { status: 'rejected', reason: 'DECLARATION_NEEDED', detail: DECLARE_FIRST },
      })
      const declared = await ask(
        server,
        '/v1/declarations',
        { 'fly-client-ip': IN_THE_US, ...spoofed(ELSEWHERE) },
        await declarationOf(bob),
      )
      expect(declared).toMatchObject({ status: 400, body: { error: { code: 'INVALID_REQUEST' } } })
      const taken = await ask(
        server,
        '/v1/declarations',
        { 'fly-client-ip': ELSEWHERE },
        await declarationOf(bob),
      )
      expect(taken).toMatchObject({ status: 200, body: { account: bob.address } })
    })

    it('takes a withdrawal and a request to close from the United States', async () => {
      const withdrawal = await ask(
        server,
        '/v1/withdrawals',
        { 'fly-client-ip': ALSO_IN_THE_US },
        (await h.withdrawalOf(erin, USD_UNITS)).body,
      )
      expect(withdrawal, JSON.stringify(withdrawal.body)).toMatchObject({ status: 200 })
      const close = await ask(
        server,
        '/v1/close-requests',
        { 'fly-client-ip': ALSO_IN_THE_US },
        await h.closeRequestOf(erin, FX, true),
      )
      expect(close, JSON.stringify(close.body)).toMatchObject({ status: 200 })
    })
  })
})
