import { Relayer } from '@desk/relayer'
import { serveRpc } from '@desk/wire'
import { describeError } from '../wire/errors.ts'
import { nodeRoutes, relayerRoutes } from '../wire/ports.ts'
import { callersOf, keySetting, numberSetting, processBase, run, type Env } from './config.ts'

/**
 * The relayer as a process of its own. It holds the key that pays the gas and no other. It writes
 * down what it sends and no block has taken yet, in its directory, so that a start of it carries
 * that on. On the host the directory is on its volume, which outlives a restart and a deployment.
 */
export async function startRelayer(env: Env): Promise<() => Promise<void>> {
  const base = processBase('relayer', env)
  const { scheduler, logger, access, calls } = base
  const relayer = new Relayer({
    sender: base.sender(keySetting(env, 'RELAYER_PRIVATE_KEY')),
    reader: access.reader,
    calls,
    relaysTo: [base.deployment.contracts.settlement, base.deployment.contracts.vault],
    scheduler,
    logger,
  })
  const server = await serveRpc({
    port: numberSetting(env, 'DESK_PORT', 8081),
    callers: callersOf(env),
    routes: {
      ...relayerRoutes(relayer, scheduler),
      ...nodeRoutes(base.nodeRequests, base.nodeRequestsApart),
    },
    logger,
    describe: describeError,
  })
  logger.info('the relayer is listening', { port: server.port, address: relayer.address })
  return async () => {
    relayer.stop()
    await server.close()
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) run('relayer', startRelayer)
