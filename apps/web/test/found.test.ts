import { describe, expect, it } from 'vitest'
import { walletFound } from '../src/wallet/found.ts'

const connector = (provider: () => Promise<unknown>) => ({ getProvider: provider })

describe('whether a browser wallet is there', () => {
  it('is no where the connector has no provider behind it', async () => {
    expect(await walletFound([connector(() => Promise.resolve(undefined))])).toBe(false)
    expect(await walletFound([connector(() => Promise.resolve(null))])).toBe(false)
    expect(await walletFound([])).toBe(false)
  })

  it('is no where the connector fails to answer', async () => {
    expect(await walletFound([connector(() => Promise.reject(new Error('no provider')))])).toBe(
      false,
    )
  })

  it('is yes as soon as one connector has a provider', async () => {
    const provider = { request: () => Promise.resolve(null) }
    expect(await walletFound([connector(() => Promise.resolve(provider))])).toBe(true)
    expect(
      await walletFound([
        connector(() => Promise.reject(new Error('no provider'))),
        connector(() => Promise.resolve(undefined)),
        connector(() => Promise.resolve(provider)),
      ]),
    ).toBe(true)
  })
})
