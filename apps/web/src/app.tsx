import { useEffect, useState } from 'react'
import { useConfig, useHere, useSymbols } from './api/hooks.ts'
import { Guard } from './components/Guard.tsx'
import { Shell } from './components/Shell.tsx'
import { PAGES, type PageId } from './pages.ts'
import { APP_NAME, SITE_TITLE } from './name.ts'
import { minutesToOpen, stocksShut } from './opens.ts'
import { About } from './pages/About.tsx'
import { Books } from './pages/Books.tsx'
import { Drills } from './pages/Drills.tsx'
import { Markets } from './pages/Markets.tsx'
import { Portfolio } from './pages/Portfolio.tsx'
import { Risk } from './pages/Risk.tsx'
import { Stats } from './pages/Stats.tsx'
import { Trade } from './pages/Trade.tsx'
import { LOCAL_DESK, useWallet } from './wallet/wallet.tsx'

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
  // A page is shown from its top, whichever link led to it: the one at the foot is far down the page it is on.
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [page])
  // On a local chain, `?wallet=test` starts with a wallet made in this tab: the site can be tried
  // without a wallet extension, and without touching one that is there.
  const wallet = useWallet()
  // The test wallet of a local desk: on a page built for one, whose desk names the local chain.
  const localChain = LOCAL_DESK && config.data?.chainId === 31_337
  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get('wallet') === 'test'
    if (localChain && asked && wallet.kind !== 'local') wallet.connectLocal()
  }, [localChain, wallet])

  return (
    <Shell
      appName={APP_NAME}
      config={config.data}
      page={page}
      onPage={setPage}
      clock={symbols.data}
      localChain={localChain}
      notHere={here.data?.opens === false}
      stocksOpenIn={
        config.data && symbols.data && stocksShut(symbols.data.phase)
          ? minutesToOpen(config.data, symbols.data.timeMs)
          : null
      }
      onTradeFx={() => {
        setChosen(1)
        setPage('trade')
      }}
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
            <Markets
              config={config.data}
              symbols={symbols.data}
              onTrade={(symbolId) => {
                setChosen(symbolId)
                window.location.hash = 'trade'
              }}
            />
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
