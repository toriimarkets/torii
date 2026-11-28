import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Abi, Address, Hex } from 'viem'

const CONTRACTS_OUT = fileURLToPath(new URL('../../../contracts/out/', import.meta.url))

export interface Artifact {
  readonly abi: Abi
  /**
   * Creation code. For a contract that is linked with libraries it is not complete: where
   * the address of a library belongs it has a placeholder. `linked` fills those in.
   */
  readonly bytecode: Hex
  /** The code a deployed contract has. */
  readonly deployedBytecode: Hex
  /** Where in the creation code the address of each library belongs, by the library's name: offsets in bytes. */
  readonly links: Readonly<Record<string, readonly number[]>>
}

/**
 * Reads a contract's build output. `forge build` writes it; nothing here compiles.
 * @throws If the contracts were not built.
 */
export function readArtifact(contract: string): Artifact {
  const path = `${CONTRACTS_OUT}${contract}.sol/${contract}.json`
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`no build output for ${contract}. Run "forge build" in contracts/ first.`, {
      cause: error,
    })
  }
  const artifact = JSON.parse(text) as {
    abi: Abi
    bytecode: {
      object: Hex
      linkReferences?: Record<string, Record<string, { start: number; length: number }[]>>
    }
    deployedBytecode: { object: Hex }
  }
  const links: Record<string, number[]> = {}
  for (const libraries of Object.values(artifact.bytecode.linkReferences ?? {})) {
    for (const [library, places] of Object.entries(libraries)) {
      links[library] = [...(links[library] ?? []), ...places.map((place) => place.start)]
    }
  }
  return {
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    deployedBytecode: artifact.deployedBytecode.object,
    links,
  }
}

/**
 * The creation code of a contract with the address of each library it is linked with put in
 * its places. A library's code runs in the contract's place, and which library that is, is
 * fixed here, before the contract is deployed.
 *
 * @throws If the contract needs a library that was not given.
 */
export function linked(artifact: Artifact, libraries: Readonly<Record<string, Address>>): Hex {
  let code = artifact.bytecode.slice(2)
  for (const [library, starts] of Object.entries(artifact.links)) {
    const address = libraries[library]
    if (!address) throw new Error(`the address of the library ${library} is not given`)
    for (const start of starts) {
      code = code.slice(0, start * 2) + address.slice(2).toLowerCase() + code.slice(start * 2 + 40)
    }
  }
  if (code.includes('__$')) throw new Error('a library is not linked')
  return `0x${code}`
}
