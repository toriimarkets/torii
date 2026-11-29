import { useEffect, useId, useRef, useState } from 'react'
import { metaMaskLink, onPhone } from '../wallet/found.ts'
import { useWallet } from '../wallet/wallet.tsx'

/**
 * What a visitor is shown who asks to connect a wallet where the browser has none: never nothing.
 *
 * On a phone a wallet lives in its app, and the app's own browser has it in the page: the phone's other browsers have
 * none, even with the app installed. So the panel opens this page in MetaMask's app, or says how to open it in the
 * browser of another wallet app. On a computer it says that no extension was found.
 */
export function WalletChoice() {
  const wallet = useWallet()
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const [another, setAnother] = useState(false)
  const [copied, setCopied] = useState<boolean | null>(null)
  const phone = onPhone(navigator)
  const address = `${window.location.origin}${window.location.pathname}`
  const shown = address.replace(/^https?:\/\//, '').replace(/\/$/, '')

  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (wallet.choosing && !element.open) element.showModal()
    if (!wallet.choosing && element.open) element.close()
  }, [wallet.choosing])

  const copy = (): void => {
    // A page that is not served over https is given no clipboard: the call then throws before it promises anything.
    try {
      navigator.clipboard.writeText(address).then(
        () => {
          setCopied(true)
        },
        () => {
          setCopied(false)
        },
      )
    } catch {
      setCopied(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      className="wallet-choice"
      aria-labelledby={title}
      onClose={() => {
        setAnother(false)
        setCopied(null)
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
          : 'No wallet extension was found in this browser. Add one and load this page again, or open this page in a wallet app on your phone.'}
      </p>
      {phone && (
        <a className="button primary" href={metaMaskLink(window.location)}>
          Open in MetaMask
        </a>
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
