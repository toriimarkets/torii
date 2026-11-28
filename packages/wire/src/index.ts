/**
 * How one service of the desk asks another for something, when each is a process of its own.
 *
 * A call is one HTTP request with a JSON body. Whoever calls says who it is with a value made
 * from a token of its own and the name of the service it calls, and each thing a service
 * offers names the callers it is offered to. A service holds its own token and, of every
 * caller, only the hash of what that caller presents to it. So a service that is taken over
 * cannot speak for another: not with what it holds, and not with what it hears when it is
 * called.
 */
export * from './client.ts'
export * from './listen.ts'
export * from './server.ts'
