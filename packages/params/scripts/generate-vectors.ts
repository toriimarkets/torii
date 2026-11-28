/** Writes the generated test vectors to `vectors/`. Run with `pnpm vectors`. */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { GENERATED_FILES } from './vectors.ts'

for (const [name, build] of Object.entries(GENERATED_FILES)) {
  const target = fileURLToPath(new URL(`../vectors/${name}`, import.meta.url))
  writeFileSync(target, build())
  console.log(`wrote vectors/${name}`)
}
