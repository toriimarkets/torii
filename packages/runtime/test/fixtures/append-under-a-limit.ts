import { fileStore } from '../../src/index.ts'

/**
 * Appends forty records of some 330 bytes each to a journal in the directory it is given, and
 * says how many were acknowledged and what the first failure was. The test starts it under a
 * limit on the size of a file, which is how a full volume looks to a process.
 */
const [directory] = process.argv.slice(2)
if (!directory) throw new Error('usage: append-under-a-limit.ts <directory>')
const journal = fileStore(directory).journal<{ n: number; pad: string }>('signed')
const pad = 'x'.repeat(300)
let acknowledged = 0
let threw = 'nothing'
for (let n = 1; n <= 40; n += 1) {
  try {
    journal.append({ n, pad })
    acknowledged = n
  } catch (error) {
    threw = error instanceof Error ? error.name : String(error)
    break
  }
}
console.log(JSON.stringify({ acknowledged, threw }))
