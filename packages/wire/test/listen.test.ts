import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { listenOn } from '../src/index.ts'

/**
 * A server on a machine that refuses some addresses: asked to listen on one of them, it
 * fails as the system would, with the given code. Every other address it listens on for real.
 */
function refusing(codes: Readonly<Record<string, string>>): { http: Server; asked: string[] } {
  const http = createServer()
  const asked: string[] = []
  const listen = http.listen.bind(http) as (port: number, host: string, done: () => void) => Server
  http.listen = ((port: number, host: string, done: () => void) => {
    asked.push(host)
    const code = codes[host]
    if (code === undefined) return listen(port, host, done)
    queueMicrotask(() => {
      http.emit('error', Object.assign(new Error(`listen ${code}: ${host}`), { code }))
    })
    return http
  }) as Server['listen']
  return { http, asked }
}

describe('a server starts listening', () => {
  const open: Server[] = []
  afterEach(() => {
    for (const http of open.splice(0)) http.close()
  })

  it('on every address of the machine when no host is named', async () => {
    const { http, asked } = refusing({})
    open.push(http)
    await listenOn(http, 0)
    expect(asked).toEqual(['::'])
    expect((http.address() as AddressInfo).port).toBeGreaterThan(0)
  })

  it('on every IPv4 address where the machine has no IPv6', async () => {
    const { http, asked } = refusing({ '::': 'EAFNOSUPPORT' })
    open.push(http)
    await listenOn(http, 0)
    expect(asked).toEqual(['::', '0.0.0.0'])
    const address = http.address() as AddressInfo
    expect(address.family).toBe('IPv4')
    expect(address.address).toBe('0.0.0.0')
    // It is asked on the loopback address and answers.
    http.on('request', (_request, response) => {
      response.end('here')
    })
    const answer = await fetch(`http://127.0.0.1:${address.port}/`)
    expect(await answer.text()).toBe('here')
  })

  it('on the host it is given, and nowhere else if that fails', async () => {
    const named = refusing({})
    open.push(named.http)
    await listenOn(named.http, 0, '127.0.0.1')
    expect(named.asked).toEqual(['127.0.0.1'])
    expect((named.http.address() as AddressInfo).address).toBe('127.0.0.1')

    const refused = refusing({ '::1': 'EAFNOSUPPORT' })
    await expect(listenOn(refused.http, 0, '::1')).rejects.toMatchObject({ code: 'EAFNOSUPPORT' })
    expect(refused.asked).toEqual(['::1'])
  })

  it('does not hide another failure behind the fallback', async () => {
    const { http, asked } = refusing({ '::': 'EADDRINUSE' })
    await expect(listenOn(http, 0)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(asked).toEqual(['::'])
  })
})
