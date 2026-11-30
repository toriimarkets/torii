import { useEffect, useId, useRef, useState } from 'react'
import { metaMaskLink, onPhone } from '../wallet/found.ts'
import { pickApp } from '../wallet/wallet-apps.ts'
import { useWallet } from '../wallet/wallet.tsx'
import { ProblemNote } from './ProblemNote.tsx'
import { QrCode } from './QrCode.tsx'
import { WalletAppLinks } from './WalletAppLinks.tsx'

/**
 * What a visitor is shown who asks to connect a wallet where the browser has none: never nothing.
 *
 * On a phone a wallet lives in its app, and the app's own browser has it in the page: the phone's other browsers have
 * none, even with the app installed. So the panel opens this page in MetaMask's app, or says how to open it in the
 * browser of another wallet app, or connects a wallet app through WalletConnect, with a link that opens it. On a
 * computer it says that no extension was found, and shows a code that a wallet app on a phone scans.
 */
export function WalletChoice() {
  const wallet = useWallet()
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const [another, setAnother] = useState(false)
  const [copied, setCopied] = useState<boolean | null>(null)
  const [relaying, setRelaying] = useState(false)
  const [linkCopied, setLinkCopied] = useState<boolean | null>(null)
  const relay = wallet.walletConnect
  const uri = relaying ? relay.uri : null
  const phone = onPhone(navigator)
  const address = `${window.location.origin}${window.location.pathname}`
  const shown = address.replace(/^https?:\/\//, '').replace(/\/$/, '')

  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (wallet.choosing && !element.open) element.showModal()
    if (!wallet.choosing && element.open) element.close()
  }, [wallet.choosing])

  const copyText = (text: string, done: (copied: boolean) => void): void => {
    // A page that is not served over https is given no clipboard: the call then throws before it promises anything.
    try {
      navigator.clipboard.writeText(text).then(
        () => {
          done(true)
        },
        () => {
          done(false)
        },
      )
    } catch {
      done(false)
    }
  }
  const copy = (): void => {
    copyText(address, setCopied)
  }
  const relayNow = (): void => {
    setRelaying(true)
    setLinkCopied(null)
    // A new connection: the app is picked again from its link.
    pickApp(null)
    relay.connect()
  }
  /** What the panel says of WalletConnect while it is asked: the link to scan or open, then the wallet's answer. */
  const relayed = relaying && (
    <div className="wallet-relay">
      {uri === null ? (
        <p role="status">
          {wallet.problem ? (
            <ProblemNote text={wallet.problem} />
          ) : (
            'Asking WalletConnect for a link…'
          )}
        </p>
      ) : phone ? (
        <>
          <WalletAppLinks uri={uri} page={address} />
          <p>
            Each opens that wallet&apos;s app, and Coinbase Wallet opens this page in its own
            browser. Other wallet opens whichever app on this phone takes WalletConnect links. Where
            none opens, copy the link and paste it into your wallet app&apos;s WalletConnect.
          </p>
        </>
      ) : (
        <>
          <QrCode value={uri} label="A code to scan with a wallet app's WalletConnect scanner" />
          <p>
            Scan this with your wallet app&apos;s WalletConnect scanner, then approve it in the app.
          </p>
        </>
      )}
      {uri !== null && (
        <>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              copyText(uri, setLinkCopied)
            }}
          >
            Copy the link
          </button>
          <p role="status">
            {linkCopied === true
              ? 'Copied.'
              : linkCopied === false
                ? 'This browser did not let the page copy it.'
                : 'Waiting for the wallet. The page connects once you approve it there.'}
          </p>
        </>
      )}
    </div>
  )

  return (
    <dialog
      ref={dialog}
      className="wallet-choice"
      aria-labelledby={title}
      onClose={() => {
        setAnother(false)
        setCopied(null)
        setRelaying(false)
        setLinkCopied(null)
        wallet.closeChoice()
      }}
      onClick={(event) => {
        // A tap on the shade around the panel closes it, as Escape does. The shade and the panel's own padding are the
        // same element: only a tap outside the panel's box is on the shade.
        const panel = event.currentTarget
        const box = panel.getBoundingClientRect()
        const outside =
          event.clientX < box.left ||
          event.clientX > box.right ||
          event.clientY < box.top ||
          event.clientY > box.bottom
        if (event.target === panel && outside) panel.close()
      }}
    >
      <h2 id={title}>Connect a wallet</h2>
      <p>
        {phone
          ? 'This browser has no wallet in it, even with a wallet app installed. A wallet app has a browser of its own: open this page there.'
          : relay.offered
            ? 'No wallet extension was found in this browser. Add one and load this page again, or connect a wallet app on your phone.'
            : 'No wallet extension was found in this browser. Add one and load this page again, or open this page in a wallet app on your phone.'}
      </p>
      {phone && (
        <a className="button primary" href={metaMaskLink(window.location)}>
          Open in MetaMask
        </a>
      )}
      {!phone && relay.offered && (
        <>
          {!relaying && (
            <button type="button" className="primary" onClick={relayNow}>
              Connect a phone wallet
            </button>
          )}
          {relayed}
        </>
      )}
      <button
        type="button"
        className="quiet"
        aria-expanded={another}
        onClick={() => {
          setAnother(!another)
          setCopied(null)
        }}
      >
        Use another wallet
      </button>
      {another && (
        <div className="wallet-another">
          <p>Open your wallet app, find its browser, and go to this address:</p>
          <p className="wallet-address">{shown}</p>
          <button type="button" className="quiet" onClick={copy}>
            Copy the address
          </button>
          <p role="status">
            {copied === true
              ? 'Copied.'
              : copied === false
                ? 'This browser did not let the page copy it: select the address and copy it.'
                : ''}
          </p>
          {phone && relay.offered && (
            <>
              <p>Or connect your wallet app through WalletConnect:</p>
              {!relaying && (
                <button type="button" className="quiet" onClick={relayNow}>
                  Connect through WalletConnect
                </button>
              )}
              {relayed}
            </>
          )}
        </div>
      )}
      <form method="dialog">
        <button type="submit" className="quiet">
          Close
        </button>
      </form>
    </dialog>
  )
}
