import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { decodeRecord, encodeRecord, type Logger } from '@desk/runtime'
import { listenOn } from './listen.ts'

/** One thing a service offers to other services. */
export interface Route {
  /** The names of the callers it is offered to. */
  readonly allow: readonly string[]
  /** Does the work. What it throws goes back to the caller as an error of the same name. */
  readonly handle: (args: readonly unknown[], caller: string) => unknown
}

/** An error as it crosses from one service to another: its name, its message, and what else `describe` gave. */
export interface WireError {
  readonly name: string
  readonly message: string
  readonly [field: string]: unknown
}

export interface RpcServerOptions {
  /** The port to listen on. 0 takes any free one. */
  readonly port: number
  /** The address to listen on. Default: every address of the host, the private network's included (`listenOn`). */
  readonly host?: string
  /**
   * The callers this service knows: each one's name, and the SHA-256 in hex of what that caller
   * presents to this service (`credentialHash`). That is not the caller's token, and it is good nowhere
   * else.
   */
  readonly callers: Readonly<Record<string, string>>
  readonly routes: Readonly<Record<string, Route>>
  readonly logger: Logger
  /** What of an error goes to the caller. Default: its name and its message. */
  readonly describe?: (error: unknown) => WireError
  /**
   * Anything that is not a call between services: the open API of the engine. It gets every
   * request whose path does not start with `/rpc/`. Without it such a request is answered 404.
   */
  readonly other?: (request: IncomingMessage, response: ServerResponse) => void
  /** The most bytes a call's body may have. Default: one megabyte. */
  readonly maxBodyBytes?: number
}

export interface RpcServer {
  /** The port it listens on. */
  readonly port: number
  /** The server underneath, for whoever attaches a WebSocket to it. */
  readonly http: Server
  readonly close: () => Promise<void>
}

/** The SHA-256 of a text, in hex. */
export const tokenHash = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex')

/**
 * What a caller presents to one service it calls: a value made from its token and that service's
 * name. A service that is called hears this value and not the token, so it cannot present itself as
 * the caller to any other service: what the caller presents there is another value, and making it
 * takes the token.
 */
export const credentialFor = (token: string, callee: string): string =>
  createHmac('sha256', token).update(`a call to ${callee}`, 'utf8').digest('hex')

/** What a service is told of a caller: the hash of what that caller presents to it, and nothing of its token. */
export const credentialHash = (token: string, callee: string): string =>
  tokenHash(credentialFor(token, callee))

const describeByName = (error: unknown): WireError =>
  error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: 'Error', message: String(error) }

/** Reads a request's body as text, and refuses one that is longer than `most`. */
export function bodyOf(request: IncomingMessage, most: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > most) {
        reject(new RangeError('the body is too long'))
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
 * Starts answering calls.
 *
 * A call is `POST /rpc/<name>` with the arguments as a JSON list. Its answer is always a
 * JSON object: `{"ok":true,"value":…}`, or `{"ok":false,"error":…}` when the work threw. The
 * status says how far the call got: 401 for no token or an unknown one, 403 for a caller the
 * route is not offered to, 404 for no such route, 400 for a body that is not a list.
 */
export async function serveRpc(options: RpcServerOptions): Promise<RpcServer> {
  const { routes, logger } = options
  const describe = options.describe ?? describeByName
  const most = options.maxBodyBytes ?? 1_048_576
  const known = Object.entries(options.callers).map(
    ([name, hash]) => [name, Buffer.from(hash, 'hex')] as const,
  )

  /** Whose credential this is. Every known caller is compared, so that the time says nothing. */
  const callerOf = (header: string | undefined): string | undefined => {
    if (!header?.startsWith('Bearer ')) return undefined
    const given = createHash('sha256').update(header.slice(7), 'utf8').digest()
    let found: string | undefined
    for (const [name, hash] of known) {
      if (hash.length === given.length && timingSafeEqual(hash, given)) found = name
    }
    return found
  }

  const answer = (response: ServerResponse, status: number, body: unknown): void => {
    const text = encodeRecord(body)
    response.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
    })
    response.end(text)
  }

  const call = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const name = decodeURIComponent((request.url ?? '').slice('/rpc/'.length).split('?')[0] ?? '')
    const caller = callerOf(request.headers.authorization)
    if (request.method !== 'POST') {
      answer(response, 405, { ok: false, error: { name: 'Error', message: 'a call is a POST' } })
      return
    }
    if (caller === undefined) {
      answer(response, 401, { ok: false, error: { name: 'Error', message: 'who is calling?' } })
      return
    }
    const route = Object.hasOwn(routes, name) ? routes[name] : undefined
    if (!route) {
      answer(response, 404, {
        ok: false,
        error: { name: 'Error', message: `nothing is called ${name}` },
      })
      return
    }
    if (!route.allow.includes(caller)) {
      logger.warn('a call was refused', { call: name, caller })
      answer(response, 403, {
        ok: false,
        error: { name: 'Error', message: `${name} is not offered to ${caller}` },
      })
      return
    }
    let args: unknown
    try {
      args = decodeRecord(await bodyOf(request, most))
    } catch {
      args = undefined
    }
    if (!Array.isArray(args)) {
      answer(response, 400, {
        ok: false,
        error: { name: 'Error', message: 'the arguments are a JSON list' },
      })
      return
    }
    try {
      const value: unknown = await route.handle(args, caller)
      answer(response, 200, { ok: true, value: value === undefined ? null : value })
    } catch (error) {
      answer(response, 200, { ok: false, error: describe(error) })
    }
  }

  const http = createServer((request, response) => {
    if (request.url?.startsWith('/rpc/')) {
      call(request, response).catch((error: unknown) => {
        logger.error('a call could not be answered', {
          error: error instanceof Error ? error.message : String(error),
        })
        if (!response.headersSent) {
          answer(response, 500, { ok: false, error: { name: 'Error', message: 'no answer' } })
        }
      })
      return
    }
    if (options.other) {
      options.other(request, response)
      return
    }
    answer(response, 404, { ok: false, error: { name: 'Error', message: 'not found' } })
  })
  await listenOn(http, options.port, options.host)
  const { port } = http.address() as AddressInfo
  return {
    port,
    http,
    close: () =>
      new Promise((resolve) => {
        http.close(() => {
          resolve()
        })
        http.closeAllConnections()
      }),
  }
}

/** The routes that offer every listed method of an object, as `<prefix>.<method>`. */
export function expose<T extends object>(
  prefix: string,
  target: T,
  methods: readonly (keyof T & string)[],
  allow: readonly string[],
): Record<string, Route> {
  const routes: Record<string, Route> = {}
  for (const method of methods) {
    routes[`${prefix}.${method}`] = {
      allow,
      handle: (args) => {
        const work = target[method]
        if (typeof work !== 'function') throw new TypeError(`${prefix}.${method} is not a function`)
        return (work as (...given: unknown[]) => unknown).apply(target, [...args])
      },
    }
  }
  return routes
}
