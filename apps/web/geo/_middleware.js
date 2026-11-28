// @ts-check
/**
 * The switch that keeps visitors from some countries off the site: GEO_BLOCK.
 *
 * It is a function of the static host. `pnpm web:deploy` uploads it with the site when
 * GEO_BLOCK is true in `.env`, with the countries of GEO_BLOCK_COUNTRIES, and leaves it out
 * when it is not. While it is there, every request to the site runs through it, and the
 * host counts those requests against its free plan's daily number. Without it the site is
 * files and nothing is counted.
 *
 * It covers the site and nothing else. Somebody who talks to the open API directly is not
 * stopped by it.
 */

/** Two-letter country codes, in capitals, as the host names the country a request comes from. */
export const BLOCKED = ['US']

const NOTICE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>Not shown in your region</title>
    <style>
      body { margin: 0; background: #f5f0e6; color: #1d1b18; font: 16px/1.5 Georgia, serif; }
      main { max-width: 34rem; margin: 18vh auto 0; padding: 0 1.5rem; }
      h1 { font-size: 1.6rem; font-weight: 500; margin: 0 0 1rem; }
      p { margin: 0 0 1rem; }
      small { color: #5c574f; }
    </style>
  </head>
  <body>
    <main>
      <h1>This testnet simulation is not shown in your region.</h1>
      <p>The site is not available to visitors from where this request appears to come from.</p>
      <p><small>Testnet simulation. Simulated prices. Test tokens have no value. No real stocks, derivatives or money are involved. Not an offer of any financial product or service.</small></p>
    </main>
  </body>
</html>
`

/**
 * Answers a visitor from a listed country with a notice, and passes everybody else on to
 * the site. A request whose country the host does not know is passed on.
 * @param {{ request: Request & { cf?: { country?: unknown } | undefined }, next: () => Response | Promise<Response> }} context
 * @returns {Response | Promise<Response>}
 */
export function onRequest(context) {
  const country = context.request.cf?.country
  if (typeof country === 'string' && BLOCKED.includes(country.toUpperCase())) {
    return new Response(NOTICE, {
      // Unavailable for legal reasons.
      status: 451,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex',
      },
    })
  }
  return context.next()
}
