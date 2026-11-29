import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { callerKey, type HistoryEntry } from '@desk/engine'
import type { Logger, Scheduler } from '@desk/runtime'
import { InvalidRequestError, NotSentError, WouldRevertError } from '@desk/sdk'
import { listenOn } from '@desk/wire'
import { WebSocketServer, type WebSocket } from 'ws'
import type { DeskApi } from './desk-api.ts'
import { toJson } from './json.ts'
import { TooBusyError } from './kept.ts'
import { TurnedAwayError } from './visitors.ts'
import { loadCountries, type Countries, type Country } from './where.ts'

/** How many requests one address may make of each kind: so many in so many milliseconds. */
export interface RateLimits {
  readonly read: readonly [number, number]
  readonly quote: readonly [number, number]
  readonly order: readonly [number, number]
  /** What the relayer sends for a client: deposits, session keys, margin, withdrawals. */
  readonly relay: readonly [number, number]
  readonly faucet: readonly [number, number]
}

/** A connection of the stream, as far as a tick needs it. */
export interface StreamReader {
  /** The bytes that were sent to it and that it has not taken yet. */
  readonly bufferedAmount: number
  send(text: string): void
  terminate(): void
}

/** The most that may wait for a reader of the stream before a tick is held back: 256 KB. */
export const MOST_WAITING_BYTES = 262_144
/** A connection whose ticks were held back this many times in a row, a second apart, is closed. */
export const STALLED_TICKS = 10

/**
 * Sends a tick to one connection of the stream, or holds it back.
 *
 * A reader that does not read is not sent more than it can take. One that stays that far behind for
 * ten ticks in a row loses its place: the stream has room for so many connections, and a reader that
 * is gone must not hold one of them.
 * @param state The ticks that were held back in a row so far. Changed in place.
 */
export function sendTick(reader: StreamReader, state: { behind: number }, text: string): void {
  if (reader.bufferedAmount < MOST_WAITING_BYTES) {
    state.behind = 0
    reader.send(text)
    return
  }
  state.behind += 1
  if (state.behind >= STALLED_TICKS) reader.terminate()
}

/** Starting values. */
export const DEFAULT_RATE_LIMITS: RateLimits = {
  read: [40, 1_000],
  quote: [10, 1_000],
  order: [5, 1_000],
  relay: [5, 10_000],
  faucet: [2, 60_000],
}

export interface ApiServerOptions {
  readonly api: DeskApi
  /** Tells the server of everything the chain takes for an account, for whoever follows that account on the stream. */
  readonly onHistory: (listener: (entry: HistoryEntry) => void) => void
  /** The port to listen on. 0 takes any free one. */
  readonly port: number
  readonly host?: string
  readonly scheduler: Scheduler
  readonly logger: Logger
  readonly limits?: RateLimits
  /**
   * The header in which a proxy in front of the server names the client's address. Without
   * it the address of the connection counts.
   */
  readonly clientAddressHeader?: string
  /**
   * Where a caller's network address is: nothing opens from the United States. Default: the table in
   * `services/stack/data`, made from the release of the country file its manifest names.
   */
  readonly countries?: Countries
  /** The most connections the stream holds at once, and the most from one address. */
  readonly maxStreams?: number
  readonly maxStreamsPerAddress?: number
}

export interface ApiServer {
  readonly port: number
  readonly http: Server
  readonly close: () => Promise<void>
}

type Kind = keyof RateLimits
type Handler = (input: unknown, part: string, who: string, where: Country) => unknown

const MAX_BODY = 16_384

/** Counts requests by address and kind in fixed windows of time. */
class Limiter {
  readonly #limits: RateLimits
  readonly #now: () => number
  readonly #windows = new Map<string, { start: number; count: number }>()

  constructor(limits: RateLimits, now: () => number) {
    this.#limits = limits
    this.#now = now
  }

  allow(who: string, kind: Kind): boolean {
    const [most, windowMs] = this.#limits[kind]
    const now = this.#now()
    const key = `${kind}:${who}`
    const window = this.#windows.get(key)
    if (!window || now - window.start >= windowMs) {
      this.#windows.set(key, { start: now, count: 1 })
      if (this.#windows.size > 50_000) this.#forget(now)
      return true
    }
    window.count += 1
    return window.count <= most
  }

  #forget(now: number): void {
    for (const [key, window] of this.#windows) {
      if (now - window.start > 60_000) this.#windows.delete(key)
    }
  }
}

function bodyOf(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new InvalidRequestError('the body is too long'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', reject)
  })
}

/**
 * Serves the open API over HTTP, and the stream over a WebSocket.
 *
 * Every answer is JSON. A request that is malformed is answered 400 with what is wrong with
 * it, one too many from an address 429, and anything that went wrong inside 500 with no
 * detail: what the desk does inside is not a client's to read from an error. An order that
 * the desk refuses is not an error: it is answered 200 with `status: "rejected"` and one of
 * the fixed reasons.
 */
export async function serveApi(options: ApiServerOptions): Promise<ApiServer> {
  const { api, scheduler, logger } = options
  const limiter = new Limiter(options.limits ?? DEFAULT_RATE_LIMITS, scheduler.now)
  const header = options.clientAddressHeader?.toLowerCase()
  const countries = options.countries ?? loadCountries()

  // The network address a request is from: the one the proxy names in its header, or that of the connection. No
  // other header counts, whatever a caller writes in it. A header that names more than one address is no answer:
  // which of them the proxy wrote depends on the proxy, and one of them is the caller's own. Null for that.
  const addressOf = (request: IncomingMessage): string | null => {
    const named = header ? request.headers[header] : undefined
    const written = (Array.isArray(named) ? named : named === undefined ? [] : [named])
      .flatMap((one) => one.split(','))
      .map((one) => one.trim())
      .filter((one) => one.length > 0)
    if (written.length > 1) return null
    return written[0] ?? request.socket.remoteAddress ?? 'unknown'
  }

  const gets: Record<string, { kind: Kind; handle: Handler }> = {
    '/v1/config': { kind: 'read', handle: () => api.config() },
    '/v1/symbols': { kind: 'read', handle: () => api.symbols() },
    '/v1/status': { kind: 'read', handle: () => api.status() },
    '/v1/risk': { kind: 'read', handle: () => api.risk() },
    '/v1/recon/latest': { kind: 'read', handle: () => api.recon() },
    '/v1/stats': { kind: 'read', handle: () => api.stats() },
    '/v1/drills': { kind: 'read', handle: () => api.drills() },
    '/v1/faucet': { kind: 'read', handle: () => api.faucetView() },
    '/v1/here': { kind: 'read', handle: (_input, _part, _who, where) => api.here(where) },
    '/v1/accounts/': { kind: 'read', handle: (_input, part, who) => api.account(part, who) },
    '/v1/candles/': { kind: 'read', handle: (_input, part) => api.candles(part) },
  }
  const posts: Record<string, { kind: Kind; handle: Handler }> = {
    '/v1/quotes': { kind: 'quote', handle: (input) => api.quotes(input) },
    '/v1/orders': {
      kind: 'order',
      handle: (input, _part, who, where) => api.order(input, who, where),
    },
    '/v1/declarations': {
      kind: 'relay',
      handle: (input, _part, who, where) => api.declare(input, who, where),
    },
    '/v1/faucet': { kind: 'faucet', handle: (input, _part, who) => api.faucet(input, who) },
    '/v1/deposits': { kind: 'relay', handle: (input, _part, who) => api.deposit(input, who) },
    '/v1/sessions': { kind: 'relay', handle: (input, _part, who) => api.session(input, who) },
    '/v1/sessions/revoke': {
      kind: 'relay',
      handle: (input, _part, who) => api.revokeSession(input, who),
    },
    '/v1/margin': { kind: 'relay', handle: (input, _part, who) => api.addMargin(input, who) },
    '/v1/close-requests': {
      kind: 'relay',
      handle: (input, _part, who) => api.requestClose(input, who),
    },
    '/v1/levels': { kind: 'relay', handle: (input, _part, who) => api.setLevels(input, who) },
    '/v1/levels/cancel': {
      kind: 'relay',
      handle: (input, _part, who) => api.takeBackLevels(input, who),
    },
    '/v1/withdrawals': {
      kind: 'relay',
      handle: (input, _part, who) => api.requestWithdraw(input, who),
    },
    '/v1/withdrawals/execute': {
      kind: 'relay',
      handle: (input, _part, who) => api.executeWithdraw(input, who),
    },
  }

  const send = (response: ServerResponse, status: number, body: unknown): void => {
    const text = toJson(body)
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
    })
    response.end(text)
  }
  const fail = (response: ServerResponse, status: number, code: string, message: string): void => {
    send(response, status, { error: { code, message } })
  }

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = (request.url ?? '/').split('?')[0] ?? '/'
    if (request.method === 'OPTIONS') {
      send(response, 204, null)
      return
    }
    if (path === '/health') {
      send(response, 200, { ok: true })
      return
    }
    let route: { kind: Kind; handle: Handler } | undefined
    let rawPart = ''
    if (request.method === 'GET') {
      route = Object.hasOwn(gets, path) ? gets[path] : undefined
      if (!route && path.startsWith('/v1/accounts/')) {
        route = gets['/v1/accounts/']
        rawPart = path.slice('/v1/accounts/'.length)
      } else if (!route && path.startsWith('/v1/candles/')) {
        route = gets['/v1/candles/']
        rawPart = path.slice('/v1/candles/'.length)
      }
    } else if (request.method === 'POST') {
      route = Object.hasOwn(posts, path) ? posts[path] : undefined
    }
    if (!route) {
      fail(response, 404, 'NOT_FOUND', 'There is nothing at this address.')
      return
    }
    // Who a request is from, by the key its network address is counted by: every limit by address, the open API's and
    // the stream's, goes by it. An IPv6 address counts by its /64, which one host may hold whole. A request whose
    // address is a list is refused, and costs nothing.
    const address = addressOf(request)
    if (address === null) {
      fail(
        response,
        400,
        'INVALID_REQUEST',
        'The request names more than one network address for its caller.',
      )
      return
    }
    const who = callerKey(address)
    if (!limiter.allow(who, route.kind)) {
      fail(response, 429, 'RATE_LIMIT', 'Too many requests. Try again in a moment.')
      return
    }
    try {
      // Decoded here: after the limiter has counted the request, and where what does not decode is answered 400.
      let part: string
      try {
        part = decodeURIComponent(rawPart)
      } catch {
        throw new InvalidRequestError('the address in the path does not decode')
      }
      let input: unknown
      if (request.method === 'POST') {
        const text = await bodyOf(request)
        try {
          input = JSON.parse(text)
        } catch {
          throw new InvalidRequestError('the body is JSON')
        }
      }
      // Where it is from, by the same address: an order that opens a position is taken from anywhere but the United
      // States, and an address whose country is not known is taken as from anywhere else.
      send(response, 200, await route.handle(input, part, who, countries.of(address)))
    } catch (error) {
      if (error instanceof InvalidRequestError) {
        fail(response, 400, 'INVALID_REQUEST', error.message)
      } else if (error instanceof WouldRevertError) {
        // The contracts would refuse it: the request was well formed, and it is not to be.
        fail(
          response,
          409,
          'REFUSED',
          `The contracts would refuse this: ${error.refusal?.name ?? 'unknown'}.`,
        )
      } else if (error instanceof NotSentError) {
        fail(response, 503, 'NOT_SENT', 'Nothing can be sent to the chain right now.')
      } else if (error instanceof TooBusyError) {
        // An account that was never read, and no read of the chain is to be had for it right now.
        fail(response, 503, 'BUSY', error.message)
      } else if (error instanceof TurnedAwayError) {
        // The caller's address is turned away after its refusals, or the desk has asked its node as much
        // as it may: the request was not tried, and the words say which.
        fail(response, 429, 'RATE_LIMIT', error.message)
      } else {
        logger.error('a request to the open API failed', {
          path,
          error: error instanceof Error ? error.message : String(error),
        })
        fail(response, 500, 'INTERNAL', 'Something went wrong on our side.')
      }
    }
  }

  const http = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      logger.error('a request to the open API could not be answered', {
        error: error instanceof Error ? error.message : String(error),
      })
      if (!response.headersSent)
        fail(response, 500, 'INTERNAL', 'Something went wrong on our side.')
    })
  })

  // ---------------------------------------------------------------- the stream
  const sockets = new Map<
    WebSocket,
    { readonly who: string; account: string | null; behind: number }
  >()
  const most = options.maxStreams ?? 500
  const mostEach = options.maxStreamsPerAddress ?? 10
  const stream = new WebSocketServer({ noServer: true, maxPayload: 1_024 })
  http.on('upgrade', (request, socket, head) => {
    const address = addressOf(request)
    if (address === null) {
      socket.destroy()
      return
    }
    const who = callerKey(address)
    const mine = [...sockets.values()].filter((one) => one.who === who).length
    if (
      (request.url ?? '').split('?')[0] !== '/v1/stream' ||
      sockets.size >= most ||
      mine >= mostEach
    ) {
      socket.destroy()
      return
    }
    stream.handleUpgrade(request, socket, head, (ws) => {
      sockets.set(ws, { who, account: null, behind: 0 })
      ws.send(toJson({ type: 'hello', timeMs: scheduler.now() }))
      ws.on('message', (data) => {
        // The one thing a client says: which account it wants to hear about.
        try {
          const text = Buffer.isBuffer(data) ? data.toString('utf8') : ''
          const message = JSON.parse(text) as { subscribe?: unknown; address?: unknown }
          const state = sockets.get(ws)
          if (state && message.subscribe === 'account' && typeof message.address === 'string') {
            state.account = message.address.toLowerCase()
          }
        } catch {
          ws.close(1003, 'not understood')
        }
      })
      const gone = (): void => {
        sockets.delete(ws)
      }
      ws.on('close', gone)
      ws.on('error', gone)
    })
  })
  options.onHistory((entry) => {
    const text = toJson({ type: 'history', entry })
    for (const [ws, state] of sockets) {
      if (state.account === entry.account.toLowerCase() && ws.readyState === ws.OPEN) ws.send(text)
    }
  })
  let closed = false
  const beat = (): void => {
    if (closed) return
    scheduler.setTimeout(beat, 1_000)
    if (sockets.size === 0) return
    const text = toJson(api.tick())
    for (const [ws, state] of sockets) {
      if (ws.readyState === ws.OPEN) sendTick(ws, state, text)
    }
  }
  beat()

  await listenOn(http, options.port, options.host)
  const { port } = http.address() as AddressInfo
  logger.info('the open API is listening', { port, countriesOfRelease: countries.release })
  return {
    port,
    http,
    close: () =>
      new Promise((resolve) => {
        closed = true
        for (const ws of sockets.keys()) ws.terminate()
        stream.close()
        http.close(() => {
          resolve()
        })
        http.closeAllConnections()
      }),
  }
}
