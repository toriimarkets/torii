import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { memoryLogger, systemScheduler } from '@desk/runtime'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  credentialFor,
  credentialHash,
  expose,
  RefusedError,
  remote,
  rpcClient,
  serveRpc,
  tokenHash,
  UnreachableError,
  type RpcServer,
  type WireError,
} from '../src/index.ts'

class NotToday extends Error {
  readonly day: number
  constructor(day: number) {
    super(`not on day ${day}`)
    this.name = 'NotToday'
    this.day = day
  }
}

interface Ledger {
  readonly add: (a: bigint, b: bigint) => Promise<bigint>
  readonly echo: (value: unknown) => Promise<unknown>
  readonly refuse: (day: number) => Promise<never>
  readonly slow: () => Promise<string>
}

describe('a call from one service to another', () => {
  let server: RpcServer
  const log = memoryLogger()
  const ledger: Ledger = {
    add: (a, b) => Promise.resolve(a + b),
    echo: (value) => Promise.resolve(value),
    refuse: (day) => Promise.reject(new NotToday(day)),
    slow: () =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve('late')
        }, 500)
      }),
  }
  const client = (token: string, timeoutMs?: number) =>
    rpcClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token,
      callee: 'ledger',
      scheduler: systemScheduler,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      revive: (error: WireError) =>
        error.name === 'NotToday' ? new NotToday(Number(error.day)) : new Error(error.message),
    })

  beforeAll(async () => {
    server = await serveRpc({
      port: 0,
      host: '127.0.0.1',
      callers: {
        engine: credentialHash('engine-token', 'ledger'),
        recon: credentialHash('recon-token', 'ledger'),
      },
      routes: {
        ...expose('ledger', ledger, ['add', 'echo', 'refuse', 'slow'], ['engine']),
        ...expose(
          'ledger',
          { read: () => Promise.resolve('for both') },
          ['read'],
          ['engine', 'recon'],
        ),
      },
      logger: log.logger,
      describe: (error) =>
        error instanceof NotToday
          ? { name: error.name, message: error.message, day: error.day }
          : { name: 'Error', message: error instanceof Error ? error.message : String(error) },
      other: (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('the open side')
      },
    })
  })

  afterAll(async () => {
    await server.close()
  })

  it('carries arguments and results, whole numbers of any size included', async () => {
    const there = remote<Ledger>(client('engine-token'), 'ledger', [
      'add',
      'echo',
      'refuse',
      'slow',
    ])
    expect(await there.add(2n ** 80n, 1n)).toBe(2n ** 80n + 1n)
    const value = { size: -5n, lots: [1n, 2n], name: 'LP-S1', none: null, yes: true, at: 1.5 }
    expect(await there.echo(value)).toEqual(value)
    expect(await there.echo(undefined)).toBeNull()
  })

  it('hands an error back as the error it was', async () => {
    const there = remote<Ledger>(client('engine-token'), 'ledger', ['refuse'])
    const thrown = await there.refuse(3).catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(NotToday)
    expect((thrown as NotToday).day).toBe(3)
  })

  it('lets a caller in only where it is named', async () => {
    const recon = client('recon-token')
    expect(await recon.call('ledger.read', [])).toBe('for both')
    const refused = await recon.call('ledger.add', [1n, 2n]).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(RefusedError)
    expect((refused as RefusedError).status).toBe(403)
    expect(log.lines.at(-1)).toMatchObject({
      event: 'a call was refused',
      fields: { call: 'ledger.add', caller: 'recon' },
    })
  })

  it('lets nobody in without a token it knows', async () => {
    const stranger = await client('some-other-token')
      .call('ledger.read', [])
      .catch((error: unknown) => error)
    expect((stranger as RefusedError).status).toBe(401)
    const bare = await fetch(`http://127.0.0.1:${server.port}/rpc/ledger.read`, { method: 'POST' })
    expect(bare.status).toBe(401)
  })

  it('answers 404 for what it does not offer, and 400 for arguments that are no list', async () => {
    const none = await client('engine-token')
      .call('ledger.nothing', [])
      .catch((error: unknown) => error)
    expect((none as RefusedError).status).toBe(404)
    const inherited = await client('engine-token')
      .call('toString', [])
      .catch((error: unknown) => error)
    expect((inherited as RefusedError).status).toBe(404)
    const bad = await fetch(`http://127.0.0.1:${server.port}/rpc/ledger.read`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credentialFor('engine-token', 'ledger')}` },
      body: '{"not":"a list"}',
    })
    expect(bad.status).toBe(400)
  })

  it('says of a call that got no answer whether it can have arrived', async () => {
    const late = await client('engine-token', 50)
      .call('ledger.slow', [])
      .catch((error: unknown) => error)
    expect(late).toBeInstanceOf(UnreachableError)
    expect((late as UnreachableError).delivered).toBe('unknown')

    // A port that something listened on a moment ago, and nothing does now.
    const gone = await serveRpc({
      port: 0,
      host: '127.0.0.1',
      callers: {},
      routes: {},
      logger: log.logger,
    })
    await gone.close()
    const nobody = await rpcClient({
      baseUrl: `http://127.0.0.1:${gone.port}`,
      token: 'engine-token',
      callee: 'ledger',
      scheduler: systemScheduler,
    })
      .call('ledger.read', [])
      .catch((error: unknown) => error)
    expect(nobody).toBeInstanceOf(UnreachableError)
    expect((nobody as UnreachableError).delivered).toBe(false)
  })

  it('leaves everything that is not a call to whoever else answers there', async () => {
    const open = await fetch(`http://127.0.0.1:${server.port}/v1/status`)
    expect(await open.text()).toBe('the open side')
  })

  it('holds of a caller only the hash of what the caller presents to it', () => {
    const held = credentialHash('engine-token', 'ledger')
    expect(held).toMatch(/^[0-9a-f]{64}$/)
    expect(held).not.toBe(tokenHash('engine-token'))
    // What a caller presents differs from service to service, and the token is in none of it.
    expect(credentialFor('engine-token', 'ledger')).not.toBe(
      credentialFor('engine-token', 'kernel'),
    )
    expect(credentialFor('engine-token', 'ledger')).not.toContain('engine-token')
    expect(held).toBe(tokenHash(credentialFor('engine-token', 'ledger')))
  })

  it('does not take a token itself for a credential', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/rpc/ledger.read`, {
      method: 'POST',
      headers: { authorization: 'Bearer engine-token', 'content-type': 'application/json' },
      body: '[]',
    })
    expect(response.status).toBe(401)
  })
})

/**
 * From a finding of the independent review. A service had one token for all its peers and sent it
 * as it was, so every service it called heard it, and that token opened every other service for
 * that caller. The engine hears reconciliation's token each day, when reconciliation asks for the
 * books, and with it the engine could tell the risk kernel that no difference stands: the kernel
 * answered 200 and dropped its list of closed symbols. That closing is how an engine that is taken
 * over is caught.
 */
describe('what a called service hears of its caller', () => {
  let kernel: RpcServer
  let engine: Server
  let heard: string | undefined
  const told: unknown[] = []

  beforeAll(async () => {
    kernel = await serveRpc({
      port: 0,
      host: '127.0.0.1',
      callers: {
        engine: credentialHash('engine-token', 'kernel'),
        recon: credentialHash('recon-token', 'kernel'),
      },
      routes: {
        ...expose(
          'risk',
          {
            breaks: (symbolIds: unknown) => {
              told.push(symbolIds)
              return Promise.resolve(null)
            },
          },
          ['breaks'],
          ['recon'],
        ),
      },
      logger: memoryLogger().logger,
    })
    // An engine that somebody has taken over: it keeps what it is sent.
    engine = createServer((request, response) => {
      heard = request.headers.authorization
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"ok":true,"value":[]}')
    })
    await new Promise<void>((resolve) => {
      engine.listen(0, '127.0.0.1', resolve)
    })
  })

  afterAll(async () => {
    await kernel.close()
    await new Promise((resolve) => engine.close(resolve))
  })

  it('does not let that service speak for the caller anywhere else', async () => {
    const reconTo = (callee: string, port: number) =>
      rpcClient({
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'recon-token',
        callee,
        scheduler: systemScheduler,
      })
    // Reconciliation asks the engine for its books, as it does every day.
    await reconTo('engine', (engine.address() as AddressInfo).port).call('desk.books', [])
    expect(heard).toMatch(/^Bearer [0-9a-f]{64}$/)

    // The engine speaks to the kernel with what it heard, as reconciliation: no difference stands.
    const response = await fetch(`http://127.0.0.1:${kernel.port}/rpc/risk.breaks`, {
      method: 'POST',
      headers: { authorization: heard ?? '', 'content-type': 'application/json' },
      body: '[[]]',
    })
    expect(response.status).toBe(401)
    expect(told).toEqual([])

    // Reconciliation itself is heard by the kernel as before.
    await reconTo('kernel', kernel.port).call('risk.breaks', [[3]])
    expect(told).toEqual([[3]])
  })
})
