import { DEFAULT_VIEW, MarketView } from '@desk/marketdata'
import { APP_NAME, INSTRUMENTS } from '@desk/params'
import { Recon } from '@desk/recon'
import { serveRpc } from '@desk/wire'
import { isAddress } from 'viem'
import { describeError } from '../wire/errors.ts'
import { FeedReplica } from '../wire/feed.ts'
import {
  nodeRoutes,
  reconRoutes,
  remoteBreaks,
  remoteDesk,
  remoteProviderBooks,
} from '../wire/ports.ts'
import { AlertWatch, type AlertsKept } from '../alerts.ts'
import { RemoteDesk } from '../api/remote.ts'
import { remindAfterMs } from '../status.ts'
import {
  alertsOf,
  callersOf,
  keySetting,
  numberSetting,
  processBase,
  run,
  setting,
  type Env,
} from './config.ts'

const KIND = new Map(INSTRUMENTS.map((instrument) => [instrument.id, instrument.kind]))

/** When the alert's daily message goes out: at midnight UTC, which is 09:00 in Japan. */
const DAILY_AT_MS = 0
/** What the daily message ends with. `docs/OPERATIONS.md` says the same. */
const DAILY_SAYS =
  'This message comes once a day, at 09:00 in Japan (00:00 UTC). A day without it means that reconciliation, or the way to this chat, is down.'

/**
 * Reconciliation as a process of its own. It holds the attestor's key and no other, reads
 * the providers' statements and the engine's records itself, and tells the risk kernel
 * where a difference stands.
 */
export async function startRecon(env: Env): Promise<() => Promise<void>> {
  const base = processBase('recon', env)
  const { scheduler, logger, access, calls, clock, store } = base
  const simulator = base.peer('SIMULATOR_URL')
  const feed = new FeedReplica({ client: simulator, scheduler, logger })
  const stopFeed = feed.start()
  // A fill that the engine's books hold and the chain has not taken counts as on its way only in a
  // transaction from the relayer's address.
  const relayer = setting(env, 'RELAYER_ADDRESS').trim()
  if (!isAddress(relayer)) throw new RangeError('RELAYER_ADDRESS is not an address')
  const recon = new Recon({
    reader: access.reader,
    calls,
    sender: base.sender(keySetting(env, 'ATTESTOR_PRIVATE_KEY')),
    positions: access.positions,
    providers: remoteProviderBooks(simulator),
    relayer,
    desk: remoteDesk(base.peer('ENGINE_URL')),
    risk: remoteBreaks(base.peer('KERNEL_URL')),
    view: new MarketView(
      feed,
      scheduler,
      (symbolId) => DEFAULT_VIEW[KIND.get(symbolId) ?? 'stock'],
    ),
    clock,
    scheduler,
    logger,
    store,
  })
  recon.start()
  // What needs a person is told to a person from here: this process is not the one that
  // serves the open API, so an engine that has stopped is still reported.
  const alerts = alertsOf(env)
  const stopAlerts = alerts
    ? new AlertWatch({
        read: async () => (await new RemoteDesk(setting(env, 'DESK_API_URL')).status()).alarms,
        send: alerts.send,
        // A list of alarms may be as long as the place it goes to takes in one message.
        mostCharacters: alerts.mostCharacters,
        ...(alerts.goesOn === undefined ? {} : { goesOn: alerts.goesOn }),
        unreadable: 'The open API does not answer: the engine may have stopped.',
        remindEveryMs: remindAfterMs,
        scheduler,
        logger,
        title: APP_NAME,
        // What stands is kept: a reconciliation that starts again does not say all of it a second time.
        kept: store.slot<AlertsKept>('alert-watch'),
        // Once a day it says what stands, or that nothing does: silence on a calm day is then no sign of a watch that
        // has stopped, for the day's message is missing.
        daily: { atMs: DAILY_AT_MS, says: DAILY_SAYS, kept: store.slot<number>('alert-daily') },
      }).start()
    : undefined
  const server = await serveRpc({
    port: numberSetting(env, 'DESK_PORT', 8081),
    callers: callersOf(env),
    routes: { ...reconRoutes(recon), ...nodeRoutes(base.nodeRequests, base.nodeRequestsApart) },
    logger,
    describe: describeError,
  })
  logger.info('reconciliation is listening', { port: server.port })
  return async () => {
    recon.stop()
    stopAlerts?.()
    stopFeed()
    await server.close()
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) run('recon', startRecon)
