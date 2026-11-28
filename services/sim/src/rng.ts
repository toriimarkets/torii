import { createHash } from 'node:crypto'

/**
 * Random numbers that are addressed, not drawn.
 *
 * Number `index` of stream `stream` on simulated day `day` depends only on the seed and
 * on those three values. Nothing is carried from one number to the next. A simulator
 * restarted in the middle of a day therefore reproduces the same market, and two
 * processes given the same seed see the same numbers.
 *
 * Each SHA-256 digest yields four numbers. Only integer steps and additions of doubles
 * are involved, so the results are the same on every machine.
 */

const NUMBERS_PER_BLOCK = 4
const TWO_POW_53 = 2 ** 53
const UNIFORMS_PER_NORMAL = 12

export interface RandomStream {
  /** A number in [0, 1). */
  readonly uniform: (index: number) => number
  /**
   * A number with mean 0 and variance 1, close to normal and always inside -6 to 6: the
   * sum of twelve uniform numbers, minus six. It is independent of `uniform`.
   */
  readonly normal: (index: number) => number
}

function checkIndex(index: number): void {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError('an index is a whole number, 0 or more')
  }
}

/** The random stream named `stream` for one simulated day. */
export function randomStream(seed: string, stream: string, day: number): RandomStream {
  if (seed.includes('\n') || stream.includes('\n')) {
    throw new RangeError('a seed or a stream name cannot contain a line break')
  }
  if (!Number.isSafeInteger(day) || day < 0) throw new RangeError('a day number is 0 or more')

  /** A sequence of numbers in [0, 1) of its own, told apart from the others by `kind`. */
  const sequence = (kind: string): ((index: number) => number) => {
    let cachedIndex = -1
    let cached = Buffer.alloc(0)
    return (index) => {
      const blockIndex = Math.floor(index / NUMBERS_PER_BLOCK)
      if (blockIndex !== cachedIndex) {
        const text = `${seed}\n${stream}\n${day}\n${kind}\n${blockIndex}`
        cached = createHash('sha256').update(text).digest()
        cachedIndex = blockIndex
      }
      const word = cached.readBigUInt64BE((index % NUMBERS_PER_BLOCK) * 8)
      return Number(word >> 11n) / TWO_POW_53
    }
  }
  const forUniform = sequence('uniform')
  const forNormal = sequence('normal')

  return {
    uniform: (index) => {
      checkIndex(index)
      return forUniform(index)
    },
    normal: (index) => {
      checkIndex(index)
      let sum = 0
      for (let i = 0; i < UNIFORMS_PER_NORMAL; i += 1)
        sum += forNormal(index * UNIFORMS_PER_NORMAL + i)
      return sum - UNIFORMS_PER_NORMAL / 2
    },
  }
}
