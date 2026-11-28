import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Page } from './Page.tsx'

/**
 * Keeps one page's failure to itself.
 *
 * The site and the open API are put in place at different moments, so for a short while a
 * page may be told something it does not understand. Without this, an error in one page
 * leaves the whole site blank, the notice at its head included. With it, the shell stays,
 * the page says that it could not be shown, and another page can be opened.
 *
 * It is given the page as its `key`, so that another page is a fresh start.
 */
export class Guard extends Component<
  { readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('A page could not be shown.', error, info.componentStack)
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <div role="alert">
        <Page
          title="This page could not be shown"
          lede="The site and the desk may be of different versions for a moment. Nothing was sent anywhere."
        >
          <p className="plain">
            <button
              type="button"
              className="quiet"
              onClick={() => {
                window.location.reload()
              }}
            >
              Load the site again
            </button>
          </p>
        </Page>
      </div>
    )
  }
}
