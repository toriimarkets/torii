/**
 * What a client of the desk needs, and nothing that only runs on a server: the typed data
 * and its hashes, the message types, the check of a signer, the words of the declaration, and
 * the requests to the open API. A browser imports the protocol from here.
 */
export * from './api.ts'
export * from './declaration.ts'
export * from './signer.ts'
export * from './typed-data.ts'
export * from './types.ts'
