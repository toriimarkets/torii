import { describe, expect, it } from 'vitest'
import { PositionLine } from '../src/index.ts'

/** A piece of work that ends when the test says so. */
function work(name: string, done: string[]) {
  let finish: () => void = () => undefined
  const ended = new Promise<void>((resolve) => {
    finish = resolve
  })
  return {
    run: async (): Promise<string> => {
      await ended
      done.push(name)
      return name
    },
    finish,
  }
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('the line of one position', () => {
  it('works on one thing at a time, in the order it came', async () => {
    const done: string[] = []
    let emptied = 0
    const line = new PositionLine(() => {
      emptied += 1
    })
    const [a, b, c] = [work('a', done), work('b', done), work('c', done)]
    const results = [line.take(a.run, false), line.take(b.run, false), line.take(c.run, false)]
    expect(line.ordersWaiting).toBe(2)
    // The later ones can end first: they have not begun.
    c.finish()
    b.finish()
    await turn()
    expect(done).toEqual([])
    a.finish()
    expect(await Promise.all(results)).toEqual(['a', 'b', 'c'])
    expect(done).toEqual(['a', 'b', 'c'])
    expect(line.ordersWaiting).toBe(0)
    expect(emptied).toBe(1)
  })

  it('lets what the desk does by force go ahead of every order that waits', async () => {
    const done: string[] = []
    const line = new PositionLine(() => undefined)
    const running = work('the order under way', done)
    const orders = [work('order 1', done), work('order 2', done), work('order 3', done)]
    const forced = work('the forced reduction', done)
    const all = [
      line.take(running.run, false),
      ...orders.map((one) => line.take(one.run, false)),
      // It comes last and is worked on next: a client cannot put it off by sending orders.
      line.take(forced.run, true),
    ]
    for (const one of [...orders, forced]) one.finish()
    running.finish()
    await Promise.all(all)
    expect(done).toEqual([
      'the order under way',
      'the forced reduction',
      'order 1',
      'order 2',
      'order 3',
    ])
  })

  it('goes on after a piece of work that failed', async () => {
    const done: string[] = []
    const line = new PositionLine(() => undefined)
    const failed = line.take(() => Promise.reject(new Error('the hedge was refused')), false)
    const next = work('the next', done)
    const after = line.take(next.run, false)
    next.finish()
    await expect(failed).rejects.toThrow('the hedge was refused')
    expect(await after).toBe('the next')
  })
})
