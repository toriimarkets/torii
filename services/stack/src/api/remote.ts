import type { OrderResult } from '@desk/engine'
import {
  DeskHttp,
  hashOrder,
  type DeskHttpOptions,
  type Order,
  type Quote,
  type SignedQuote,
  type Wire,
} from '@desk/sdk/client'
import type { CandleInterval } from '@desk/sim'
import type { Address, Hex, TypedDataDomain } from 'viem'
import type { DeskStatus } from '../status.ts'
import type {
  AccountView,
  CandlesView,
  DeclarationView,
  DeskApi,
  DrillsView,
  FaucetView,
  HereView,
  LevelsTakenBackView,
  LevelsView,
  ReconView,
  RelayResult,
  RiskView,
  StatsView,
  SymbolsView,
  TickView,
} from './desk-api.ts'

// What the API answers, for whoever is its client: a client imports these from here and
// nothing from the services themselves.
export type { FillReport, HistoryEntry, OrderResult } from '@desk/engine'
export type { Break, DailyReport, StatementLine } from '@desk/recon'
export type { DeskStatus } from '../status.ts'
export type { CandleInterval } from '@desk/sim'
export type {
  AccountView,
  CandlesView,
  DeclarationView,
  DrillsView,
  FaucetView,
  HereView,
  LevelsTakenBackView,
  LevelsView,
  PositionView,
  ReconView,
  RelayResult,
  RiskView,
  StatsView,
  SymbolsView,
  SymbolView,
  TickView,
} from './desk-api.ts'

/** What `GET /v1/config` answers. */
export type ConfigView = Wire<ReturnType<DeskApi['config']>>

/**
 * One of the three typed-data domains, as a signer takes it: orders, session keys and
 * margin requests are signed under `settlement`, withdrawals under `vault`, permits under
 * `collateral`.
 */
export function domainOf(
  config: ConfigView,
  which: 'settlement' | 'vault' | 'collateral',
): TypedDataDomain {
  const { name, version, verifyingContract } = config.domains[which]
  return {
    chainId: config.chainId,
    ...(name === undefined ? {} : { name }),
    ...(version === undefined ? {} : { version }),
    ...(verifyingContract === undefined ? {} : { verifyingContract }),
  }
}

/** Something that signs a 32-byte hash: a wallet, or a session key the wallet registered. */
export interface HashSigner {
  readonly sign: (parameters: { hash: Hex }) => Promise<Hex>
}

/**
 * The open API from a client's side, with what each request answers.
 *
 * It runs in a browser and in Node, and holds no key: whatever must be signed is signed by
 * the caller's own signer and passed in. Every whole number in an answer is a decimal
 * string, as the API sends it. A quote alone comes back as numbers, because its signature
 * is checked over them.
 */
export class RemoteDesk {
  readonly http: DeskHttp

  constructor(baseUrl: string, options: DeskHttpOptions = {}) {
    this.http = new DeskHttp(baseUrl, options)
  }

  config(): Promise<ConfigView> {
    return this.http.get('/v1/config')
  }

  symbols(): Promise<Wire<SymbolsView>> {
    return this.http.get('/v1/symbols')
  }

  status(): Promise<Wire<DeskStatus>> {
    return this.http.get('/v1/status')
  }

  risk(): Promise<Wire<RiskView>> {
    return this.http.get('/v1/risk')
  }

  recon(): Promise<Wire<ReconView>> {
    return this.http.get('/v1/recon/latest')
  }

  stats(): Promise<Wire<StatsView>> {
    return this.http.get('/v1/stats')
  }

  drills(): Promise<Wire<DrillsView>> {
    return this.http.get('/v1/drills')
  }

  /** The simulated price of a symbol in candles of an interval, oldest first, up to now. */
  candles(symbolId: number, interval: CandleInterval): Promise<Wire<CandlesView>> {
    return this.http.get(`/v1/candles/${String(symbolId)}/${interval}`)
  }

  account(address: Address): Promise<Wire<AccountView>> {
    return this.http.get(`/v1/accounts/${address}`)
  }

  /** What the open API takes from the network address this client calls from: nothing that opens, from the United States. */
  here(): Promise<Wire<HereView>> {
    return this.http.get('/v1/here')
  }

  /**
   * Gives the declaration of an account that its owner is not a U.S. person and not in the United States, signed
   * by a key of the account as a personal message (`declarationText`). The account's first opening comes after it.
   */
  declare(body: { account: Address; signature: Hex }): Promise<Wire<DeclarationView>> {
    return this.http.post('/v1/declarations', body)
  }

  /** The faucet's grant, and where its hour stands: how many grants are left, and when the next comes if none is. */
  faucetView(): Promise<Wire<FaucetView>> {
    return this.http.get('/v1/faucet')
  }

  /** Signed quotes for a symbol, as numbers: for the sizes the desk quotes, and for `size` if it is given. */
  async quotes(
    symbolId: number,
    size?: bigint,
  ): Promise<{ deskSigner: Address; quotes: SignedQuote[] }> {
    const answer = await this.http.post<{ deskSigner: Address; quotes: SignedQuote[] }>(
      '/v1/quotes',
      size === undefined ? { symbolId } : { symbolId, size },
    )
    return {
      deskSigner: answer.deskSigner,
      quotes: answer.quotes.map(({ quote, signature }) => ({
        quote: Object.fromEntries(
          Object.entries(quote).map(([key, value]) => [key, BigInt(value)]),
        ) as unknown as Quote,
        signature,
      })),
    }
  }

  /** Sends an order that is signed already. */
  order(order: Order, signature: Hex): Promise<Wire<OrderResult>> {
    return this.http.post('/v1/orders', { order, signature })
  }

  /** Signs an order under the settlement contract's domain, as `config` names it, and sends it. */
  async signAndSend(
    order: Order,
    signer: HashSigner,
    config: ConfigView,
  ): Promise<Wire<OrderResult>> {
    return this.order(
      order,
      await signer.sign({ hash: hashOrder(domainOf(config, 'settlement'), order) }),
    )
  }

  faucet(address: Address): Promise<RelayResult> {
    return this.http.post('/v1/faucet', { address })
  }

  deposit(body: {
    owner: Address
    amount: bigint
    deadline: bigint
    signature: Hex
  }): Promise<RelayResult> {
    return this.http.post('/v1/deposits', body)
  }

  session(body: {
    session: { trader: Address; key: Address; validUntil: bigint; maxNotionalPerOrder: bigint }
    signature: Hex
  }): Promise<RelayResult> {
    return this.http.post('/v1/sessions', body)
  }

  revokeSession(body: {
    revocation: { trader: Address; key: Address }
    signature: Hex
  }): Promise<RelayResult> {
    return this.http.post('/v1/sessions/revoke', body)
  }

  addMargin(body: {
    request: { trader: Address; symbolId: bigint; amount: bigint; nonce: bigint; deadline: bigint }
    signature: Hex
  }): Promise<RelayResult> {
    return this.http.post('/v1/margin', body)
  }

  /** Asks the desk to close a position, or, with `close` false, takes the request back. */
  requestClose(body: {
    request: { trader: Address; symbolId: bigint; close: boolean; nonce: bigint; deadline: bigint }
    signature: Hex
  }): Promise<RelayResult> {
    return this.http.post('/v1/close-requests', body)
  }

  /**
   * Sets a position's take profit and stop loss. They hold a request to close the position that the wallet itself
   * signed, for a day at the most: the desk sends it when its reference price reaches either level.
   */
  setLevels(body: {
    request: { trader: Address; symbolId: bigint; close: boolean; nonce: bigint; deadline: bigint }
    signature: Hex
    takeProfit: bigint | null
    stopLoss: bigint | null
  }): Promise<Wire<LevelsView>> {
    return this.http.post('/v1/levels', body)
  }

  /** Takes a position's levels back, signed by a key of the account as a personal message (`levelsTakenBackText`). */
  takeBackLevels(body: {
    account: Address
    symbolId: bigint
    nonce: bigint
    signature: Hex
  }): Promise<Wire<LevelsTakenBackView>> {
    return this.http.post('/v1/levels/cancel', body)
  }

  requestWithdraw(body: {
    request: { trader: Address; amount: bigint; nonce: bigint; deadline: bigint }
    signature: Hex
  }): Promise<RelayResult> {
    return this.http.post('/v1/withdrawals', body)
  }

  executeWithdraw(trader: Address): Promise<RelayResult> {
    return this.http.post('/v1/withdrawals/execute', { trader })
  }

  /**
   * Follows the stream: the clock and every symbol once a second, and what the chain takes
   * for `account` if one is named.
   * @returns A function that ends it.
   */
  stream(
    onTick: (tick: Wire<TickView>) => void,
    account?: {
      address: Address
      onHistory: (entry: Wire<AccountView['history'][number]>) => void
    },
  ): () => void {
    const socket = new WebSocket(this.http.streamUrl)
    socket.addEventListener('open', () => {
      if (account) socket.send(JSON.stringify({ subscribe: 'account', address: account.address }))
    })
    socket.addEventListener('message', (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as
        | Wire<TickView>
        | { type: 'history'; entry: Wire<AccountView['history'][number]> }
        | { type: 'hello' }
      if (message.type === 'tick') onTick(message)
      else if (message.type === 'history') account?.onHistory(message.entry)
    })
    return () => {
      socket.close()
    }
  }
}
