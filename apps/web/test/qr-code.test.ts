import { create } from 'qrcode'
import { describe, expect, it } from 'vitest'
import { qrPath } from '../src/components/QrCode.tsx'

/**
 * A link of the length WalletConnect makes: a topic and a key of 64 hexadecimal digits each. Made of repeated digits,
 * so that nothing in the test reads as a key.
 */
const URI = `wc:${'7f'.repeat(32)}@2?relay-protocol=irn&symKey=${'58'.repeat(32)}`

describe('the code to scan', () => {
  it('has one square for each dark module of the matrix, and none for a light one', () => {
    const { modules } = create(URI, { errorCorrectionLevel: 'M' })
    const dark = Array.from(modules.data).filter(Boolean).length
    const { size, path } = qrPath(URI)
    expect(size).toBe(modules.size)
    expect(path.match(/M\d+ \d+h1v1h-1z/g)?.length).toBe(dark)
    // Nothing but squares: the path is the page's own drawing of the matrix.
    expect(path.replace(/M\d+ \d+h1v1h-1z/g, '')).toBe('')
    // The three finder patterns stand in their corners: the first module of the first row is dark.
    expect(path.startsWith('M0 0h1v1h-1z')).toBe(true)
  })

  it('is the same for the same link, and another for another', () => {
    expect(qrPath(URI)).toEqual(qrPath(URI))
    expect(qrPath(`${URI}x`).path).not.toBe(qrPath(URI).path)
  })
})
