import { APP_NAME, deploymentParams } from '@desk/params'
import {
  collateralAbi,
  limitsAbi,
  LOCAL_CHAIN_ID,
  reconAbi,
  settlementAbi,
  timelockAbi,
  vaultAbi,
  type Deployment,
} from '@desk/sdk'
import {
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getCreateAddress,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { linked, readArtifact } from './artifacts.ts'
import type { OperatorLabel } from './keys.ts'

/** What a local deployment may set differently from the parameters of the testnet. */
export interface LocalDeploymentOptions {
  /** The EIP-712 domain name. Default: the name of the service, as a deployment to the testnet is given it. */
  readonly name?: string
  /** Unix time, in seconds, at which simulated day 0 opens. Not later than the chain's time. */
  readonly epoch: number
  /** Real seconds one simulated day takes. The heartbeat timeout stays at two simulated days. */
  readonly daySeconds?: number
  /**
   * Base prices of day 0 by symbol id, where they differ from the seed prices. A scenario
   * test uses it to play a price shape on a simulated symbol.
   */
  readonly basePx?: Readonly<Record<number, bigint>>
  /**
   * The least margin a position carries after a client's fill, in collateral. Default: a
   * deployment's figure. A scenario test that fills a cap with single board lots at full
   * leverage, which the least margin does not allow, sets none: that is the worse case for the
   * desk, and tests of their own hold the least margin on the path of an order.
   */
  readonly leastMargin?: bigint
  /**
   * How many positions one side of a stock holds. Default: a deployment's figure. A scenario test
   * of a side that is full sets a handful.
   */
  readonly sidePositions?: bigint
  /**
   * The most desk capital that may become clients' profit in an hour, in collateral. Default: a
   * deployment's figure. A scenario test of a ceiling that is reached sets a small one.
   */
  readonly creditCeiling?: bigint
}

interface Sender {
  readonly public: PublicClient
  readonly wallet: WalletClient
  readonly account: PrivateKeyAccount
}

async function send(sender: Sender, request: { to?: Address; data: Hex }): Promise<Address | null> {
  const hash = await sender.wallet.sendTransaction({
    account: sender.account,
    chain: sender.wallet.chain ?? null,
    ...request,
  })
  const receipt = await sender.public.waitForTransactionReceipt({ hash, pollingInterval: 10 })
  if (receipt.status !== 'success') throw new Error(`a deployment transaction reverted: ${hash}`)
  return receipt.contractAddress ?? null
}

async function create(
  sender: Sender,
  contract: string,
  abi: Abi,
  args: unknown[],
  libraries: Readonly<Record<string, Address>> = {},
): Promise<Address> {
  const bytecode = linked(readArtifact(contract), libraries)
  const address = await send(sender, { data: encodeDeployData({ abi, bytecode, args }) })
  if (!address) throw new Error(`${contract} was not created`)
  return getAddress(address)
}

/** The libraries the settlement contract is linked with. Their code runs in its place. */
const SETTLEMENT_LIBRARIES = ['DeskFills', 'DeskForced'] as const

/**
 * Sends several creations of one key so that one block takes them all, and returns the
 * addresses in the order given.
 *
 * A local chain stamps each block a second after the one before, and the scenario tests play
 * the desk from the second after the deployment. Taken into the block of the first contract,
 * the libraries leave the deployment as many blocks long as it was without them, so that
 * what a library adds to the code moves no figure of those tests by itself.
 */
async function createInOneBlock(sender: Sender, codes: readonly Hex[]): Promise<Address[]> {
  const node = sender.public as unknown as {
    request: (call: { method: string; params: unknown[] }) => Promise<unknown>
  }
  const first = await sender.public.getTransactionCount({ address: sender.account.address })
  const hashes: Hex[] = []
  await node.request({ method: 'evm_setAutomine', params: [false] })
  try {
    for (const [index, data] of codes.entries()) {
      hashes.push(
        await sender.wallet.sendTransaction({
          account: sender.account,
          chain: sender.wallet.chain ?? null,
          data,
          nonce: first + index,
        }),
      )
    }
    await node.request({ method: 'evm_mine', params: [] })
  } finally {
    await node.request({ method: 'evm_setAutomine', params: [true] })
  }
  const addresses: Address[] = []
  for (const hash of hashes) {
    const receipt = await sender.public.waitForTransactionReceipt({ hash, pollingInterval: 10 })
    if (receipt.status !== 'success' || !receipt.contractAddress) {
      throw new Error(`a deployment transaction reverted: ${hash}`)
    }
    addresses.push(getAddress(receipt.contractAddress))
  }
  return addresses
}

/**
 * Deploys the whole system to a local chain, as `DeskDeployer.sol` does: the same six
 * contracts in the same order, with the same parameters, wired through the addresses the
 * last two are about to get. A test compares the two. The two libraries the settlement
 * contract is linked with come first here; for the script the build tool deploys them.
 *
 * The node must be producing a block per transaction while this runs.
 */
export async function deployDesk(
  clients: { readonly public: PublicClient; readonly wallet: WalletClient },
  operators: Record<OperatorLabel, PrivateKeyAccount>,
  options: LocalDeploymentOptions,
): Promise<Deployment> {
  const chainId = await clients.public.getChainId()
  if (chainId !== LOCAL_CHAIN_ID) throw new Error('this deployer is for a local chain only')

  const params = deploymentParams()
  const name = options.name ?? APP_NAME
  const daySeconds = options.daySeconds ?? params.daySeconds
  const heartbeatSeconds = (params.heartbeatTimeoutSeconds / params.daySeconds) * daySeconds
  const deployer = operators.deployer
  const sender: Sender = { ...clients, account: deployer }

  // The settlement contract's two libraries first, because their addresses go into its code,
  // and the timelock with them in one block. Then five more contracts in a row: token,
  // limits, vault, attestor, settlement.
  const first = await clients.public.getTransactionCount({ address: deployer.address })
  const nonce = first + SETTLEMENT_LIBRARIES.length
  const recon = getCreateAddress({ from: deployer.address, nonce: BigInt(nonce + 4) })
  const settlement = getCreateAddress({ from: deployer.address, nonce: BigInt(nonce + 5) })

  const created = await createInOneBlock(sender, [
    ...SETTLEMENT_LIBRARIES.map((library) => readArtifact(library).bytecode),
    encodeDeployData({
      abi: timelockAbi,
      bytecode: readArtifact('TimelockController').bytecode,
      args: [
        BigInt(params.adminDelaySeconds),
        [operators.admin.address],
        [operators.admin.address],
        zeroAddress,
      ],
    }),
  ])
  const libraries: Record<string, Address> = {}
  for (const [index, library] of SETTLEMENT_LIBRARIES.entries()) {
    const address = created[index]
    if (!address) throw new Error(`the library ${library} was not created`)
    libraries[library] = address
  }
  const timelock = created[SETTLEMENT_LIBRARIES.length]
  if (!timelock) throw new Error('the timelock was not created')
  const collateral = await create(sender, 'TestUSDC', collateralAbi, [
    timelock,
    operators.relayer.address,
    deployer.address,
    params.treasurySupply,
  ])
  const limits = await create(sender, 'DeskLimits', limitsAbi, [
    timelock,
    recon,
    {
      riskSigner: operators.riskSigner.address,
      deskSigner: operators.deskSigner.address,
      attestor: operators.attestor.address,
      guardian: operators.guardian.address,
    },
    {
      epoch: BigInt(options.epoch),
      daySeconds: BigInt(daySeconds),
      capital: params.capital,
      globalNotionalCap: params.globalNotionalCap,
      perSecondNotionalCap: params.perSecondNotionalCap,
      maxAccountShareBps: params.maxAccountShareBps,
      liquidationFeeBps: params.liquidationFeeBps,
      maxInterestBps: params.maxInterestBps,
      stockClosingBps: params.stockClosingBps,
      rateClosingBps: params.rateClosingBps,
      secondCapBps: params.secondCapBps,
      sidePositions: options.sidePositions ?? params.sidePositions,
      minPositionMargin: options.leastMargin ?? params.minPositionMargin,
    },
    params.symbols.map((symbol) => ({
      config: {
        kind: symbol.kind,
        tickTable: symbol.tickTable,
        imBps: Number(symbol.imBps),
        bandBps: Number(symbol.bandBps),
        scenarioBps: Number(symbol.scenarioBps),
        mmBps: Number(symbol.mmBps),
        budgetBps: Number(symbol.budgetBps),
      },
      base: options.basePx?.[symbol.id] ?? symbol.basePx,
    })),
  ])
  const vault = await create(sender, 'MarginVault', vaultAbi, [
    name,
    collateral,
    settlement,
    recon,
    limits,
    timelock,
    BigInt(params.withdrawDelaySeconds),
    params.hourlyOutflowCap,
    options.creditCeiling ?? params.creditCeiling,
  ])
  const reconAddress = await create(sender, 'ReconAttestor', reconAbi, [
    settlement,
    limits,
    BigInt(heartbeatSeconds),
  ])
  const settlementAddress = await create(
    sender,
    'DeskSettlement',
    settlementAbi,
    [
      name,
      vault,
      recon,
      limits,
      BigInt(params.maxSettleDelaySeconds),
      BigInt(params.orderValiditySeconds),
    ],
    libraries,
  )
  if (reconAddress !== recon || settlementAddress !== settlement) {
    throw new Error('a contract did not get the address that was predicted for it')
  }

  await send(sender, {
    to: collateral,
    data: encodeFunctionData({
      abi: collateralAbi,
      functionName: 'approve',
      args: [vault, params.capital + params.insuranceSeed],
    }),
  })
  await send(sender, {
    to: vault,
    data: encodeFunctionData({ abi: vaultAbi, functionName: 'fundDesk', args: [params.capital] }),
  })
  await send(sender, {
    to: vault,
    data: encodeFunctionData({
      abi: vaultAbi,
      functionName: 'fundInsurance',
      args: [params.insuranceSeed],
    }),
  })

  return {
    chainId,
    name,
    epoch: options.epoch,
    daySeconds,
    deployedAtBlock: Number(await clients.public.getBlockNumber()),
    commit: 'local',
    contracts: { timelock, collateral, limits, vault, recon, settlement },
    operators: {
      deployer: deployer.address,
      admin: operators.admin.address,
      riskSigner: operators.riskSigner.address,
      deskSigner: operators.deskSigner.address,
      attestor: operators.attestor.address,
      guardian: operators.guardian.address,
      faucetOperator: operators.relayer.address,
    },
  }
}
