// The candles a simulator works out when it starts.
//
// A first answer of the long intervals walks up to sixty simulated days of the path, and a simulator that has just
// started has worked none of it out: after a restart the first visitors to open a chart in hours or days would wait for
// it, the more of them the longer. So the simulator as a process works those candles out for every symbol once it
// listens (`warmCandles`), one symbol and interval after another, a day of the path at a time with a pause after each.
//
// This file serves a simulator's routes as its process does (`serveRpc`, `simulatorRoutes`), on a market four hundred
// simulated days old, starts the warm-up as the process does, and holds a copy of its feed as the engine does
// (`FeedReplica`): the copy shows a price all along. Once the warm-up is over, every first answer of the long intervals
// of all twelve symbols comes at once. In real time.

import { INSTRUMENTS, type ClockConfig } from '@desk/params'
import { memoryLogger, silentLogger, systemScheduler } from '@desk/runtime'
import { CandleBook, Simulator, WARMED_INTERVALS, type Candles } from '@desk/sim'
import { credentialHash, rpcClient, serveRpc } from '@desk/wire'
import { describe, expect, it } from 'vitest'
import { FeedReplica } from '../src/wire/feed.ts'
import { simulatorRoutes, warmCandles } from '../src/wire/ports.ts'

/** A market older than sixty days, as a live one is within two days. */
const DAY = 400
const FX = 1

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

describe('the candles a simulator works out when it starts', () => {
  it('shows a price all along while it works them out, and answers every chart at once afterwards', async () => {
    const clock: ClockConfig = {
      epochMs: Date.now() - DAY * 1_800_000 - 700_000,
      daySeconds: 1_800,
    }
    const simulator = new Simulator({ seed: 'the candles when it starts', clock }, systemScheduler)
    const candles = new CandleBook(simulator.market, clock)
    const token = 'a token of this test alone'
    const server = await serveRpc({
      port: 0,
      host: '127.0.0.1',
      callers: { engine: credentialHash(token, 'simulator') },
      routes: simulatorRoutes(simulator, systemScheduler, clock, candles),
      logger: silentLogger,
    })
    const client = rpcClient({
      baseUrl: `http://127.0.0.1:${String(server.port)}`,
      token,
      callee: 'simulator',
      scheduler: systemScheduler,
    })
    const feed = new FeedReplica({ client, scheduler: systemScheduler, logger: silentLogger })
    const stopFeed = feed.start()
    /** Looks at the copy of the feed every 20 ms while `work` runs, and for a while after: how long it showed no book. */
    const watched = async (work: () => Promise<void>, afterMs: number) => {
      // Read by the look below while the work runs, and set when it is over.
      const state = { watching: true }
      let without = 0
      let since: number | null = null
      const looking = (async () => {
        while (state.watching) {
          const book = feed.bookOf('LP-01', FX)
          const now = Date.now()
          if (book === null) since ??= now
          else if (since !== null) {
            without += now - since
            since = null
          }
          await sleep(20)
        }
        if (since !== null) without += Date.now() - since
      })()
      const started = Date.now()
      await work()
      const took = Date.now() - started
      await sleep(afterMs)
      state.watching = false
      await looking
      return { took, without }
    }
    const log = memoryLogger()
    try {
      // The copy has heard the simulator, and the market has shown today's prices.
      for (let tries = 0; feed.bookOf('LP-01', FX) === null && tries < 400; tries += 1)
        await sleep(50)
      expect(feed.bookOf('LP-01', FX)).not.toBeNull()
      // The warm-up, as the process starts it once it listens, and two seconds after it.
      const warming = await watched(
        () => warmCandles(candles, systemScheduler, log.logger, () => false),
        2_000,
      )
      expect(warming.without, 'the copy of the feed showed no price').toBe(0)
      expect(
        log.lines.filter(
          (line) => line.event === 'the candles of the long intervals are worked out',
        ),
      ).toHaveLength(1)
      // Every first answer of the long intervals of all twelve symbols, at once, as the open API would ask them.
      const ask = async (): Promise<void> => {
        await Promise.all(
          INSTRUMENTS.flatMap((instrument) =>
            WARMED_INTERVALS.map(async (interval) => {
              const answer = await client.call<Candles>(
                'sim.candles',
                [instrument.id, interval],
                120_000,
              )
              expect(answer.candles.length).toBeGreaterThan(0)
            }),
          ),
        )
      }
      const charts = await watched(ask, 1_000)
      expect(charts.without).toBe(0)
      // They walk nothing more of the path: a small part of what the warm-up took.
      expect(charts.took * 5).toBeLessThan(warming.took)
    } finally {
      stopFeed()
      await server.close()
    }
  }, 600_000)
})
