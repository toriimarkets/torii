import fc from 'fast-check'
import { keccak256, recoverAddress, toHex, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { signerOf } from '../src/index.ts'

/** The order of the curve. A signature (r, s, v) and (r, n - s, the other v) recover the same key. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

function otherS(signature: Hex): Hex {
  const r = signature.slice(2, 66)
  const s = BigInt(`0x${signature.slice(66, 130)}`)
  const v = Number.parseInt(signature.slice(130), 16)
  return `0x${r}${(N - s).toString(16).padStart(64, '0')}${v === 27 ? '1c' : '1b'}`
}

describe('who signed a digest', () => {
  const account = privateKeyToAccount(generatePrivateKey())
  const digest = keccak256(toHex('an order'))

  it('is the address of the key that signed', async () => {
    const signature = await account.sign({ hash: digest })
    expect(signerOf(digest, signature)).toBe(account.address)
  })

  it("agrees with the client library's own recovery, for any key and any digest", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        async (keyBytes, digestBytes) => {
          const key = toHex(keyBytes)
          // Zero and values at or past the order of the curve are no keys.
          fc.pre(/^0x(?!0{64})(?!f{32})/.test(key))
          const signer = privateKeyToAccount(key)
          const hash = toHex(digestBytes)
          const signature = await signer.sign({ hash })
          expect(signerOf(hash, signature)).toBe(signer.address)
          expect(signerOf(hash, signature)).toBe(await recoverAddress({ hash, signature }))
        },
      ),
      { numRuns: 50 },
    )
  })

  it('refuses a recovery byte written as 0 or 1, as the contracts do', async () => {
    const signature = await account.sign({ hash: digest })
    const v = Number.parseInt(signature.slice(130), 16)
    const plain = `${signature.slice(0, 130)}0${v - 27}` as Hex
    expect(() => signerOf(digest, plain)).toThrow('the recovery byte of a signature is 27 or 28')
  })

  it('refuses the other s of the same signature, as the contracts do', async () => {
    const signature = await account.sign({ hash: digest })
    const flipped = otherS(signature)
    // The client library recovers the same address from both forms. The contracts take one.
    expect(await recoverAddress({ hash: digest, signature: flipped })).toBe(account.address)
    expect(() => signerOf(digest, flipped)).toThrow('the s of a signature is in the lower half')
  })

  it('takes what the contracts take and nothing else, for any key and any digest', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        async (keyBytes, digestBytes) => {
          const key = toHex(keyBytes)
          fc.pre(/^0x(?!0{64})(?!f{32})/.test(key))
          const signer = privateKeyToAccount(key)
          const hash = toHex(digestBytes)
          const signature = await signer.sign({ hash })
          const v = Number.parseInt(signature.slice(130), 16)
          expect(signerOf(hash, signature)).toBe(signer.address)
          expect(() => signerOf(hash, otherS(signature))).toThrow(RangeError)
          expect(() => signerOf(hash, `${signature.slice(0, 130)}0${v - 27}` as Hex)).toThrow(
            RangeError,
          )
        },
      ),
      { numRuns: 30 },
    )
  })

  it('names another address for another digest, and refuses what is no signature', async () => {
    const signature = await account.sign({ hash: digest })
    expect(signerOf(keccak256(toHex('another order')), signature)).not.toBe(account.address)
    expect(() => signerOf(digest, '0x1234')).toThrow('a signature is 65 bytes')
    expect(() => signerOf('0x12', signature)).toThrow('a digest is 32 bytes')
    expect(() => signerOf(digest, `${signature.slice(0, 130)}05` as Hex)).toThrow(
      'the recovery byte of a signature is 27 or 28',
    )
  })
})
