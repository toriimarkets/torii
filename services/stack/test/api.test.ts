import { localAccount } from '@desk/localchain'
import { APP_NAME, DEMO, INSTRUMENTS, SESSION_PHASES, STARTING_VALUES, USD_JPY } from '@desk/params'
import {
  hashOrder,
  hashPermit,
  hashQuote,
  hashSession,
  InvalidRequestError,
  signerOf,
  type Order,
} from '@desk/sdk'
import { limitLockDrill } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  apiOf,
  serveApi,
  toJson,
  type ApiServer,
  type DeskApi,
  type DeskClient,
} from '../src/index.ts'
import { checkApi } from '../src/process/host-check.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const TOYOTA = 3
const USD = 1_000_000n

/**
 * The open API: everything a front end asks the desk and is told. These tests are a client
 * that has nothing but the API: it reads what to sign from `config`, asks for a quote, signs
 * an order and sends it as JSON.
 */
describe('the open API', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let bot: DeskClient
  let nonce = 1_000n

  /** What JSON makes of a value: every whole number of the chain is a decimal string. */
  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))

  /** An order as a front end builds it from a quote: signed by the wallet, sent as JSON. */
  async function orderFrom(
    account: PrivateKeyAccount,
    params: {
      symbolId: number
      isBuy: boolean
      size: bigint
      worstPrice: bigint
      marginBps: bigint
    },
  ): Promise<unknown> {
    const config = api.config()
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(params.symbolId),
      isBuy: params.isBuy,
      size: params.size,
      worstPrice: params.worstPrice,
      marginBps: params.marginBps,
      reduceOnly: false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a test front end')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return asJson({ order, signature })
  }

  beforeAll(async () => {
    world = await startWorld()
    alice = await world.client('trader: alice')
    bot = await world.client('bot: one')
    // These tests ask in seconds what visitors ask in hours: fifty grants of the faucet from one address
    // in a minute, where the server lets two through, and the faucet gives thirty an hour to everybody and
    // three to one address. What the desk may ask its node, and the faucet's hour, have tests of their own.
    api = apiOf(
      world.stack,
      { bots: new Set([bot.address.toLowerCase()]), team: new Set() },
      { nodeRequestsAMinute: 6_000, faucetGrantsAnHour: 100, faucetGrantsOfOneSourceAnHour: 100 },
    )
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('says what a client needs to sign: the chain, the contracts and the typed-data domains', () => {
    const config = api.config()
    expect(config.chainId).toBe(31_337)
    expect(config.contracts.settlement).toBe(world.chain.deployment.contracts.settlement)
    expect(config.deskSigner).toBe(world.chain.deployment.operators.deskSigner)
    expect(config.domains.settlement).toMatchObject({
      chainId: 31_337,
      verifyingContract: world.chain.deployment.contracts.settlement,
    })
    expect(config.faucetAmount).toBe(5_000n * USD)
    expect(config.note).toContain('Testnet simulation')
    // What the service is called is one thing, and the name a client signs under is the deployment's own.
    expect(config.appName).toBe(APP_NAME)
    expect(config.domains.settlement.name).toBe(world.chain.deployment.name)
    expect(config.domains.vault.name).toBe(world.chain.deployment.name)
    // The phases of the simulated day, in order, with the real time each takes on this desk.
    expect(config.phases.map((phase) => phase.id)).toEqual(SESSION_PHASES.map((phase) => phase.id))
    expect(config.phases.reduce((sum, phase) => sum + phase.seconds, 0)).toBeCloseTo(
      config.daySeconds,
      6,
    )
    expect(config.phases.map((phase) => phase.stocks)).toEqual([
      'open',
      'reduced',
      'open',
      'paused',
      'closeOnly',
      'closeOnly',
    ])
    // The index and the currency pair pause once, late at night.
    expect(
      config.phases.filter((phase) => phase.indexFxPauseSeconds > 0).map((phase) => phase.id),
    ).toEqual(['lateNight'])
  })

  it('lists every symbol with its state, its band, its prices and the leverage it allows', async () => {
    const view = await api.symbols()
    expect(view).toMatchObject({ day: 0, phase: 'morning' })
    expect(view.symbols.map((symbol) => symbol.id)).toEqual(INSTRUMENTS.map((one) => one.id))
    const toyota = view.symbols.find((symbol) => symbol.id === TOYOTA)
    if (!toyota?.mark || !toyota.bid || !toyota.ask) throw new Error('no prices for the stock')
    expect(toyota).toMatchObject({
      name: 'Toyota Motor',
      kind: 'stock',
      state: 'open',
      lock: null,
      opening: { open: true, why: null },
      closing: { open: true, why: null },
      stress: 0,
      quoteSizes: STARTING_VALUES.quoteSizes.stock,
    })
    expect(toyota.bid).toBeLessThan(toyota.ask)
    expect(toyota.band.low).toBeLessThan(toyota.mark)
    expect(toyota.band.high).toBeGreaterThan(toyota.mark)
    // A stock's margin reaches the far end of its band: a little over three times leverage at this price.
    expect(toyota.maxLeverageX100?.long).toBeGreaterThan(250n)
    expect(toyota.maxLeverageX100?.long).toBeLessThan(900n)
    const fx = view.symbols.find((symbol) => symbol.id === FX)
    expect(fx?.maxLeverageX100?.long).toBe(2_500n)
    // What widens each spread, as the engine prices it: in the morning session and on no alert, nothing does.
    expect(toyota.spread).toEqual(world.stack.engine.spreadOf(TOYOTA))
    expect(toyota.spread).toMatchObject({ sessionPct: 100n, eventPct: 100n })
  })

  it('signs every quote with the desk key, for the sizes it quotes and for the size asked for', async () => {
    const { deskSigner, quotes } = await api.quotes({ symbolId: TOYOTA, size: '300' })
    expect(deskSigner).toBe(world.chain.deployment.operators.deskSigner)
    expect(quotes.map(({ quote }) => quote.size)).toEqual([100n, 500n, 2_000n, 300n])
    const { settlement } = api.config().domains
    for (const { quote, signature } of quotes) {
      expect(signerOf(hashQuote(settlement, quote), signature)).toBe(deskSigner)
      expect(quote.bid).toBeGreaterThan(0n)
      expect(quote.ask).toBeGreaterThan(quote.bid)
      expect(quote.validUntil - quote.issuedAt).toBe(BigInt(STARTING_VALUES.quoteLifeMs))
    }
    expect(new Set(quotes.map(({ quote }) => quote.quoteId)).size).toBe(4)
    // A larger size costs no less to buy and pays no more to sell.
    expect(quotes[2]?.quote.ask).toBeGreaterThanOrEqual(quotes[0]?.quote.ask ?? 0n)
    expect(quotes[2]?.quote.bid).toBeLessThanOrEqual(quotes[0]?.quote.bid ?? 0n)
  })

  it('refuses a malformed request with what is wrong with it', async () => {
    await expect(api.quotes({ symbolId: 'three' })).rejects.toBeInstanceOf(InvalidRequestError)
    await expect(api.quotes({ symbolId: 99 })).rejects.toThrow('no symbol has the id 99')
    await expect(api.quotes({ symbolId: TOYOTA, size: '-5' })).rejects.toThrow(
      'size is not negative',
    )
    await expect(api.quotes([])).rejects.toThrow('the body is a JSON object')
    await expect(api.order({ order: { trader: 'nobody' }, signature: '0x' })).rejects.toThrow(
      'order.trader is an address',
    )
    await expect(api.account('0x1234')).rejects.toThrow('the address is an address')
  })

  it('takes an order built from a quote and says what became of it, and the account shows it', async () => {
    const { quotes } = await api.quotes({ symbolId: TOYOTA })
    const ask = quotes[0]?.quote.ask ?? 0n
    const symbols = await api.symbols()
    const marginBps =
      // The margin rule asks more at the order's worst price than at the mark, and a lock holds an order to
      // it there: half a per cent of price is about forty basis points of margin more.
      (symbols.symbols.find((one) => one.id === TOYOTA)?.minMarginBps?.long ?? 0n) + 100n
    const sent = await orderFrom(alice.account, {
      symbolId: TOYOTA,
      isBuy: true,
      size: 100n,
      worstPrice: (ask * 10_050n) / 10_000n,
      marginBps,
    })
    const result = await world.during(api.order(sent), 2_500)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills).toHaveLength(1)
    expect(result.fills[0]).toMatchObject({ size: 100n, opening: true })
    expect(result.fills[0]?.price).toBeLessThanOrEqual((ask * 10_050n) / 10_000n)
    await world.chain.scheduler.advanceBy(2_000)

    const account = await api.account(alice.address)
    expect(account.positions).toHaveLength(1)
    const [position] = account.positions
    expect(position).toMatchObject({ symbolId: TOYOTA, size: 100n })
    expect(position?.entryPrice).toBe(result.fills[0]?.price)
    expect(position?.bankruptcyPrice).toBeLessThan(position?.entryPrice ?? 0n)
    expect(position?.unrealised).not.toBeNull()
    expect(account.locked).toBe(position?.margin)
    expect(account.free + account.locked).toBe(5_000n * USD)
    expect(account.history[0]).toMatchObject({
      kind: 'fill',
      symbolId: TOYOTA,
      isBuy: true,
      size: 100n,
      price: result.fills[0]?.price,
      txHash: result.fills[0]?.txHash,
      opening: true,
    })
  })

  it('answers an order it does not fill with one of the fixed reasons', async () => {
    const sent = await orderFrom(alice.account, {
      symbolId: TOYOTA,
      isBuy: true,
      size: 100n,
      // A buy that accepts nothing above a tenth of the price.
      worstPrice: 3_000_000n,
      marginBps: 5_000n,
    })
    const result = await world.during(api.order(sent), 2_500)
    expect(result.status).toBe('rejected')
    expect(['PRICE_MOVED', 'HEDGE_UNAVAILABLE']).toContain(
      result.status === 'rejected' ? result.reason : '',
    )
  })

  it('shows the worst case, the three budgets and the sources behind each price', async () => {
    await world.chain.scheduler.advanceBy(6_000)
    const risk = await api.risk()
    expect(risk.capital).toBe(2_000_000n * USD)
    expect(risk.deskCapitalInVault).toBe(2_000_000n * USD)
    expect(risk.worstCase).toBeGreaterThan(0n)
    expect(risk.budgets.singleSymbol).toBe(60_000n * USD)
    expect(risk.budgets.sameDirection.budget).toBe(risk.budgets.disaster.budget)
    const toyota = risk.symbols.find((one) => one.symbolId === TOYOTA)
    // One long of 100 shares: it uses the long side's budget, by both counts.
    expect(toyota?.countedLong).toBeGreaterThan(0n)
    expect(toyota?.usedLong).toBeGreaterThan(toyota?.countedLong ?? 0n)
    expect(toyota?.usedShort).toBe(0n)
    expect(toyota?.adopted.length).toBeGreaterThanOrEqual(2)
    expect(risk.hedges.map((one) => one.assetClass)).toEqual(['fx', 'index', 'stock'])
    expect(risk.providers.map((one) => one.lpId)).toEqual(['LP-S1'])
  })

  it('on alert quotes fewer sizes, and each for half as long', async () => {
    const { stack, chain } = world
    // A kernel that has just started again holds every symbol on alert for a minute.
    stack.kill('kernel')
    await stack.start('kernel')
    await chain.scheduler.advanceBy(2_000)
    expect((await api.symbols()).symbols.find((one) => one.id === TOYOTA)).toMatchObject({
      stress: 1,
      alert: 'kernel restarted',
      quoteSizes: [100n, 500n],
    })
    const { quotes } = await api.quotes({ symbolId: TOYOTA })
    expect(quotes.map(({ quote }) => quote.size)).toEqual([100n, 500n])
    for (const { quote } of quotes) {
      expect(quote.validUntil - quote.issuedAt).toBe(BigInt(STARTING_VALUES.alertQuoteLifeMs))
    }
    await chain.scheduler.advanceBy(61_000)
    expect((await api.quotes({ symbolId: TOYOTA })).quotes).toHaveLength(3)
  })

  it('has the relayer send what a client signed: the faucet, a deposit with a permit, a session key', async () => {
    const carol = localAccount('trader: carol')
    const config = api.config()
    const faucet = await world.during(api.faucet({ address: carol.address }), 1_500)
    expect(faucet.status).toBe('success')
    expect((await api.account(carol.address)).wallet).toBe(config.faucetAmount)

    const deadline = BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600)
    const permit = {
      owner: carol.address,
      spender: config.contracts.vault,
      value: config.faucetAmount,
      nonce: await world.stack.reader.permitNonce(carol.address),
      deadline,
    }
    const deposit = await world.during(
      api.deposit(
        asJson({
          owner: carol.address,
          amount: config.faucetAmount,
          deadline,
          signature: await carol.sign({ hash: hashPermit(config.domains.collateral, permit) }),
        }),
      ),
      1_500,
    )
    expect(deposit.status).toBe('success')
    expect(await api.account(carol.address)).toMatchObject({
      free: config.faucetAmount,
      wallet: 0n,
      faucetClaimed: true,
      positions: [],
    })

    const key = localAccount('a session key of carol')
    const session = {
      trader: carol.address,
      key: key.address,
      validUntil: deadline,
      maxNotionalPerOrder: 50_000n * USD,
    }
    const registered = await world.during(
      api.session(
        asJson({
          session,
          signature: await carol.sign({ hash: hashSession(config.domains.settlement, session) }),
        }),
      ),
      1_500,
    )
    expect(registered.status).toBe('success')
    // The session key signs an order for her: no wallet prompt.
    const { quotes } = await api.quotes({ symbolId: FX })
    const sent = await orderFrom(key, {
      symbolId: FX,
      isBuy: true,
      size: 1_000n,
      worstPrice: ((quotes[0]?.quote.ask ?? 0n) * 10_020n) / 10_000n,
      marginBps: 400n,
    })
    const order = fieldsOf(sent)
    order.order.trader = carol.address
    const signed = {
      order: order.order,
      signature: await key.sign({
        hash: hashOrder(config.domains.settlement, {
          trader: carol.address,
          symbolId: 1n,
          isBuy: true,
          size: 1_000n,
          worstPrice: BigInt(order.order.worstPrice ?? '0'),
          marginBps: 400n,
          reduceOnly: false,
          expiry: BigInt(order.order.expiry ?? '0'),
          nonce: BigInt(order.order.nonce ?? '0'),
          originId: order.order.originId as `0x${string}`,
        }),
      }),
    }
    const result = await world.during(api.order(signed), 2_500)
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  })

  it('counts bots apart from clients, and in no client number', async () => {
    const filled = await world.during(
      bot.order({ symbolId: FX, isBuy: true, size: 5_000n, slippageBps: 80n }),
      2_500,
    )
    expect(filled.status).toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    const stats = api.stats()
    expect(stats.days).toHaveLength(1)
    const [day] = stats.days
    // Alice and Carol each traded once. The bot's fill is in its own column.
    expect(day).toMatchObject({
      day: 0,
      clients: { wallets: 2, fills: 2 },
      bots: { wallets: 1, fills: 1 },
    })
    expect(day?.team).toEqual({ wallets: 0, fills: 0, volume: 0n })
    expect(stats.totals.bots.volume).toBeGreaterThan(30n * USD)
    expect(stats.totals.clients.volume).toBe(day?.clients.volume)
    // Over all days a wallet is one, however often it trades.
    expect(stats.totals.clients).toMatchObject({ wallets: 2, fills: 2 })
    expect(stats.totals.bots).toMatchObject({ wallets: 1, fills: 1 })
    expect(stats.totals.team).toEqual({ wallets: 0, fills: 0, volume: 0n })
    expect(stats.note).toContain('in no client number')
  })

  it('shows the last statement, how far the hedges cover the clients, and no break', async () => {
    expect(await api.recon()).toMatchObject({ report: null, txHash: null })
    await world.goTo(world.at(1, 0.02))
    const recon = await api.recon()
    expect(recon.report).toMatchObject({ day: 0, checked: true, breaks: [] })
    // The transaction that posted it is the one the chain has: its receipt carries the statement's event.
    const receipt = await world.chain.public.getTransactionReceipt({
      hash: recon.txHash ?? '0x',
    })
    expect(receipt.status).toBe('success')
    expect(receipt.to?.toLowerCase()).toBe(world.chain.deployment.contracts.recon.toLowerCase())
    expect(recon.breaks).toEqual([])
    expect(recon.statements).toBe(1)
    // The statements of the last days, each with its transaction: one so far.
    expect(recon.recent).toEqual([
      {
        day: 0,
        reportHash: recon.report?.reportHash,
        txHash: recon.txHash,
        checked: true,
        statementLines: recon.report?.statementLines,
        breaks: 0,
        capital: recon.report?.capital.total,
      },
    ])
    expect(recon.coverage.find((one) => one.symbolId === TOYOTA)?.coverageBps).toBe(10_000n)
    // Nobody holds the index: there is nothing to cover.
    expect(recon.coverage.find((one) => one.symbolId === 2)?.coverageBps).toBeNull()
    const status = await api.status()
    expect(status).toMatchObject({ day: 1, statement: { lastDay: 0, upToDate: true }, alarms: [] })
  })

  describe('over HTTP', () => {
    let server: ApiServer
    const url = (path: string): string => `http://127.0.0.1:${server.port}${path}`

    beforeAll(async () => {
      server = await serveApi({
        api,
        onHistory: (listener) => {
          world.stack.engine.history.on(listener)
        },
        port: 0,
        host: '127.0.0.1',
        scheduler: world.chain.scheduler,
        logger: world.stack.logger,
      })
    })

    afterAll(async () => {
      await server.close()
    })

    it('answers in JSON, with every whole number of the chain as a decimal string', async () => {
      const response = await fetch(url('/v1/symbols'))
      expect(response.status).toBe(200)
      expect(response.headers.get('access-control-allow-origin')).toBe('*')
      const body = (await response.json()) as {
        symbols: { id: number; mark: string; sizeStep: string }[]
      }
      expect(body.symbols).toHaveLength(12)
      expect(body.symbols[0]?.mark).toMatch(/^\d+$/)
      expect(body.symbols[0]?.sizeStep).toBe('100')
      const account = await fetch(url(`/v1/accounts/${alice.address}`))
      const held = (await account.json()) as { positions: { size: string }[] }
      expect(held.positions[0]?.size).toBe('100')
      // The faucet's hour, which a page asks while it offers the faucet.
      const faucet = (await (await fetch(url('/v1/faucet'))).json()) as Record<string, unknown>
      expect(faucet).toEqual({
        amount: '5000000000',
        perHour: 100,
        perNetworkAddress: 100,
        lastHour: expect.any(Number) as number,
        left: expect.any(Number) as number,
        nextAtMs: null,
      })
    })

    it('answers a malformed request 400, an unknown address 404, and says nothing of what is inside', async () => {
      const bad = await fetch(url('/v1/quotes'), { method: 'POST', body: '{"symbolId":"x"}' })
      expect(bad.status).toBe(400)
      expect(await bad.json()).toEqual({
        error: {
          code: 'INVALID_REQUEST',
          message: 'symbolId is a whole number, as a decimal string',
        },
      })
      const notJson = await fetch(url('/v1/quotes'), { method: 'POST', body: 'hello' })
      expect(await notJson.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } })
      expect((await fetch(url('/v1/nothing'))).status).toBe(404)
      expect((await fetch(url('/rpc/risk.cosign'), { method: 'POST', body: '[]' })).status).toBe(
        404,
      )
      expect((await fetch(url('/health'))).status).toBe(200)
      // A chart asks for candles by the symbol and the interval in the address.
      const candles = await fetch(url(`/v1/candles/${String(TOYOTA)}/15m`))
      expect(candles.status).toBe(200)
      const drawn = (await candles.json()) as { candles: { open: string; startMs: number }[] }
      expect(drawn.candles[0]?.open).toMatch(/^\d+$/)
      expect((await fetch(url('/v1/candles/3/2m'))).status).toBe(400)
    })

    it('answers 400, not 500, to what could never be sent to a contract', async () => {
      const post = (path: string, body: unknown) =>
        fetch(url(path), { method: 'POST', body: JSON.stringify(body) })
      const invalid = async (response: Response, message: string) => {
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: { code: 'INVALID_REQUEST', message } })
      }
      const permit = `0x${'11'.repeat(32)}${'22'.repeat(32)}`
      const deposit = { owner: alice.address, amount: '1', deadline: '1', signature: `${permit}1b` }
      // A whole number that does not fit in 256 bits.
      const tooLarge = (2n ** 256n).toString()
      await invalid(
        await post('/v1/deposits', { ...deposit, amount: tooLarge }),
        'amount is out of range',
      )
      await invalid(
        await post('/v1/withdrawals', {
          request: { trader: alice.address, amount: tooLarge, nonce: '1', deadline: '1' },
          signature: '0x00',
        }),
        'request.amount is out of range',
      )
      // A permit whose last byte is no recovery value, and one that is not 65 bytes.
      await invalid(
        await post('/v1/deposits', { ...deposit, signature: `${permit}05` }),
        'signature is not a signature of a key',
      )
      await invalid(
        await post('/v1/deposits', { ...deposit, signature: '0x1234' }),
        'signature is 65 bytes of hex',
      )
      // A path that does not decode.
      await invalid(
        await fetch(url('/v1/accounts/%E0%A4%A')),
        'the address in the path does not decode',
      )
      expect(
        world.lines.filter((line) => line.event === 'a request to the open API failed'),
      ).toEqual([])
    })

    it('answers one address that asks too often 429', async () => {
      const asked = await Promise.all(
        Array.from({ length: 14 }, () =>
          fetch(url('/v1/quotes'), { method: 'POST', body: `{"symbolId":${FX}}` }),
        ),
      )
      const statuses = asked.map((response) => response.status)
      expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(10)
      expect(statuses).toContain(429)
    })

    it('counts the addresses of one IPv6 /64 as one caller, and an IPv4 address written as IPv6 as itself', async () => {
      // Behind a proxy that names the caller, as on the host.
      const behindProxy = await serveApi({
        api,
        onHistory: () => undefined,
        port: 0,
        host: '127.0.0.1',
        scheduler: world.chain.scheduler,
        logger: world.stack.logger,
        clientAddressHeader: 'fly-client-ip',
      })
      const ask = (from: string): Promise<number> =>
        fetch(`http://127.0.0.1:${behindProxy.port}/v1/quotes`, {
          method: 'POST',
          headers: { 'fly-client-ip': from },
          body: `{"symbolId":${FX}}`,
        }).then((response) => response.status)
      try {
        // Ten quote requests a second from one caller. Fourteen come from seven addresses of one /64.
        const fromOneHost = await Promise.all(
          Array.from({ length: 14 }, (_unused, index) => ask(`2001:db8:1:2::${(index % 7) + 1}`)),
        )
        expect(fromOneHost.filter((status) => status === 429)).toHaveLength(4)
        const written = await Promise.all(
          Array.from({ length: 14 }, (_unused, index) =>
            ask(index % 2 === 0 ? '::ffff:198.51.100.9' : '198.51.100.9'),
          ),
        )
        expect(written.filter((status) => status === 429)).toHaveLength(4)
      } finally {
        await behindProxy.close()
      }
    })

    it('streams the clock and every symbol once a second', async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/v1/stream`)
      const heard: { type: string; symbols?: { id: number; mark: string }[] }[] = []
      socket.on('message', (data: Buffer) => {
        heard.push(JSON.parse(data.toString('utf8')) as (typeof heard)[number])
      })
      await new Promise((resolve) => socket.once('open', resolve))
      // Virtual time moves a second at a time, and the messages travel in real time.
      for (
        let turn = 0;
        turn < 40 && heard.filter((one) => one.type === 'tick').length < 2;
        turn += 1
      ) {
        await world.chain.scheduler.advanceBy(500)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      socket.close()
      expect(heard[0]?.type).toBe('hello')
      const ticks = heard.filter((one) => one.type === 'tick')
      expect(ticks.length).toBeGreaterThanOrEqual(2)
      expect(ticks[0]?.symbols).toHaveLength(12)
      expect(ticks[0]?.symbols?.[0]?.mark).toMatch(/^\d+$/)
    })

    describe('asked from outside, as a desk on a host is', () => {
      // The limits count in the desk's own time, which here moves only when it is moved.
      const sleep = (ms: number): Promise<void> => world.chain.scheduler.advanceBy(ms)

      it('answers, runs, and holds a caller to the limit whatever address the caller names', async () => {
        const checks = await checkApi(url(''), { sleep })
        expect(checks.map((check) => `${check.ok ? 'ok' : 'NOT'}: ${check.what}`)).toEqual([
          'ok: The open API answers',
          'ok: Every service runs',
          'ok: Nothing needs a person',
          'ok: A caller that asks too often is refused',
          'ok: A caller cannot name an address of its own choosing',
        ])
        // Forty are answered in a second, of the eighty that came at once.
        expect(checks[3]?.detail).toBe('40 of 80 requests at once were answered 429')
        expect(checks[4]?.detail).toBe(
          '40 of 80 requests with made-up addresses were answered 429 all the same',
        )
        await sleep(1_500)
      })

      it("finds a desk that takes the caller's word for its address", async () => {
        // The setting a proxy needs, with no proxy in front: the header is whatever the caller sends.
        const trusting = await serveApi({
          api,
          onHistory: () => undefined,
          port: 0,
          host: '127.0.0.1',
          scheduler: world.chain.scheduler,
          logger: world.stack.logger,
          clientAddressHeader: 'Fly-Client-IP',
        })
        try {
          const checks = await checkApi(`http://127.0.0.1:${trusting.port}`, { sleep })
          const last = checks.at(-1)
          expect(last?.what).toBe('A caller cannot name an address of its own choosing')
          expect(last?.ok).toBe(false)
          expect(last?.detail).toContain('80 requests with 80 made-up addresses were all answered')
          expect(checks[3]?.ok).toBe(true)
        } finally {
          await trusting.close()
        }
      })

      it('says so when nothing answers', async () => {
        const closed = await serveApi({
          api,
          onHistory: () => undefined,
          port: 0,
          host: '127.0.0.1',
          scheduler: world.chain.scheduler,
          logger: world.stack.logger,
        })
        await closed.close()
        const checks = await checkApi(`http://127.0.0.1:${closed.port}`, { sleep })
        expect(checks).toHaveLength(1)
        expect(checks[0]).toMatchObject({ what: 'The open API answers', ok: false })
      })
    })
  })

  it('says what a client can do in a stock now: nothing after the close, and at night only close', async () => {
    const stockAndPair = async () => {
      const { symbols } = await api.symbols()
      return [
        symbols.find((symbol) => symbol.id === TOYOTA),
        symbols.find((symbol) => symbol.id === FX),
      ]
    }
    // The minute after the close: 60% to 63% of the day gone.
    await world.goTo(world.at(1, 0.615))
    const [paused, pairAtClose] = await stockAndPair()
    expect((await api.symbols()).phase).toBe('afterClose')
    expect(paused?.opening.open).toBe(false)
    expect(paused?.closing).toEqual({
      open: false,
      why: 'Stocks pause for a minute after the close.',
    })
    // The currency pair trades through it.
    expect(pairAtClose).toMatchObject({
      opening: { open: true, why: null },
      closing: { open: true, why: null },
    })
    // The night: a stock position can be closed and not opened.
    await world.goTo(world.at(1, 0.7))
    const [night, pairAtNight] = await stockAndPair()
    expect((await api.symbols()).phase).toBe('night')
    expect(night?.opening).toEqual({ open: false, why: 'Stocks open in the day session only.' })
    expect(night?.closing).toEqual({ open: true, why: null })
    expect(pairAtNight?.opening.open).toBe(true)
  })

  it('says of each event that has begun what the chain took meanwhile, and shows nothing that is ahead', async () => {
    const now = world.chain.scheduler.now()
    const { simulator, engine, clock } = world.stack
    const { history } = engine
    expect((await api.drills()).log).toEqual([])
    // One event over everything so far, and one that is still ahead.
    const over = { kind: 'lpOutlier', lpId: 'LP-07', offsetBps: -150 } as const
    simulator.addEvent({ ...over, fromMs: world.at(0, 0), toMs: now })
    simulator.addEvent({ ...over, fromMs: now + 60_000, toMs: now + 80_000 })
    // And a limit lock laid out for tomorrow, as the calendar lays one out: the prices of three days to come.
    const today = Math.floor((now - clock.epochMs) / (clock.daySeconds * 1_000))
    for (const event of limitLockDrill(simulator.market, TOYOTA, today + 1, 'up')) {
      simulator.addEvent(event)
    }
    expect(simulator.log).toHaveLength(5)
    // The view is kept for five seconds.
    await world.goTo(now + 6_000)
    const view = await api.drills()
    // Only what has begun. Whoever reads the open API learns nothing of the lock, nor of the outlier to come.
    expect(view.log.map((one) => one.event)).toEqual([
      { ...over, fromMs: world.at(0, 0), toMs: now },
    ])
    expect(Object.keys(view)).toEqual(['log'])
    expect(
      JSON.stringify(view, (_key, value: unknown) =>
        typeof value === 'bigint' ? `${value}` : value,
      ),
    ).not.toContain('scriptedDay')
    const took = view.log[0]?.took
    expect(took).toEqual(history.between(world.at(0, 0), now))
    // The orders of the cases above were filled in that stretch.
    expect(took?.fills).toBeGreaterThan(0)

    // The second outlier shows from its first moment, newest first. The lock is of tomorrow and still does not.
    await world.goTo(now + 66_000)
    expect((await api.drills()).log.map((one) => one.event)).toEqual([
      { ...over, fromMs: now + 60_000, toMs: now + 80_000 },
      { ...over, fromMs: world.at(0, 0), toMs: now },
    ])
  })

  it('draws the simulated price in candles up to a second before now, as the simulator has it, and asks nothing of the node', async () => {
    /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
    const asked = (): number => {
      let sum = 0
      for (const [who, methods] of world.chain.rpcCounts) {
        if (who === 'test' || who === 'clients') continue
        for (const count of methods.values()) sum += count
      }
      return sum
    }
    const before = asked()
    // A chart shows no move before the desk can quote it: the candles end a second before now.
    const asOf = world.chain.scheduler.now() - DEMO.candlesBehindMs
    const { market } = world.stack.simulator
    for (const interval of ['1m', '5m', '15m', '1d'] as const) {
      const view = await api.candles(`${String(TOYOTA)}/${interval}`)
      expect(view.symbolId).toBe(TOYOTA)
      expect(view.interval).toBe(interval)
      expect(view.asOfMs).toBe(asOf)
      expect(view.candles.length).toBeGreaterThan(0)
      // The last ends at the price of that instant, and nothing begins after it.
      expect(view.candles.at(-1)?.close).toBe(market.priceAt(TOYOTA, asOf))
      for (const candle of view.candles) expect(candle.startMs).toBeLessThanOrEqual(asOf)
      expect(view.day.base).toBe(market.dayOf(TOYOTA, view.day.day).basePx)
    }
    // Asked again within the second, the answer is the one kept: the simulator is asked once a second at the most.
    expect(await api.candles(`${String(TOYOTA)}/5m`)).toBe(
      await api.candles(`${String(TOYOTA)}/5m`),
    )
    for (const part of ['3/2m', '99/5m', '3/5m/more', 'x/1d', '']) {
      await expect(api.candles(part)).rejects.toThrow(InvalidRequestError)
    }
    expect(asked()).toBe(before)
  })

  it('tells the operator of a source that has the faucet pay more than fifty addresses in a day, and names no source', async () => {
    const alarm = async () => {
      // The status is kept for five seconds.
      await world.chain.scheduler.advanceBy(5_500)
      return (await api.status()).alarms.filter((line) => line.includes('faucet'))
    }
    const from = 'a network address'
    for (let taker = 0; taker < 50; taker += 1) {
      const { address } = localAccount(`faucet taker ${taker}`)
      const paid = await world.during(api.faucet({ address }, from), 1_500)
      expect(paid.status).toBe('success')
    }
    // Fifty addresses is what the faucet is there for.
    expect(await alarm()).toEqual([])
    const warned = () =>
      world.lines.filter((line) => line.event === 'one source takes the faucet for many addresses')
    expect(warned()).toEqual([])

    const one = localAccount('faucet taker 50').address
    expect((await world.during(api.faucet({ address: one }, from), 1_500)).status).toBe('success')
    expect(await alarm()).toEqual([
      "One source has taken the faucet's grant for more than 50 addresses in a day: 51 at the most.",
    ])
    // The log of the process that serves the API is where the operator finds who it is.
    expect(warned()).toHaveLength(1)
    expect(warned()[0]?.fields).toMatchObject({ source: from, addresses: 51 })
    // Another source that takes one grant is nobody's business.
    const other = localAccount('faucet taker 51').address
    await world.during(api.faucet({ address: other }, 'another address'), 1_500)
    expect(await alarm()).toHaveLength(1)
  })

  // The last case: it takes the market away.
  it('names no price at which the margin is used up while it has no rate for the yen', async () => {
    // From the independent review. Without a rate the API gave the entry price as that price, which reads
    // as a position with no margin at all: every stock position was shown inside its band.
    const carol = await world.client('trader: carol, who holds the pair')
    const opened = await world.during(
      carol.order({ symbolId: USD_JPY.id, isBuy: true, size: 1_000n, slippageBps: 80n }),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    const before = (await api.account(carol.address)).positions[0]
    expect(before?.bankruptcyPrice).not.toBeNull()
    expect(before?.bankruptcyPrice).toBeLessThan(before?.entryPrice ?? 0n)

    // The simulator is gone. Three seconds on, the engine's copy of the market shows no price.
    world.stack.kill('simulator')
    await world.chain.scheduler.advanceBy(4_000)
    const position = (await api.account(carol.address)).positions[0]
    expect(position).toMatchObject({ symbolId: USD_JPY.id, size: 1_000n })
    expect(position?.mark).toBeNull()
    expect(position?.bankruptcyPrice).toBeNull()
  })
})

/** The JSON of an order as an object whose fields can be changed. */
function fieldsOf(sent: unknown): { order: Record<string, string>; signature: string } {
  return sent as { order: Record<string, string>; signature: string }
}
