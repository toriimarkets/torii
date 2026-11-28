/**
 * What can be asked of a desk from outside, once it is on a host: that it answers, that
 * every service runs, and that a caller cannot get around the rate limits by naming an
 * address of its own choosing.
 *
 * The last one is a question about the host's proxy. The open API limits requests by the
 * caller's address, and behind a proxy it reads that address from a header the proxy sets.
 * If the proxy let a caller's own header through, every limit would be a limit on honesty,
 * the faucet's among them. So the check sends a burst of requests that each name another
 * made-up address, and the limit must hold all the same.
 */
export interface HostCheck {
  readonly what: string
  readonly ok: boolean
  readonly detail: string
}

export interface HostCheckOptions {
  readonly fetch?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
}

/** More than the open API answers one address in a second. */
const BURST = 80
/** The headers a proxy may name the caller in. A caller's own must count for nothing. */
const ADDRESS_HEADERS = ['fly-client-ip', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip']

export async function checkApi(
  apiUrl: string,
  options: HostCheckOptions = {},
): Promise<HostCheck[]> {
  const ask = options.fetch ?? fetch
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }))
  const base = apiUrl.replace(/\/+$/, '')
  const checks: HostCheck[] = []

  // 1. It answers.
  let up = false
  try {
    const response = await ask(`${base}/health`)
    up = response.status === 200
    checks.push({
      what: 'The open API answers',
      ok: up,
      detail: up ? `${base}/health` : `${base}/health answered ${response.status}`,
    })
  } catch (error) {
    checks.push({
      what: 'The open API answers',
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    })
  }
  if (!up) return checks

  // 2. Every service runs, and nothing needs a person.
  const status = (await (await ask(`${base}/v1/status`)).json()) as {
    services: Record<string, boolean>
    alarms: string[]
  }
  const stopped = Object.entries(status.services)
    .filter(([, running]) => !running)
    .map(([name]) => name)
  checks.push({
    what: 'Every service runs',
    ok: stopped.length === 0,
    detail:
      stopped.length === 0
        ? Object.keys(status.services).join(', ')
        : `not running: ${stopped.join(', ')}`,
  })
  checks.push({
    what: 'Nothing needs a person',
    ok: status.alarms.length === 0,
    detail: status.alarms.length === 0 ? 'no alarm' : status.alarms.join(' | '),
  })

  // 3. The limit holds for this caller at all. Without that the next check says nothing.
  const burst = async (headers: (index: number) => Record<string, string>): Promise<number> => {
    const answers = await Promise.all(
      Array.from({ length: BURST }, (_unused, index) =>
        ask(`${base}/v1/config`, { headers: headers(index) }).then(
          (response) => response.status,
          () => 0,
        ),
      ),
    )
    return answers.filter((code) => code === 429).length
  }
  await sleep(1_500)
  const refused = await burst(() => ({}))
  checks.push({
    what: 'A caller that asks too often is refused',
    ok: refused > 0,
    detail: `${refused} of ${BURST} requests at once were answered 429`,
  })
  if (refused === 0) return checks

  // 4. The same burst, each request naming another address in every header a proxy might use.
  // The addresses are from a range kept for documentation: nobody has them.
  await sleep(1_500)
  const refusedForged = await burst((index) =>
    Object.fromEntries(ADDRESS_HEADERS.map((name) => [name, `203.0.113.${index + 1}`])),
  )
  checks.push({
    what: 'A caller cannot name an address of its own choosing',
    ok: refusedForged > 0,
    detail:
      refusedForged > 0
        ? `${refusedForged} of ${BURST} requests with made-up addresses were answered 429 all the same`
        : `${BURST} requests with ${BURST} made-up addresses were all answered: the rate limits, the faucet's among them, do not hold a caller who does this`,
  })
  return checks
}
