import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildAbisFile } from '../scripts/abis.ts'
import { limitsAbi, settlementAbi, vaultAbi } from '../src/index.ts'

describe('the generated ABIs', () => {
  it('are what the generator writes from the build output of the contracts', () => {
    const committed = readFileSync(
      fileURLToPath(new URL('../src/abis.generated.ts', import.meta.url)),
      'utf8',
    )
    // If this fails: run "pnpm --filter @desk/sdk run abis" and commit the result.
    expect(committed).toBe(buildAbisFile())
  })

  it('carry the functions the services call', () => {
    const names = (abi: readonly { type: string; name?: string }[]): string[] =>
      abi.filter((item) => item.type === 'function').map((item) => item.name ?? '')
    expect(names(settlementAbi)).toEqual(
      expect.arrayContaining([
        'settle',
        'forceReduce',
        'takeOver',
        'settleTakeover',
        'chargeInterest',
        'addMarginFor',
        'registerSession',
        'revokeSessionFor',
        'escapeClose',
      ]),
    )
    expect(names(limitsAbi)).toEqual(
      expect.arrayContaining(['rollDay', 'announceNextBand', 'setExpandedLimit', 'terms']),
    )
    expect(names(vaultAbi)).toEqual(
      expect.arrayContaining(['depositWithPermit', 'requestWithdrawFor', 'executeWithdraw']),
    )
  })
})
