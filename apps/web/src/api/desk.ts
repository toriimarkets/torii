import { RemoteDesk } from '@desk/stack/client'

/** Where the open API is. Set when the site is built. On one's own machine, the local desk. */
export const API_URL: string =
  (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://127.0.0.1:8787'

/** The desk, through its open API. The web app has no other way in. */
export const desk = new RemoteDesk(API_URL)

/** Where a transaction can be looked at. A local chain has no such place. */
export function explorerTx(chainId: number, hash: string): string | null {
  return chainId === 84_532 ? `https://sepolia.basescan.org/tx/${hash}` : null
}
