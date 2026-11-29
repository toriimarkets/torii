import { useEffect, useState } from 'react'
import { useConfig, useHere, useSymbols } from './api/hooks.ts'
import { Guard } from './components/Guard.tsx'
import { PAGES, Shell, type PageId } from './components/Shell.tsx'
import { APP_NAME, SITE_TITLE } from './name.ts'
import { About } from './pages/About.tsx'
import { Books } from './pages/Books.tsx'
import { Drills } from './pages/Drills.tsx'
import { Markets } from './pages/Markets.tsx'
import { Portfolio } from './pages/Portfolio.tsx'
import { Risk } from './pages/Risk.tsx'
import { Stats } from './pages/Stats.tsx'
import { Trade } from './pages/Trade.tsx'
import { useWallet } from './wallet/wallet.tsx'

const pageOf = (hash: string): PageId => {
  const id = hash.replace(/^#/, '')
  return PAGES.some(([page]) => page === id) ? (id as PageId) : 'trade'
}

/** The pages of the site. Which one is shown is in the address, after the #. */
export function App() {
  const config = useConfig()
  const symbols = useSymbols()
  const here = useHere()
  const [page, setPage] = useState<PageId>(() => pageOf(window.location.hash))
  // The symbol on the Trade page. It is kept here so that another page can send the visitor there with one chosen.
  const [chosen, setChosen] = useState(3)
  useEffect(() => {
    const onHash = (): void => {
      setPage(pageOf(window.location.hash))
    }
    window.addEventListener('hashchange', onHash)
    return () => {
      window.removeEventListener('hashchange', onHash)
    }
  }, [])
  // The tab says which page it shows, and of what.
  useEffect(() => {
    const name = PAGES.find(([id]) => id === page)?.[1]
    document.title = name ? `${name} · ${SITE_TITLE}` : SITE_TITLE
  }, [page])
  // On a local chain, `?wallet=test` starts with a wallet made in this tab: the site can be tried
  // without a wallet extension, and without touching one that is there.
  const wallet = useWallet()
  const localChain = config.data?.chainId === 31_337
  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get('wallet') === 'test'
    if (localChain && asked && wallet.kind !== 'local') wallet.connectLocal()
  }, [localChain, wallet])

  return (
    <Shell
      appName={APP_NAME}
      page={page}
      onPage={setPage}
      clock={symbols.data}
      localChain={localChain}
      notHere={here.data?.opens === false}
    >
      {!config.data || !symbols.data ? (
        <p className="empty" role="status">
          {config.isError || symbols.isError
            ? 'The desk does not answer right now. This page asks again by itself.'
            : 'Asking the desk…'}
        </p>
      ) : (
        <Guard key={page}>
          {page === 'trade' ? (
            <Trade
              config={config.data}
              symbols={symbols.data}
              chosen={chosen}
              onChoose={setChosen}
            />
          ) : page === 'portfolio' ? (
            <Portfolio
              config={config.data}
              symbols={symbols.data}
              onTrade={(symbolId) => {
                setChosen(symbolId)
                window.location.hash = 'trade'
              }}
            />
          ) : page === 'markets' ? (
            <Markets config={config.data} symbols={symbols.data} />
          ) : page === 'risk' ? (
            <Risk symbols={symbols.data} />
          ) : page === 'books' ? (
            <Books config={config.data} symbols={symbols.data} />
          ) : page === 'drills' ? (
            <Drills config={config.data} symbols={symbols.data} />
          ) : page === 'stats' ? (
            <Stats />
          ) : (
            <About config={config.data} />
          )}
        </Guard>
      )}
    </Shell>
  )
}
