import type { Server } from 'node:http'

/**
 * Starts a server listening, and returns once it does.
 *
 * Without a host it listens on `::`, which is every address of the machine: the private
 * network between the applications of a host is IPv6 only. A machine without IPv6 refuses
 * that address with `EAFNOSUPPORT`, and the server then listens on `0.0.0.0`, which is every
 * address such a machine has. A host that is named is used as it is, and whatever else
 * goes wrong is the caller's to hear.
 */
export async function listenOn(http: Server, port: number, host?: string): Promise<void> {
  const attempt = (address: string): Promise<void> =>
    new Promise((resolve, reject) => {
      http.once('error', reject)
      http.listen(port, address, () => {
        http.off('error', reject)
        resolve()
      })
    })
  if (host !== undefined) {
    await attempt(host)
    return
  }
  try {
    await attempt('::')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EAFNOSUPPORT') throw error
    await attempt('0.0.0.0')
  }
}
