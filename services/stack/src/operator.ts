import { collateralAbi, TxSender, type TxOutcome } from '@desk/sdk'
import { encodeFunctionData, type Address } from 'viem'
import { raiseCapital } from './capital.ts'
import { reopenSymbols } from './reopen.ts'
import type { Stack } from './stack.ts'
import { unpauseAndReplace, type PausingRole } from './unpause.ts'

/**
 * The person at the desk. Automation may only tighten: reopening a symbol, or lifting a
 * pause, takes the admin key and the timelock's delay. In the tests and in the terminal
 * demo this class plays that person.
 */
export class Operator {
  readonly #stack: Stack
  readonly #admin: TxSender

  constructor(stack: Stack) {
    this.#stack = stack
    const { chain, scheduler } = stack
    const account = chain.operators.admin
    this.#admin = new TxSender({
      public: chain.public,
      account,
      chain: chain.chain,
      scheduler,
      // The operator's own actions are few and are reported by what they return.
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
        with: () => this.#silent(),
      },
    })
  }

  #silent() {
    const logger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      with: () => logger,
    }
    return logger
  }

  /**
   * Gives a labelled team account test collateral from the treasury reserve, beyond what the
   * faucet gives. Such accounts fill budgets in the drills, and no public statistic counts them.
   */
  async fundTeamAccount(to: Address, amount: bigint): Promise<TxOutcome> {
    const { chain, scheduler } = this.#stack
    const deployer = chain.operators.deployer
    const treasury = new TxSender({
      public: chain.public,
      account: deployer,
      chain: chain.chain,
      scheduler,
      logger: this.#silent(),
    })
    return treasury.sendAndWait({
      to: chain.deployment.contracts.collateral,
      label: 'treasury transfer',
      data: encodeFunctionData({
        abi: collateralAbi,
        functionName: 'transfer',
        args: [to, amount],
      }),
    })
  }

  /**
   * Reopens a symbol that automation closed or froze: schedules the change on the timelock,
   * waits out the delay, and executes it.
   */
  async reopen(
    symbolId: number,
  ): Promise<{ scheduled: TxOutcome; executed: TxOutcome; delaySeconds: bigint }> {
    const { delaySeconds, operations } = await this.reopenAll([symbolId])
    const [first] = operations
    if (!first) throw new Error('nothing was reopened')
    return { ...first, delaySeconds }
  }

  /**
   * Sets the capital behind the budgets, through the timelock. A statement and the risk kernel
   * lower it by themselves. Raising it is this.
   */
  async raiseCapital(
    capital: bigint,
  ): Promise<{ scheduled: TxOutcome; executed: TxOutcome; delaySeconds: bigint }> {
    const { chain, calls, scheduler } = this.#stack
    return raiseCapital({
      client: chain.public,
      admin: this.#admin,
      calls,
      deployment: chain.deployment,
      scheduler,
      capital,
    })
  }

  /** Lifts a pause and gives the role whose key paused another key, in one step of the timelock. */
  async unpause(
    replace: PausingRole,
    next: Address,
  ): Promise<{
    scheduled: TxOutcome
    executed: TxOutcome
    delaySeconds: bigint
    replaced: Address
  }> {
    const { chain, calls, scheduler } = this.#stack
    return unpauseAndReplace({
      client: chain.public,
      admin: this.#admin,
      calls,
      deployment: chain.deployment,
      scheduler,
      replace,
      with: next,
    })
  }

  /** Reopens several symbols at once: every change is scheduled, the delay is waited out once, every change is executed. */
  async reopenAll(symbolIds: readonly number[]): Promise<{
    operations: { scheduled: TxOutcome; executed: TxOutcome }[]
    delaySeconds: bigint
  }> {
    const { chain, calls, scheduler } = this.#stack
    return reopenSymbols({
      client: chain.public,
      admin: this.#admin,
      calls,
      deployment: chain.deployment,
      scheduler,
      symbolIds,
    })
  }
}
