import { describe, expect, it } from 'vitest'
import { fitForLog, memoryLogger } from '../src/index.ts'

// The address of a node carries its provider's key in its path, and the client library puts the
// address of a request that failed into the error's message.
const NODE = 'https://node.example/v2/a-key-of-the-node'
const FAILED = `HTTP request failed.\n\nURL: ${NODE}\nRequest body: {"method":"eth_call"}\n\nDetails: fetch failed`

describe('what a log line may carry', () => {
  it('cuts every web address down to its scheme and its host', () => {
    expect(fitForLog(FAILED)).toBe(
      'HTTP request failed.\n\nURL: https://node.example/...\nRequest body: {"method":"eth_call"}\n\nDetails: fetch failed',
    )
    expect(fitForLog('wss://stream.example:8546/ws/key?token=abc and more')).toBe(
      'wss://stream.example:8546/... and more',
    )
    // A name and a password in front of the host go as well.
    expect(fitForLog('asked http://user:secret@127.0.0.1:8545/')).toBe(
      'asked http://127.0.0.1:8545/...',
    )
    // What is cut reaches to the next space, quote or bracket: a comma that follows goes with it.
    expect(fitForLog('two: https://a.example/x, (https://b.example/y)')).toBe(
      'two: https://a.example/... (https://b.example/...)',
    )
  })

  it('leaves a text without an address as it is', () => {
    for (const text of [
      '',
      'the order has expired',
      'price 34180000 at 12:00:01',
      'http is a word',
    ]) {
      expect(fitForLog(text)).toBe(text)
    }
  })

  it('holds for every line of every logger, whoever wrote the field and however deep it lies', () => {
    const { logger, lines } = memoryLogger()
    const service = logger.with({ service: 'engine', asked: NODE })
    service.error('a request to the open API failed', {
      error: FAILED,
      tried: [{ at: NODE }, 'plain'],
      size: 600n,
      count: 3,
    })
    expect(
      JSON.stringify(lines, (_key, value: unknown) =>
        typeof value === 'bigint' ? `${value}` : value,
      ),
    ).not.toContain('a-key-of-the-node')
    expect(lines[0]?.fields).toEqual({
      service: 'engine',
      asked: 'https://node.example/...',
      error: fitForLog(FAILED),
      tried: [{ at: 'https://node.example/...' }, 'plain'],
      size: 600n,
      count: 3,
    })
  })
})
