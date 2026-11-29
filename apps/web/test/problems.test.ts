import { ApiError } from '@desk/sdk/client'
import { InvalidParamsRpcError, UserRejectedRequestError } from 'viem'
import { describe, expect, it } from 'vitest'
import {
  codeOf,
  Plain,
  plainProblem,
  problemOf,
  splitProblem,
  walletDetails,
} from '../src/wallet/problems.ts'

/** No sentence a visitor reads carries a library's or a wallet's own words. */
const raw = /viem@|Invalid parameters|JSON-RPC|Details:|Version:|RPC/

describe('what a visitor is told when something fails', () => {
  it("is the site's and the desk's own words as they are", () => {
    expect(plainProblem(new Plain('The faucet did not pay out. Try again.'))).toBe(
      'The faucet did not pay out. Try again.',
    )
    const refused = new ApiError(409, 'REFUSED', 'The desk shows no price for this size right now.')
    expect(plainProblem(refused)).toBe('The desk shows no price for this size right now.')
  })

  it("is a sentence for the wallet's refusal, never the wallet's words", () => {
    const declined = new UserRejectedRequestError(new Error('User rejected the request.'))
    expect(plainProblem(declined)).toBe(
      'The request was declined in the wallet. Try again when you are ready.',
    )
    // The words MetaMask's app gave the owner's iPhone, through the library.
    const unknownAccount = new InvalidParamsRpcError(
      Object.assign(new Error('Invalid parameters: must provide an Ethereum address.'), {
        code: -32602,
      }),
    )
    const told = plainProblem(unknownAccount)
    expect(told).toBe(
      'The wallet could not sign for this page. Connect the wallet again, then try again.',
    )
    expect(told).not.toMatch(raw)
    const otherNetwork = new InvalidParamsRpcError(
      Object.assign(new Error('Provided chainId "84532" must match the active chainId "1"'), {
        code: -32602,
      }),
    )
    expect(plainProblem(otherNetwork)).toBe(
      'The wallet is on another network than the desk. Let it switch when it asks, then try again.',
    )
  })

  it("finds the code where a wallet puts it: on a plain object, or inside an internal error's data", () => {
    expect(plainProblem({ code: 4001, message: 'User denied account authorization' })).toBe(
      'The request was declined in the wallet. Try again when you are ready.',
    )
    const internal = {
      code: -32603,
      message: 'Internal JSON-RPC error.',
      data: { originalError: { code: 4902, message: 'Unrecognized chain ID "0x14a34".' } },
    }
    expect(codeOf(internal)).toBe(4902)
    expect(plainProblem(internal)).toBe(
      'The wallet does not know the network of the desk yet. Add it when the wallet asks, then try again.',
    )
    expect(plainProblem({ code: -32002, message: 'Request already pending' })).toBe(
      'The wallet already has a request open. Answer it in the wallet, then try again.',
    )
    expect(plainProblem({ code: 5000, message: 'Something of the wallet' })).toBe(
      'The wallet could not do this. Try again, and if it fails again, connect the wallet again.',
    )
  })

  it('says plainly that the desk did not answer, or that something did not work', () => {
    expect(plainProblem(new TypeError('Failed to fetch'))).toBe(
      'The desk did not answer. Try again in a moment.',
    )
    const technical = new Error('The request took too long to respond. Version: viem@2.57.13')
    expect(plainProblem(technical)).toBe('That did not work. Try again.')
    expect(plainProblem('a string')).toBe('That did not work. Try again.')
  })
})

describe("the wallet's own words, kept under the sentence for a screenshot", () => {
  it("are the innermost code and the wallet's first line", () => {
    const internal = {
      code: -32603,
      message: 'Internal JSON-RPC error.',
      data: {
        originalError: { code: 4902, message: 'Unrecognized chain ID "0x14a34".\nTry adding it.' },
      },
    }
    expect(walletDetails(internal)).toBe('code 4902: Unrecognized chain ID "0x14a34".')
    expect(walletDetails(new Plain('The faucet did not pay out. Try again.'))).toBeNull()
    expect(walletDetails(new TypeError('Failed to fetch'))).toBeNull()
  })

  it('follow the sentence, and only for a wallet', () => {
    const refused = { code: 4001, message: 'User rejected the request.' }
    expect(splitProblem(problemOf(refused))).toEqual({
      sentence: 'The request was declined in the wallet. Try again when you are ready.',
      details: 'code 4001: User rejected the request.',
    })
    expect(
      splitProblem(problemOf(new Plain('The deposit did not go through. Try again.'))),
    ).toEqual({
      sentence: 'The deposit did not go through. Try again.',
      details: null,
    })
  })

  it('let a step say what failed where nothing more is known of it', () => {
    expect(
      problemOf(new Error('no connector'), 'The wallet did not connect. Unlock it and try again.'),
    ).toBe('The wallet did not connect. Unlock it and try again.')
    expect(splitProblem(problemOf({ code: 4001, message: 'No.' }, 'A fallback')).sentence).toBe(
      'The request was declined in the wallet. Try again when you are ready.',
    )
  })
})
