import { InvalidRequestError, NotSentError } from '@desk/sdk'
import { describe, expect, it } from 'vitest'
import { describeError } from '../src/wire/errors.ts'

// A request to a node that fails names the address it asked, and a node's address carries its
// provider's key. An error crosses from one service to another as a name and a message.
const NODE = 'https://node.example/v2/a-key-of-the-node'
const FAILED = `HTTP request failed.\n\nURL: ${NODE}\n\nDetails: fetch failed`

describe('an error as it crosses from one service to another', () => {
  it('carries no path of a web address, whatever kind of error it is', () => {
    const errors = [
      new Error(FAILED),
      new InvalidRequestError(FAILED),
      new NotSentError('settle', new Error(FAILED)),
      FAILED,
    ]
    for (const error of errors) {
      const described = describeError(error)
      expect(JSON.stringify(described)).not.toContain('a-key-of-the-node')
    }
    expect(describeError(new Error(FAILED)).message).toContain('https://node.example/...')
  })

  it('keeps what the receiving service decides by', () => {
    expect(describeError(new InvalidRequestError('the order has expired'))).toMatchObject({
      name: 'InvalidRequestError',
      message: 'the order has expired',
    })
  })
})
