import { short } from '../format.ts'

/** Where something onchain can be looked at. A local chain has no such place. */
const explorer = (chainId: number): string | null =>
  chainId === 84_532 ? 'https://sepolia.basescan.org' : null

/**
 * A transaction, shortened, as a link to the explorer where there is one. What is onchain
 * is set in the softer grey on every page.
 */
export function Tx(props: { readonly chainId: number; readonly hash: string | null }) {
  if (props.hash === null) return <span className="faint">not known</span>
  const base = explorer(props.chainId)
  return base ? (
    <a
      className="onchain num"
      href={`${base}/tx/${props.hash}`}
      target="_blank"
      rel="noreferrer noopener"
    >
      {short(props.hash, 10, 6)}
    </a>
  ) : (
    <span className="onchain num" title={props.hash}>
      {short(props.hash, 10, 6)}
    </span>
  )
}

/** An address, shortened, as a link to the explorer where there is one. */
export function Addr(props: { readonly chainId: number; readonly address: string }) {
  const base = explorer(props.chainId)
  return base ? (
    <a
      className="onchain num"
      href={`${base}/address/${props.address}`}
      target="_blank"
      rel="noreferrer noopener"
    >
      {short(props.address, 8, 6)}
    </a>
  ) : (
    <span className="onchain num" title={props.address}>
      {short(props.address, 8, 6)}
    </span>
  )
}
