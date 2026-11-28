/** Writes `src/abis.generated.ts` from the contracts' build output. Run after `forge build`. */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildAbisFile } from './abis.ts'

writeFileSync(fileURLToPath(new URL('../src/abis.generated.ts', import.meta.url)), buildAbisFile())
console.log('wrote src/abis.generated.ts')
