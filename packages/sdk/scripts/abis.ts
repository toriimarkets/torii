import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * The contracts whose ABIs the services use, with the name each ABI gets here.
 *
 * The settlement contract is linked with two libraries whose code runs in its place. An error
 * that only a library raises comes back from the settlement contract's address like any
 * other, so the errors of the libraries are added to its ABI: a refusal must have a name.
 */
export const ABI_SOURCES: readonly {
  readonly contract: string
  readonly name: string
  readonly libraries?: readonly string[]
}[] = [
  { contract: 'DeskSettlement', name: 'settlementAbi', libraries: ['DeskFills', 'DeskForced'] },
  { contract: 'DeskLimits', name: 'limitsAbi' },
  { contract: 'MarginVault', name: 'vaultAbi' },
  { contract: 'ReconAttestor', name: 'reconAbi' },
  { contract: 'TestUSDC', name: 'collateralAbi' },
  { contract: 'TimelockController', name: 'timelockAbi' },
]

/** Where Foundry writes its build output. */
export const CONTRACTS_OUT = fileURLToPath(new URL('../../../contracts/out/', import.meta.url))

interface Artifact {
  readonly abi: readonly unknown[]
  readonly bytecode: { readonly object: string }
}

/** Reads one contract's build artifact. `forge build` writes it. */
export function readArtifact(contract: string): Artifact {
  const path = `${CONTRACTS_OUT}${contract}.sol/${contract}.json`
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Artifact
  } catch (error) {
    throw new Error(`no build output for ${contract}. Run "forge build" in contracts/ first.`, {
      cause: error,
    })
  }
}

/** The text of `src/abis.generated.ts`, from the contracts' build output. */
export function buildAbisFile(): string {
  const lines = [
    '// Generated from the build output of the contracts by `pnpm --filter @desk/sdk run abis`.',
    '// Do not edit: a test compares this file with what the generator writes.',
    '',
  ]
  for (const { contract, name, libraries } of ABI_SOURCES) {
    lines.push(`/** The ABI of \`${contract}\`. */`, `export const ${name} = [`)
    const written = new Set<string>()
    for (const item of readArtifact(contract).abi) {
      const line = JSON.stringify(item)
      written.add(line)
      lines.push(`  ${line},`)
    }
    for (const library of libraries ?? []) {
      for (const item of readArtifact(library).abi) {
        const line = JSON.stringify(item)
        if ((item as { type?: string }).type !== 'error' || written.has(line)) continue
        written.add(line)
        lines.push(`  ${line},`)
      }
    }
    lines.push('] as const', '')
  }
  return lines.join('\n')
}
