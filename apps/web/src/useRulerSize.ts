import { useCallback, useState, type RefCallback } from 'react'
import type { RulerSize } from './components/BandRuler.tsx'

const sizeFor = (width: number): RulerSize =>
  width < 480 ? 'small' : width < 620 ? 'compact' : 'full'

/**
 * Which size of the band ruler a column has room for. The ruler is one drawing in three
 * boxes: the wider the column, the wider the box, so that its figures are drawn at about
 * their own size on a wide screen and on a phone alike.
 *
 * The first value is a ref for the element the ruler sits in. Its width is taken when the
 * element is put on the page, before anything is painted, and followed from then on.
 */
export function useRulerSize<T extends HTMLElement>(): [RefCallback<T>, RulerSize] {
  const [size, setSize] = useState<RulerSize>('full')
  const ref = useCallback((element: T | null) => {
    if (!element) return
    setSize(sizeFor(element.getBoundingClientRect().width))
    const watch = new ResizeObserver(([entry]) => {
      if (entry) setSize(sizeFor(entry.contentRect.width))
    })
    watch.observe(element)
    return () => {
      watch.disconnect()
    }
  }, [])
  return [ref, size]
}
