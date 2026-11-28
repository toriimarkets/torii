import type { Labels } from '@desk/engine'
import { INSTRUMENTS } from '@desk/params'
import { DeskReader, LimitsView } from '@desk/sdk'
import { LPS } from '@desk/sim'
import type { Stack } from '../stack.ts'
import { DeskApi, type DeskApiOptions } from './desk-api.ts'

/**
 * The open API of a desk whose services all run in this process: for the tests, the
 * terminal demo and a desk on one's own machine. A service that was killed and started
 * again is found by name each time, so the API always speaks to the one that is running.
 */
export function apiOf(
  stack: Stack,
  labels: Labels = { bots: new Set(), team: new Set() },
  options: DeskApiOptions = {},
): DeskApi {
  const { chain, calls, domains, clock, scheduler } = stack
  // A connection of its own, as the open API has in the engine's process: what it asks the node is the
  // desk's, and what a test's clients ask is not.
  const reader = new DeskReader(chain.clientsFor('api').public, chain.deployment, scheduler.track)
  const limits = new LimitsView(
    reader,
    INSTRUMENTS.map((instrument) => BigInt(instrument.id)),
    scheduler,
    clock,
  )
  return new DeskApi(
    {
      deployment: chain.deployment,
      get engine() {
        return stack.engine
      },
      reader,
      limits,
      calls,
      domains,
      relay: {
        alive: () => stack.up('relayer') && stack.relayer.alive(),
        submit: (request) => stack.relayer.submit(request),
        faucet: (to) => stack.relayer.faucet(to),
      },
      kernel: () =>
        stack.up('kernel')
          ? stack.kernel.view()
          : Promise.reject(new Error('the risk kernel cannot be reached')),
      positions: () =>
        stack.up('kernel')
          ? { ...stack.kernel.positions(), ...stack.kernel.positionShares() }
          : null,
      recon: () =>
        stack.up('recon')
          ? Promise.resolve(stack.recon.latest())
          : Promise.reject(new Error('reconciliation cannot be reached')),
      margins: () =>
        stack.up('simulator')
          ? LPS.map((lp) => ({ lpId: lp.id, ...stack.simulator.venue.marginOf(lp.id) }))
          : [],
      gas: () => stack.gas.latest,
      baseFee: () => stack.gas.baseFeeWei,
      drills: () => Promise.resolve(stack.simulator.begun),
      labels,
      nodeRequests: () => Promise.resolve(stack.nodeRequests()),
      clock,
      scheduler,
      logger: stack.logger,
    },
    options,
  )
}
