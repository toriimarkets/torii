import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { APP_NAME, ONCHAIN, yen } from '@desk/params'
import {
  collateralAbi,
  limitsAbi,
  readDeployment,
  reconAbi,
  settlementAbi,
  timelockAbi,
  vaultAbi,
  type Deployment,
} from '@desk/sdk'
import { keccak256, toHex, zeroHash, type PublicClient } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localKey, startVirtualChain, type VirtualChain } from '../src/index.ts'

const CONTRACTS_DIR = fileURLToPath(new URL('../../../contracts/', import.meta.url))

/** Everything about a deployment that a reader of the chain can see, without its addresses. */
async function describeDeployment(client: PublicClient, deployment: Deployment) {
  const { contracts, operators } = deployment
  const limits = { address: contracts.limits, abi: limitsAbi } as const
  const vault = { address: contracts.vault, abi: vaultAbi } as const
  const settlement = { address: contracts.settlement, abi: settlementAbi } as const
  const recon = { address: contracts.recon, abi: reconAbi } as const
  const collateral = { address: contracts.collateral, abi: collateralAbi } as const
  const timelock = { address: contracts.timelock, abi: timelockAbi } as const
  const read = client.readContract.bind(client)

  const symbols = []
  for (let id = 1n; id <= 12n; id += 1n) {
    symbols.push(await read({ ...limits, functionName: 'symbolOf', args: [id] }))
  }
  const [, settlementName, settlementVersion, settlementChain] = await read({
    ...settlement,
    functionName: 'eip712Domain',
  })
  const [, vaultName] = await read({ ...vault, functionName: 'eip712Domain' })

  return {
    wiring: {
      limitsAdminIsTheTimelock:
        (await read({ ...limits, functionName: 'ADMIN' })) === contracts.timelock,
      limitsRecon: (await read({ ...limits, functionName: 'RECON' })) === contracts.recon,
      vaultSettlement:
        (await read({ ...vault, functionName: 'SETTLEMENT' })) === contracts.settlement,
      vaultToken: (await read({ ...vault, functionName: 'TOKEN' })) === contracts.collateral,
      vaultAdminIsTheTimelock:
        (await read({ ...vault, functionName: 'ADMIN' })) === contracts.timelock,
      reconSettlement:
        (await read({ ...recon, functionName: 'SETTLEMENT' })) === contracts.settlement,
      reconLimits: (await read({ ...recon, functionName: 'LIMITS' })) === contracts.limits,
      settlementVault: (await read({ ...settlement, functionName: 'VAULT' })) === contracts.vault,
      settlementLimits:
        (await read({ ...settlement, functionName: 'LIMITS' })) === contracts.limits,
    },
    limits: {
      epoch: await read({ ...limits, functionName: 'EPOCH' }),
      daySeconds: await read({ ...limits, functionName: 'DAY_SECONDS' }),
      riskSigner: await read({ ...limits, functionName: 'riskSigner' }),
      deskSigner: await read({ ...limits, functionName: 'deskSigner' }),
      attestor: await read({ ...limits, functionName: 'attestor' }),
      guardian: await read({ ...limits, functionName: 'guardian' }),
      paused: await read({ ...limits, functionName: 'paused' }),
      capital: await read({ ...limits, functionName: 'capital' }),
      globalNotionalCap: await read({ ...limits, functionName: 'globalNotionalCap' }),
      perSecondNotionalCap: await read({ ...limits, functionName: 'perSecondNotionalCap' }),
      maxAccountShareBps: await read({ ...limits, functionName: 'maxAccountShareBps' }),
      liquidationFeeBps: await read({ ...limits, functionName: 'liquidationFeeBps' }),
      maxInterestBps: await read({ ...limits, functionName: 'maxInterestBps' }),
      symbols,
    },
    vault: {
      name: vaultName,
      withdrawDelay: await read({ ...vault, functionName: 'WITHDRAW_DELAY' }),
      hourlyOutflowCap: await read({ ...vault, functionName: 'hourlyOutflowCap' }),
      deskCapital: await read({ ...vault, functionName: 'deskCapital' }),
      insuranceFund: await read({ ...vault, functionName: 'insuranceFund' }),
    },
    recon: {
      heartbeatTimeout: await read({ ...recon, functionName: 'HEARTBEAT_TIMEOUT' }),
      openThrough: await read({ ...recon, functionName: 'openThrough' }),
    },
    settlement: {
      name: settlementName,
      version: settlementVersion,
      chainId: settlementChain,
      maxSettleDelay: await read({ ...settlement, functionName: 'MAX_SETTLE_DELAY' }),
      orderValidity: await read({ ...settlement, functionName: 'ORDER_VALIDITY' }),
    },
    collateral: {
      totalSupply: await read({ ...collateral, functionName: 'totalSupply' }),
      vaultHolds: await read({ ...collateral, functionName: 'balanceOf', args: [contracts.vault] }),
      relayerRunsTheFaucet: await read({
        ...collateral,
        functionName: 'hasRole',
        args: [keccak256(toHex('FAUCET_ROLE')), operators.faucetOperator],
      }),
      timelockIsAdmin: await read({
        ...collateral,
        functionName: 'hasRole',
        args: [zeroHash, contracts.timelock],
      }),
    },
    timelock: {
      delay: await read({ ...timelock, functionName: 'getMinDelay' }),
      adminProposes: await read({
        ...timelock,
        functionName: 'hasRole',
        args: [keccak256(toHex('PROPOSER_ROLE')), operators.admin],
      }),
      adminExecutes: await read({
        ...timelock,
        functionName: 'hasRole',
        args: [keccak256(toHex('EXECUTOR_ROLE')), operators.admin],
      }),
      nobodyAdministersIt: !(await read({
        ...timelock,
        functionName: 'hasRole',
        args: [zeroHash, operators.admin],
      })),
    },
  }
}

describe('the local deployer', () => {
  let chain: VirtualChain

  beforeAll(async () => {
    chain = await startVirtualChain()
  })

  afterAll(async () => {
    await chain.stop()
  })

  it('deploys what the deployment script deploys', async () => {
    // The script waits for its receipts, so the node produces a block per transaction while it runs.
    await chain.test.setAutomine(true)
    const { operators } = chain
    const script = spawnSync(
      'forge',
      ['script', 'script/Deploy.s.sol', '--rpc-url', chain.rpcUrl, '--broadcast'],
      {
        cwd: CONTRACTS_DIR,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          // Keys of a local chain. They are derived from their labels and guard nothing.
          DEPLOYER_PRIVATE_KEY: localKey('deployer'),
          ADMIN_ADDRESS: operators.admin.address,
          RISK_SIGNER_ADDRESS: operators.riskSigner.address,
          DESK_SIGNER_ADDRESS: operators.deskSigner.address,
          ATTESTOR_ADDRESS: operators.attestor.address,
          GUARDIAN_ADDRESS: operators.guardian.address,
          RELAYER_ADDRESS: operators.relayer.address,
          SIM_EPOCH_UNIX: String(chain.deployment.epoch),
        },
      },
    )
    await chain.test.setAutomine(false)
    expect(script.status, script.stderr).toBe(0)

    const byScript = readDeployment(31_337)
    expect(byScript.contracts.settlement).not.toBe(chain.deployment.contracts.settlement)
    expect(byScript.operators).toEqual(chain.deployment.operators)
    expect(byScript.epoch).toBe(chain.deployment.epoch)
    expect(byScript.daySeconds).toBe(chain.deployment.daySeconds)
    // Both give the contracts the name of the service, from the one place that has it.
    expect(byScript.name).toBe(chain.deployment.name)
    expect(byScript.name).toBe(APP_NAME)

    const ours = await describeDeployment(chain.public, chain.deployment)
    const theirs = await describeDeployment(chain.public, byScript)
    expect(ours).toEqual(theirs)
    expect(Object.values(ours.wiring).every(Boolean)).toBe(true)
    expect(ours.limits.symbols).toHaveLength(12)
  }, 120_000)

  it('takes off a close, for a day that goes ex-dividend, no more than the parameters say', async () => {
    const most = await chain.public.readContract({
      address: chain.deployment.contracts.limits,
      abi: limitsAbi,
      functionName: 'MAX_EX_DIVIDEND_BPS',
    })
    expect(most).toBe(ONCHAIN.maxExDividendBps)
  })

  it('lowers the capital by a statement no further than the step the parameters say', async () => {
    const step = await chain.public.readContract({
      address: chain.deployment.contracts.limits,
      abi: limitsAbi,
      functionName: 'CAPITAL_STEP_BPS',
    })
    expect(step).toBe(ONCHAIN.capitalStepBps)
  })
})

describe('a local deployment for a scenario', () => {
  it('lists a symbol at another base price when asked to, and every other at its seed', async () => {
    const chain = await startVirtualChain({ basePx: { 3: yen(7_751) } })
    try {
      const baseOf = async (symbolId: bigint): Promise<bigint> => {
        const symbol = await chain.public.readContract({
          address: chain.deployment.contracts.limits,
          abi: limitsAbi,
          functionName: 'symbolOf',
          args: [symbolId],
        })
        return symbol.day.base
      }
      expect(await baseOf(3n)).toBe(yen(7_751))
      expect(await baseOf(4n)).toBe(yen(4_353))
    } finally {
      await chain.stop()
    }
  })
})
