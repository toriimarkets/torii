import { systemScheduler } from '@desk/runtime'
import { rpcClient } from '@desk/wire'
import type { TurnedAwayEntry } from '@desk/engine'
import type { HeavyAddress } from '../api/visitors.ts'
import { need } from './setup.ts'

/**
 * `pnpm turn-away`: turns named addresses away from the open API for a day.
 *
 *   pnpm turn-away                       who is turned away now, and whose work had the desk
 *                                        ask its node for the most in the last ten minutes
 *   pnpm turn-away <address> [...]       turns these away for a day: accounts, or the network
 *                                        addresses callers call from, as the list above names them.
 *                                        An IPv6 address turns its whole /64 away
 *
 * It only tightens. Naming an address again makes its day end later, and nothing makes it end
 * sooner: an address comes back by itself a day after it was last named. What only reduces or
 * protects a position is still taken from it, and so are a withdrawal, its payment and the taking
 * back of a request to close. The engine writes the list down, so a restart
 * keeps it. The list also holds the addresses that the desk turned away by itself, each for an
 * hour, and says so: naming one of them here turns it away for a day from now.
 *
 * It reaches the engine inside the desk with the operator's token: `DESK_ENGINE_URL` and
 * `OPERATOR_TOKEN` in `.env`. The list names network addresses, which are somebody's, and so it
 * is printed here and nowhere else.
 */
const addresses = process.argv.slice(2).filter((one) => one !== '--')
const engine = rpcClient({
  baseUrl: need('DESK_ENGINE_URL'),
  token: need('OPERATOR_TOKEN'),
  callee: 'engine',
  scheduler: systemScheduler,
})
const when = (atMs: number): string => new Date(atMs).toISOString().replace(/:\d\d\.\d+Z$/, ' UTC')
const line = (entry: TurnedAwayEntry): string =>
  `  ${entry.address.padEnd(44)} until ${when(entry.untilMs)}${entry.by === 'desk' ? ', by the desk itself' : ''}`

try {
  if (addresses.length > 0) {
    const done = await engine.call<TurnedAwayEntry[]>('operator.turnAway', [addresses])
    console.log('Turned away from the open API:')
    for (const entry of done) console.log(line(entry))
    process.exit(0)
  }
  const { turnedAway, heaviest } = await engine.call<{
    turnedAway: TurnedAwayEntry[]
    heaviest: (HeavyAddress & { deposited?: boolean })[]
  }>('operator.visitors', [])
  console.log(turnedAway.length === 0 ? 'Nobody is turned away.' : 'Turned away now:')
  for (const entry of turnedAway) console.log(line(entry))
  const traders = heaviest.filter((one) => one.whose === 'trader')
  const callers = heaviest.filter((one) => one.whose === 'caller')
  console.log('\nThe requests to the node their work cost in the last ten minutes, the most first:')
  console.log(traders.length === 0 ? '  No trader.' : '  Traders:')
  for (const one of traders) {
    const deposited = one.deposited === true ? 'has deposited' : 'has not deposited'
    console.log(`    ${one.address.padEnd(44)} ${String(one.requests).padStart(5)}  ${deposited}`)
  }
  console.log(callers.length === 0 ? '  No caller.' : '  Network addresses of callers:')
  for (const one of callers) {
    console.log(`    ${one.address.padEnd(44)} ${String(one.requests).padStart(5)}`)
  }
  console.log('\n`pnpm turn-away <address> ...` turns addresses away for a day.')
} catch (error) {
  // An address that is none, or an engine that cannot be reached: either way nobody was turned away.
  console.error(`Nothing was done: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
