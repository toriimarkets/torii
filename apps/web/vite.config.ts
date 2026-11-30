import { APP_NAME } from '@desk/params/name'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'

/** Where the open API is when nothing else is said: a desk on one's own machine. */
const LOCAL_API = 'http://127.0.0.1:8787'

/**
 * WalletConnect's relay, the one host a page built with a WalletConnect project asks besides the open API. Its provider
 * names others: its verify service, which it loads in a frame, its telemetry, which the page turns off, and a node for
 * reads, which the page makes none of. The policy lets in the verify service's frame and none of the others.
 */
export const WALLETCONNECT_RELAY = 'wss://relay.walletconnect.org'

/**
 * WalletConnect's verify frame, the one source of frames a page built with a WalletConnect project allows: it lets the
 * wallet confirm the request comes from this site. Kept out, the provider waits five seconds for it before it sends a
 * pairing or a request to the wallet.
 */
export const WALLETCONNECT_VERIFY = 'https://verify.walletconnect.org'

/**
 * What the built page may load and whom it may ask.
 *
 * The web app is a client of the open API and of nothing else, and this is where the
 * browser is told so: scripts, styles, fonts and images come from the site itself, and a
 * request goes to the open API or nowhere, but for WalletConnect's relay in a page built with
 * a project of WalletConnect's, whose verify frame is then the one frame the page may hold.
 * The policy is written into the page at build time, because the API's address is known then.
 * A page that is being developed has none: the development server reloads modules in ways the
 * policy would refuse.
 */
export function contentPolicyOf(apiUrl: string, walletConnect: boolean): string {
  const api = new URL(apiUrl)
  const stream = `${api.protocol === 'https:' ? 'wss:' : 'ws:'}//${api.host}`
  return [
    "default-src 'none'",
    "script-src 'self'",
    // The band ruler places its marks with style attributes.
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data:",
    `connect-src ${api.origin} ${stream}${walletConnect ? ` ${WALLETCONNECT_RELAY}` : ''}`,
    ...(walletConnect ? [`frame-src ${WALLETCONNECT_VERIFY}`] : []),
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

function contentPolicy(apiUrl: string, walletConnect: boolean): Plugin {
  const policy = contentPolicyOf(apiUrl, walletConnect)
  return {
    name: 'desk-content-policy',
    apply: 'build',
    transformIndexHtml: () => [
      {
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
        injectTo: 'head-prepend',
      },
    ],
  }
}

/**
 * The name of the service, written into the page.
 *
 * The code has it in one place, `packages/params/src/name.ts`. From there the build puts it
 * before the title that `index.html` has without it, so that the tab says it before any
 * script has run, and hands it to the scripts as `VITE_APP_NAME` (`src/name.ts`).
 */
function serviceName(): Plugin {
  // The name is text, whatever it is: nothing in it is read as markup.
  const text = APP_NAME.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return {
    name: 'desk-name',
    transformIndexHtml: (html) => html.replace('<title>', `<title>${text} · `),
  }
}

// The web app is a static site. Where the open API is comes from VITE_API_URL at build time.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  return {
    plugins: [
      react(),
      serviceName(),
      contentPolicy(
        env.VITE_API_URL ?? LOCAL_API,
        (env.VITE_WALLETCONNECT_PROJECT_ID ?? '') !== '',
      ),
    ],
    define: { 'import.meta.env.VITE_APP_NAME': JSON.stringify(APP_NAME) },
    server: { port: 5173, strictPort: true },
    // No source map while the repository is private: a map carries the sources of every file in the
    // page, and uploading the site would publish them. It comes back once the repository is public.
    build: { target: 'es2022', sourcemap: false },
  }
})
