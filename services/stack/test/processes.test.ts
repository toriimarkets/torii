import { readFileSync } from 'node:fs'
import { localAccount } from '@desk/localchain'
import {
  declarationText,
  deskCalls,
  hashPermit,
  hashQuote,
  passesByItself,
  signerOf,
  testnetChain,
  TxSender,
  type Domains,
  type Order,
} from '@desk/sdk'
import { rpcClient, type RefusedError } from '@desk/wire'
import { silentLogger, systemScheduler } from '@desk/runtime'
import { createPublicClient, http, keccak256, toHex, type Hex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RemoteClient } from '../src/api/remote-client.ts'
import { budgetFullDrill } from '../src/drills/budget-full.ts'
import { kernelDownDrill } from '../src/drills/kernel-down.ts'
import { RemoteDesk, toJson } from '../src/index.ts'
import { startLocalDesk, type LocalDesk } from '../src/process/local.ts'
import { runWalkthrough } from '../src/walkthrough.ts'

const FX = 1
const TOYOTA = 3

interface Config {
  readonly chainId: number
  readonly contracts: { readonly vault: `0x${string}` }
  readonly deskSigner: `0x${string}`
  readonly domains: Domains
  readonly faucetAmount: string
  readonly orderValidityMs: number
}
interface SymbolsBody {
  readonly symbols: readonly {
    readonly id: number
    readonly opening: { readonly open: boolean; readonly why: string | null }
    readonly minMarginBps: { readonly long: string } | null
  }[]
}
interface AccountBody {
  readonly free: string
  readonly permitNonce: string
  readonly positions: readonly { readonly symbolId: number; readonly size: string }[]
  readonly history: readonly { readonly kind: string; readonly txHash: string | null }[]
}
interface OrderBody {
  readonly status: 'filled' | 'rejected'
  readonly reason?: string
  readonly detail?: string
  readonly fills?: readonly { readonly size: string; readonly price: string }[]
}

/**
 * The desk as it runs on a host: five processes, each with its own key, its own token and
 * its own directory, that reach each other over HTTP. Time is real here, so this test takes
 * as long as the blocks it waits for.
 *
 * The client in it has nothing but the open API. And a process is killed the way a host
 * kills one: with SIGKILL, with no chance to finish anything.
 */
describe('the desk as five processes', () => {
  let desk: LocalDesk
  let config: Config
  const output: string[] = []
  const alice = localAccount('process test: alice')
  let nonce = 0n

  const get = async <T>(path: string): Promise<T> =>
    (await (await fetch(`${desk.apiUrl}${path}`)).json()) as T
  const post = async <T>(path: string, body: unknown): Promise<T> =>
    (await (
      await fetch(`${desk.apiUrl}${path}`, { method: 'POST', body: toJson(body) })
    ).json()) as T
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms)
    })
  /** Waits, in real time, until `check` holds. */
  async function until(what: string, check: () => Promise<boolean>, ms = 30_000): Promise<void> {
    const end = Date.now() + ms
    for (;;) {
      if (await check().catch(() => false)) return
      if (Date.now() > end) {
        throw new Error(`${what} did not come about.\n${output.slice(-40).join('\n')}`)
      }
      await sleep(250)
    }
  }
  const opens = async (symbolId: number): Promise<boolean> =>
    (await get<SymbolsBody>('/v1/symbols')).symbols.find((one) => one.id === symbolId)?.opening
      .open ?? false

  /** A buy as a front end makes it, with the client of the open API: a quote, a worst price a little above it, the wallet's signature. */
  async function buy(
    account: PrivateKeyAccount,
    symbolId: number,
    size: bigint,
  ): Promise<OrderBody> {
    const client = new RemoteDesk(desk.apiUrl)
    const setup = await client.config()
    const { deskSigner, quotes } = await client.quotes(symbolId, size)
    const asked = quotes.find(({ quote }) => quote.size === size)
    if (!asked) throw new Error('no quote for the size')
    // The price shown is the desk's: the signature says so.
    expect(signerOf(hashQuote(config.domains.settlement, asked.quote), asked.signature)).toBe(
      deskSigner,
    )
    const symbols = await client.symbols()
    const least = BigInt(
      symbols.symbols.find((one) => one.id === symbolId)?.minMarginBps?.long ?? '0',
    )
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(symbolId),
      isBuy: true,
      size,
      worstPrice: (asked.quote.ask * 10_080n) / 10_000n,
      // Enough at the worst price as well: a lock holds an order to the margin rule there.
      marginBps: least + 130n,
      reduceOnly: false,
      expiry: BigInt(Math.floor((Date.now() + setup.orderValidityMs) / 1_000) + 1),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('the process test')),
    }
    return client.signAndSend(order, account, setup)
  }

  /**
   * A buy that the test needs filled. The market moves once a second, and the risk kernel holds a fill
   * on the desk's own book to within a basis point of what it sees the providers show itself: now and
   * then an order is answered that the price has moved. A front end sends it again, and so does this.
   *
   * An order that is not filled in the end fails the test here, and the failure names the order and
   * every refusal as it came, reason and sentence: this is the one test that runs in real time, and
   * what a runner did to it should be readable from its failure alone.
   */
  async function bought(
    account: PrivateKeyAccount,
    symbolId: number,
    size: bigint,
  ): Promise<OrderBody> {
    const answers: string[] = []
    for (let attempt = 0; ; attempt += 1) {
      const result = await buy(account, symbolId, size)
      if (result.status === 'filled') return result
      answers.push(`${result.reason ?? 'no reason'}: ${result.detail ?? ''}`)
      const passing = passesByItself({ reason: result.reason ?? '', detail: result.detail ?? '' })
      if (!passing || attempt >= 3) {
        throw new Error(
          [
            `A buy of ${size} of symbol ${symbolId} was not filled. It was sent ${answers.length} time(s), and answered:`,
            ...answers.map((answer, index) => `  ${index + 1}. ${answer}`),
          ].join('\n'),
        )
      }
      await sleep(1_500)
    }
  }

  beforeAll(async () => {
    desk = await startLocalDesk({
      // No drill of the calendar: what happens here is what the test does.
      calendar: false,
      onOutput: (service, line) => {
        output.push(`${service} ${line}`)
      },
    })
    config = await get<Config>('/v1/config')
  }, 120_000)

  afterAll(async () => {
    await desk.stop()
  })

  it('takes a client from the faucet to a filled order, through the open API alone', async () => {
    expect(config.chainId).toBe(31_337)
    // The day's bands are set, every service has found the others, and the market is quoted.
    await until('the currency pair opening', () => opens(FX))

    const faucet = await post<{ status: string }>('/v1/faucet', { address: alice.address })
    expect(faucet.status).toBe('success')
    const before = await get<AccountBody>(`/v1/accounts/${alice.address}`)
    const deadline = BigInt(Math.floor(Date.now() / 1_000) + 600)
    const signature = await alice.sign({
      hash: hashPermit(config.domains.collateral, {
        owner: alice.address,
        spender: config.contracts.vault,
        value: BigInt(config.faucetAmount),
        nonce: BigInt(before.permitNonce),
        deadline,
      }),
    })
    const deposit = await post<{ status: string }>('/v1/deposits', {
      owner: alice.address,
      amount: config.faucetAmount,
      deadline,
      signature,
    })
    expect(deposit.status).toBe('success')
    // Before its first position the account declares that its owner is not a U.S. person and not in the United
    // States: signed here by its own key, as a front end has its session key sign it.
    const declared = await post<{ account: string; declaredAtMs: number }>('/v1/declarations', {
      account: alice.address,
      signature: await alice.signMessage({
        message: declarationText(alice.address, config.chainId),
      }),
    })
    expect(declared.account).toBe(alice.address)

    const result = await bought(alice, FX, 2_000n)
    expect(result.status, result.detail).toBe('filled')
    expect(result.fills?.[0]?.size).toBe('2000')
    await until('the position onchain', async () => {
      const account = await get<AccountBody>(`/v1/accounts/${alice.address}`)
      return account.positions[0]?.size === '2000' && account.history[0]?.txHash !== undefined
    })
    const account = await get<AccountBody>(`/v1/accounts/${alice.address}`)
    expect(account.history[0]).toMatchObject({ kind: 'fill' })
    expect(account.history[0]?.txHash).toMatch(/^0x[0-9a-f]{64}$/)
  }, 90_000)

  it('lets one service call another only with its own token, and only for what it is offered', async () => {
    const stranger = rpcClient({
      baseUrl: desk.simulatorUrl,
      token: 'not a token of anybody',
      callee: 'simulator',
      scheduler: systemScheduler,
    })
    const refused = await stranger.call('feed.snapshot', []).catch((error: unknown) => error)
    expect((refused as RefusedError).status).toBe(401)
    // The operator adds events to the simulated market. It does not trade with the providers.
    const operator = rpcClient({
      baseUrl: desk.simulatorUrl,
      token: desk.operatorToken,
      callee: 'simulator',
      scheduler: systemScheduler,
    })
    expect(await operator.call('sim.log', [])).toEqual([])
    const trade = await operator.call('venue.positions', []).catch((error: unknown) => error)
    expect((trade as RefusedError).status).toBe(403)
    // The candles of a chart are the engine's to ask of the simulator, for the open API: a client has them there.
    const candles = await operator.call('sim.candles', [3, '5m']).catch((error: unknown) => error)
    expect((candles as RefusedError).status).toBe(403)
    const drawn = await get<{ candles: { close: string }[] }>('/v1/candles/3/5m')
    expect(drawn.candles.at(-1)?.close).toMatch(/^\d+$/)
    // The operator turns addresses away at the engine. A service may not, and may not see whom.
    const atEngine = (token: string) =>
      rpcClient({ baseUrl: desk.engineUrl, token, callee: 'engine', scheduler: systemScheduler })
    expect(
      await atEngine(desk.operatorToken).call<{ address: string }[]>('operator.turnAway', [
        ['198.51.100.200'],
      ]),
    ).toMatchObject([{ address: '198.51.100.200' }])
    const asStranger = await atEngine('not a token of anybody')
      .call('operator.visitors', [])
      .catch((error: unknown) => error)
    expect((asStranger as RefusedError).status).toBe(401)
  })

  it('walks the demo path through the open API with labelled bot accounts, and leaves nothing behind', async () => {
    // Everything the walk-through needs is in the file the desk wrote for its operator's commands.
    const settings = new Map(
      readFileSync(desk.operatorEnvFile, 'utf8')
        .split('\n')
        .filter((line) => line.includes('=') && !line.startsWith('#'))
        .map((line): [string, string] => [
          line.slice(0, line.indexOf('=')),
          line.slice(line.indexOf('=') + 1),
        ]),
    )
    const setting = (name: string): string => settings.get(name) ?? ''
    const key = (name: string): PrivateKeyAccount => privateKeyToAccount(setting(name) as Hex)
    const chain = testnetChain(31_337, setting('DESK_RPC_URL'))
    const client = createPublicClient({ chain, transport: http(setting('DESK_RPC_URL')) })
    const api = new RemoteDesk(setting('DESK_API_URL'))
    const before = (await api.stats()).totals
    const lines: string[] = []

    const result = await runWalkthrough({
      desk: api,
      first: key('BOT_1_PRIVATE_KEY'),
      second: key('BOT_2_PRIVATE_KEY'),
      // Filling a budget is the test at the end of this file, and takes a while.
      bots: [],
      simulator: rpcClient({
        baseUrl: setting('DESK_SIMULATOR_URL'),
        token: setting('OPERATOR_TOKEN'),
        callee: 'simulator',
        scheduler: systemScheduler,
      }),
      alone: {
        calls: deskCalls(desk.deployment),
        deskSigner: key('DESK_SIGNER_PRIVATE_KEY'),
        sender: new TxSender({
          public: client,
          account: key('DEPLOYER_PRIVATE_KEY'),
          chain,
          scheduler: systemScheduler,
          logger: silentLogger,
        }),
      },
      link: (hash) => hash,
      print: {
        step: (number, title) => lines.push(`${number}. ${title}`),
        line: (text) => lines.push(text),
      },
      // A minute of rejected hedges would have to be waited out before the kills below.
      leaveOut: ['hedge-reject'],
      // The provider that quotes off the market is not waited out: nothing below rests on it.
      sleep: (ms) => sleep(Math.min(ms, 3_000)),
    })
    const said = lines.join('\n')

    expect(
      result.steps.map((step) => `${step.name}: ${step.ran ? 'ran' : 'left out'}`),
      said,
    ).toEqual([
      'onboard: ran',
      'instant: ran',
      'hedge-first: ran',
      'buffer: ran',
      'lp-outlier: ran',
      'hedge-reject: left out',
      'budget-full: left out',
      'alone: ran',
      'statement: ran',
      'night: left out',
      'close: ran',
    ])
    // Each account took the faucet and deposited, one registered a session key, and every order was filled.
    const settled = result.transactions.filter((one) => !one.reverted)
    expect(settled.filter((one) => one.step === 'onboard').map((one) => one.what)).toEqual([
      'Bot 1: faucet',
      'Bot 1: deposit with permit',
      'Bot 2: faucet',
      'Bot 2: deposit with permit',
      'Bot 1: register session key',
    ])
    // The simulated market moves quickly: an order may be answered that the price has moved, or that the
    // positions of its stock are being counted against a new scenario, and is then sent again. No order
    // is refused for a reason that does not pass by itself.
    //
    // A failure of this, or of what is asked of the two orders below, shows every line the walk-through
    // wrote about an order: which order it was, and each refusal with its reason and its sentence.
    const ofOrders = lines.filter((line) => line.includes(' -> '))
    const aboutOrders = `The walk-through's orders:\n${ofOrders.join('\n')}`
    expect(
      ofOrders.filter((line) =>
        /REJECTED (?!PRICE_MOVED|HEDGE_UNAVAILABLE|RATE_LIMIT|CLOSE_ONLY\. .*Try again in a moment\.)/.test(
          line,
        ),
      ),
      aboutOrders,
    ).toEqual([])
    expect(said).toMatch(
      /The order was locked onchain first: .* Then the hedge: 300 at [\d,.]+\. Then the client's fill: [\d,.]+\./,
    )
    expect(said).toMatch(/The margin is used up at about [\d,.]+, outside the band\./)
    // Whether the desk's own book takes 20 shares depends on the moment: a kernel that has just started
    // holds every symbol on alert for a minute. Either way both orders are filled, and the walk-through says how.
    // An order that was sent again after a refusal that passed by itself says so: ", again".
    expect(said, aboutOrders).toMatch(
      /Bot 1: buy 20 Sony Group(, again)? -> filled 20 at [\d,.]+, (inventory buffer|hedge-first)/,
    )
    expect(said, aboutOrders).toMatch(
      /Bot 2: sell 20 Sony Group(, again)? -> filled 20 at [\d,.]+, /,
    )
    expect(said).toMatch(
      /Under one board lot: no order went to a provider\.|even 20 shares were hedged first/,
    )
    expect(said).toContain('Dropped for being off the market: LP-07.')
    expect(said).toContain('No statement is onchain yet')

    // The fill with one signature is on the chain as a transaction that reverted.
    const [alone] = result.transactions.filter((one) => one.reverted)
    expect(alone?.step).toBe('alone')
    expect(said).toContain('The contract refuses with BadRiskSignature.')
    const receipt = await client.getTransactionReceipt({ hash: alone?.hash ?? '0x' })
    expect(receipt.status).toBe('reverted')
    expect(receipt.to?.toLowerCase()).toBe(desk.deployment.contracts.settlement.toLowerCase())

    // Nothing is left behind, and what the two accounts did is in no client number.
    for (const name of ['BOT_1_PRIVATE_KEY', 'BOT_2_PRIVATE_KEY']) {
      await until(`${name} holding nothing`, async () =>
        (await api.account(key(name).address)).positions.every((one) => one.size === '0'),
      )
    }
    const fills = settled.filter((one) => one.step !== 'onboard').length
    await until('the fills being counted', async () => {
      const { bots } = (await api.stats()).totals
      return bots.fills >= before.bots.fills + fills
    })
    const after = (await api.stats()).totals
    expect(after.clients).toEqual(before.clients)
    const status = await api.status()
    expect(status.alarms).toEqual([])
    // What the desk asked its node is counted by each process and added up by the engine. The engine asks
    // little itself: the walk-through's transactions were the relayer's, and the checks of them the kernel's.
    // A desk on one's own machine is told a budget a hundred times the starting one.
    expect(status.node).toMatchObject({ budget: 60_000, overMinutes: 10, turnedAway: 0 })
    expect(status.node?.used).toBeGreaterThan(100)
  }, 240_000)

  it('killed with SIGKILL, the engine comes back with its books, and takes orders again', async () => {
    await desk.kill('engine')
    expect(desk.running('engine')).toBe(false)
    await expect(fetch(`${desk.apiUrl}/v1/status`)).rejects.toThrow()

    await desk.start('engine')
    await until('the engine taking orders', () => opens(FX))
    const account = await get<AccountBody>(`/v1/accounts/${alice.address}`)
    expect(account.positions[0]).toMatchObject({ symbolId: FX, size: '2000' })
    // Its history is its own record: the one before it wrote it down.
    expect(account.history[0]).toMatchObject({ kind: 'fill' })
    expect(output.some((line) => line.includes('has finished what was left'))).toBe(true)

    await until(
      'an order filled by the new engine',
      async () => (await buy(alice, FX, 1_000n)).status === 'filled',
    )
    await until('the position onchain', async () => {
      const now = await get<AccountBody>(`/v1/accounts/${alice.address}`)
      return now.positions[0]?.size === '3000'
    })
  }, 90_000)

  it('killed with SIGKILL, the risk kernel: nothing is filled without it, and it signs again when it is back', async () => {
    await desk.kill('kernel')
    // The engine hears nothing from it for three seconds and takes it for gone.
    await until('the engine missing the kernel', async () => {
      const result = await buy(alice, FX, 1_000n)
      return result.status === 'rejected' && result.reason === 'RISK_KERNEL_UNAVAILABLE'
    })
    await desk.start('kernel')
    await until(
      'the kernel signing again',
      async () => (await buy(alice, FX, 1_000n)).status === 'filled',
      45_000,
    )
    await until('the position onchain', async () => {
      const now = await get<AccountBody>(`/v1/accounts/${alice.address}`)
      return now.positions[0]?.size === '4000'
    })
    // A stock too: its hedge goes to a provider in the simulator's process.
    const stock = await bought(alice, TOYOTA, 100n)
    expect(stock.status, stock.detail).toBe('filled')
    const status = await get<{ services: Record<string, boolean>; alarms: string[] }>('/v1/status')
    expect(status.services).toEqual({
      engine: true,
      riskKernel: true,
      relayer: true,
      reconciliation: true,
    })
  }, 120_000)

  it('the kernel-down drill, as the operator runs it: refused while it is gone, filled again when it is back', async () => {
    const api = new RemoteDesk(desk.apiUrl)
    const said: string[] = []
    const outcome = await kernelDownDrill({
      client: new RemoteClient(api, await api.config(), localAccount('bot 3'), {
        origin: 'drill: kernel down',
      }),
      symbolId: FX,
      size: 1_000n,
      // On a host these two are the host's tool, stopping and starting the kernel's machine.
      stop: () => desk.kill('kernel'),
      start: () => desk.start('kernel'),
      say: (line) => {
        said.push(line)
      },
    })
    expect(outcome, said.join('\n')).toMatchObject({
      refused: true,
      alarmed: true,
      filledAgain: true,
    })
    expect(said.join('\n')).toMatch(
      /^An order is refused: RISK_KERNEL_UNAVAILABLE\. The risk kernel (is not running|did not answer)\. Nothing settles without it\.$/m,
    )
    expect(said.at(-1)).toBe('The bot sold back what it bought in the drill.')
    const bot = await api.account(localAccount('bot 3').address)
    await until('the bot holding nothing', async () =>
      (await api.account(bot.address)).positions.every((one) => one.size === '0'),
    )
  }, 240_000)

  it('killed with SIGKILL one after another, the simulator, the relayer and reconciliation: the desk trades on', async () => {
    await until('the hundred shares onchain', async () => {
      const now = await get<AccountBody>(`/v1/accounts/${alice.address}`)
      return now.positions.find((one) => one.symbolId === TOYOTA)?.size === '100'
    })
    for (const service of ['simulator', 'relayer', 'recon'] as const) {
      await desk.kill(service)
      expect(desk.running(service)).toBe(false)
      await desk.start(service)
    }
    // The providers still hold the hundred shares that cover Alice: the simulator wrote its answers down.
    // Selling them back is a hedge order that reduces what the provider holds, sent by the relayer that is new.
    await until('the market quoted again', () => opens(TOYOTA))
    await until(
      'another hundred shares bought',
      async () => (await buy(alice, TOYOTA, 100n)).status === 'filled',
    )
    await until('the position onchain', async () => {
      const now = await get<AccountBody>(`/v1/accounts/${alice.address}`)
      return now.positions.find((one) => one.symbolId === TOYOTA)?.size === '200'
    })
    const status = await get<{ services: Record<string, boolean>; alarms: string[] }>('/v1/status')
    expect(status.services).toEqual({
      engine: true,
      riskKernel: true,
      relayer: true,
      reconciliation: true,
    })
    // Nothing was closed: each of them was back before anything that waits for it gave up.
    expect(status.alarms).toEqual([])
    const books = await get<{ breaks: unknown[] }>('/v1/recon/latest')
    expect(books.breaks).toEqual([])
  }, 120_000)

  it('starts a drill of the simulated world when the operator asks, and shows it in the log of the drills', async () => {
    const operator = rpcClient({
      baseUrl: desk.simulatorUrl,
      token: desk.operatorToken,
      callee: 'simulator',
      scheduler: systemScheduler,
    })
    const started = await operator.call<{ text: string; events: { kind: string }[] }>('sim.drill', [
      'lp-outlier',
      { lpId: 'LP-03' },
    ])
    expect(started.text).toBe('One liquidity provider quotes 1.5% off the market for 20 seconds.')
    expect(started.events).toMatchObject([{ kind: 'lpOutlier', lpId: 'LP-03' }])
    const unknown = await operator
      .call('sim.drill', ['a market crash', {}])
      .catch((error: unknown) => error)
    expect((unknown as Error).message).toBe('there is no drill called a market crash')
    await until('the drill in the log', async () => {
      const drills = await get<{ log: { event: { kind: string } }[] }>('/v1/drills')
      return drills.log[0]?.event.kind === 'lpOutlier'
    })
    // One provider is far off, and the reference price does not follow it: the desk still quotes.
    const quoted = await new RemoteDesk(desk.apiUrl).quotes(FX)
    expect(quoted.quotes[0]?.quote.ask).toBeGreaterThan(0n)
  }, 60_000)

  it("fills a stock's budget with labelled bots through the open API, and steps the leverage down", async () => {
    // The desk's own labelled bots, as the operator's drill has them. The drill sends an order again when it
    // is told the margin a position needs by now, and no refusal is held against a labelled bot: eight
    // other accounts behind one address are turned away after the fifth refusal of a minute, as visitors are.
    const bots = Array.from({ length: 8 }, (_unused, index) => localAccount(`bot ${index + 1}`))
    const said: string[] = []
    const outcome = await budgetFullDrill({
      desk: new RemoteDesk(desk.apiUrl),
      bots,
      say: (line) => {
        said.push(line)
      },
    })
    expect(outcome.refusal, said.join('\n')).not.toBeNull()
    expect(outcome.refusal?.detail).toMatch(/Max leverage now \d+\.\d\dx\./)
    expect(outcome.lots).toBeGreaterThanOrEqual(8)
    expect(outcome.acceptedWithMoreMargin, said.join('\n')).toBe(true)
    // Everything the bots bought is sold back: the budget is free again.
    expect(outcome.closed).toBe(BigInt(outcome.lots + 1) * 100n)
    expect(said.at(-1)).toBe(
      `The bots sold ${outcome.closed} shares back. The budget is free again.`,
    )
  }, 300_000)
})
