/**
 * The demo in the terminal: `pnpm demo`.
 *
 * It starts a chain on this machine, deploys the contracts to it, starts every service in
 * this process, and plays the demo path in virtual time: six simulated days in well under
 * a minute. Nothing leaves the machine.
 */
import { startVirtualChain } from '@desk/localchain'
import { APP_NAME } from '@desk/params'
import { startStack } from '../stack.ts'
import { usd } from './format.ts'
import { runDemo, type Printer } from './steps.ts'

const rule = '-'.repeat(100)
const printer: Printer = {
  step: (number, title) => {
    console.log(`\n${String(number).padStart(2)}. ${title}`)
  },
  line: (text) => {
    console.log(`    ${text}`)
  },
}

console.log(rule)
console.log(`${APP_NAME}: decide the worst-case loss first.`)
console.log('Testnet simulation. Simulated prices. Test tokens have no value.')
console.log(
  'No real stocks, derivatives or money are involved. Not an offer of any financial product or service.',
)
console.log(rule)
console.log('Starting a local chain, deploying the contracts and starting the services ...')

// How long the run takes on the wall clock. The services themselves never read it.
const startedAt = Date.now()
const chain = await startVirtualChain()
const stack = await startStack(chain, chain.scheduler)
try {
  const result = await runDemo(chain, stack, printer)
  const sent = result.transactions.filter((transaction) => !transaction.reverted).length
  const refused = result.transactions.length - sent
  console.log(`\n${rule}`)
  console.log(
    `${result.daysSimulated} simulated days in ${((Date.now() - startedAt) / 1_000).toFixed(0)} s. ${sent} transactions of the demo settled, ${refused} reverted on purpose.`,
  )
  console.log(
    `Bad debt of the limit lock: ${usd(result.badDebtUsd)}, against a budget of ${usd(result.singleSymbolBudgetUsd)} for one side of one stock. Bad debt of everything else: ${usd(result.badDebtElsewhereUsd)}.`,
  )
  console.log(
    `Forced reductions in ${result.daysSimulated} days of accounts at full leverage: ${result.forcedReductions.length}, each of a position that no longer reached the far end of the band. None left bad debt.`,
  )
  console.log(
    `Insurance fund: ${usd(result.insuranceBefore)} -> ${usd(result.insuranceAfter)}. Desk capital by the one identity: ${usd(result.capitalBefore)} -> ${usd(result.capitalAfter)}.`,
  )
  console.log(
    `The books balance against the chain and the providers for every symbol: ${result.booksBalance ? 'yes' : 'NO'}.`,
  )
  console.log(rule)
  if (!result.booksBalance) process.exitCode = 1
} finally {
  stack.stop()
  await chain.stop()
}
