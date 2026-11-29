// The simulator works a candle answer out on its one thread, and a first answer of many days walks many days of the
// path. Anybody can ask for one: `GET /v1/candles/<symbol>/<interval>`, and the open API hands the question on for each
// symbol and interval once a second. The engine and the risk kernel ask the same process for the feed twice a second,
// give an answer two seconds, and take a feed three seconds old for no feed at all (`FeedReplica`). A symbol that shows
// the kernel no price for ten seconds is said, and one that shows none for sixty is closed onchain, which a person
// reopens.
//
// This file serves a simulator's routes as its process does (`serveRpc`, `simulatorRoutes`), on a market four hundred
// simulated days old, and holds a copy of its feed as the engine does (`FeedReplica`). It asks for the first candles
// of hours and of days of all twelve symbols at once, as the open API would on forty-eight requests from outside, and
// holds the copy of the feed to show a price all along: the simulator works a first answer out a day of the path at a
// time, and answers its feed in between. Then it asks the same again, when the candles are kept. In real time.

import { INSTRUMENTS, type ClockConfig } from '@desk/params'
import { silentLogger, systemScheduler } from '@desk/runtime'
import { Simulator, type Candles } from '@desk/sim'
import { credentialHash, rpcClient, serveRpc } from '@desk/wire'
import { describe, expect, it } from 'vitest'
import { FeedReplica } from '../src/wire/feed.ts'
import { simulatorRoutes } from '../src/wire/ports.ts'

/** A market older than the desk's needs: a live one is three hundred simulated days old in five days. */
const DAY = 400
/** The intervals whose first answers walk the most of the path. */
const LONG = ['1h', '4h', '8h', '1d'] as const
const FX = 1

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

describe('the feed while the simulator works first answers out', () => {
  it('shows a price all along while the first answers of hours and days are worked out', async () => {
    const clock: ClockConfig = {
      epochMs: Date.now() - DAY * 1_800_000 - 700_000,
      daySeconds: 1_800,
    }
    const simulator = new Simulator({ seed: 'the feed while it works', clock }, systemScheduler)
    const token = 'a token of this test alone'
    const server = await serveRpc({
      port: 0,
      host: '127.0.0.1',
      callers: { engine: credentialHash(token, 'simulator') },
      routes: simulatorRoutes(simulator, systemScheduler, clock),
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
      let longest = 0
      let since: number | null = null
      const looking = (async () => {
        while (state.watching) {
          const book = feed.bookOf('LP-01', FX)
          const now = Date.now()
          if (book === null) since ??= now
          else if (since !== null) {
            without += now - since
            longest = Math.max(longest, now - since)
            since = null
          }
          await sleep(20)
        }
        if (since !== null) {
          without += Date.now() - since
          longest = Math.max(longest, Date.now() - since)
        }
      })()
      const started = Date.now()
      await work()
      const took = Date.now() - started
      await sleep(afterMs)
      state.watching = false
      await looking
      return { took, without, longest }
    }
    try {
      // The copy has heard the simulator, and the market has shown today's prices.
      for (let tries = 0; feed.bookOf('LP-01', FX) === null && tries < 400; tries += 1)
        await sleep(50)
      expect(feed.bookOf('LP-01', FX)).not.toBeNull()
      await sleep(3_000)
      // Quiet, the copy shows a price all along: what follows is the candles' doing.
      const quiet = await watched(() => sleep(5_000), 0)
      expect(quiet.without).toBe(0)
      const ask = async (): Promise<void> => {
        await Promise.all(
          INSTRUMENTS.flatMap((instrument) =>
            LONG.map(async (interval) => {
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
      // The first answers, and four seconds after them: never a moment without a price.
      const first = await watched(ask, 4_000)
      expect(first.without).toBe(0)
      // Asked again, the candles are kept.
      const next = await watched(ask, 4_000)
      expect(next.without).toBe(0)
      expect(next.took).toBeLessThan(first.took)
    } finally {
      stopFeed()
      await server.close()
    }
  }, 600_000)
})
