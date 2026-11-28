import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { memoryLogger, VirtualScheduler } from '@desk/runtime'
import { GasWatch } from '@desk/sdk'
import { describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
/** The address of a node as a provider gives it out: its key is the last part of the path. */
const NODE = 'https://node.invalid/v2/MADE-UP-KEY-0123456789'

const run = (fixture: string, ...args: string[]) => {
  const ended = spawnSync(process.execPath, [path.join(here, 'fixtures', fixture), NODE, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  return { status: ended.status, said: `${ended.stdout}\n${ended.stderr}` }
}

/**
 * What a process says when it ends on an error.
 *
 * A request to a node that fails carries the node's address in its message, and a provider's
 * key is part of that address. Every logger cuts an address down to its host. But a task that
 * fails ends its process, and what Node prints of an error that nobody handled is the whole of
 * it: on a host, into logs that are kept for days. So the last line of a process goes through
 * its logger as well, and the operator's commands end in one line.
 *
 * From the independent review's check of the first fix.
 */
describe('a process that ends on an error names no node beyond its host', () => {
  it.each(['exception', 'rejection'])('a service, on an uncaught %s', (how) => {
    const { status, said } = run('a-service-that-dies.ts', how)
    expect(status).toBe(1)
    expect(said).toContain('the process ends on an error nobody handled')
    expect(said).toContain('https://node.invalid/...')
    expect(said).not.toContain('MADE-UP-KEY')
    // One line of the service's own log, and nothing that Node adds of its own.
    expect(said).not.toContain('at ')
    expect(JSON.parse(said.trim().split('\n').at(-1) ?? '{}')).toMatchObject({
      service: 'fixture',
      level: 'error',
    })
  })

  it("one of the operator's commands", () => {
    const { status, said } = run('a-command-that-dies.ts')
    expect(status).toBe(1)
    expect(said.trim()).toBe(
      'HTTP request failed. Status: 429 URL: https://node.invalid/... Details: Too Many Requests',
    )
  })

  it('and the gas watch goes on after a read that failed: the next look asks again', async () => {
    const scheduler = new VirtualScheduler(1_000)
    const log = memoryLogger()
    let asked = 0
    const client = {
      multicall: () => {
        asked += 1
        return asked === 1
          ? Promise.reject(new Error(`HTTP request failed. URL: ${NODE}`))
          : Promise.resolve([10n ** 18n])
      },
      getFeeHistory: () => Promise.resolve({ baseFeePerGas: [7_000_000n] }),
    }
    const watch = new GasWatch({
      client: client as never,
      accounts: [
        {
          role: 'relayer',
          address: '0x0000000000000000000000000000000000000001',
          atTheCapWei: 10n ** 15n,
        },
      ],
      scheduler,
      logger: log.logger,
    })
    const stop = watch.start(60_000)
    await scheduler.advanceBy(1_000)
    expect(log.lines.map((line) => line.event)).toEqual([
      'the balances of the sending keys could not be read',
    ])
    expect(JSON.stringify(log.lines)).not.toContain('MADE-UP-KEY')
    await scheduler.advanceBy(60_000)
    expect(asked).toBe(2)
    expect(watch.latest[0]).toMatchObject({ role: 'relayer', low: false })
    stop()
  })
})
