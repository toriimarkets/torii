import { fileStore } from '../../src/index.ts'

/**
 * Takes the directory it is given for its store, says so, and holds it until it is killed. The test
 * kills it the way a crash ends a process: with nothing tidied up, so that its file named lock is left.
 */
const [directory] = process.argv.slice(2)
if (!directory) throw new Error('usage: hold-a-directory.ts <directory>')
fileStore(directory)
console.log('held')
// A timer keeps the process alive: it does nothing else.
setInterval(() => process.pid, 1_000)
