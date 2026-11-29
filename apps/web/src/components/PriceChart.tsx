import {
  CandlestickSeries,
  createChart,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import { useEffect, useRef, useState } from 'react'
import { useCandles } from '../api/hooks.ts'
import { chartTime, instantOf } from '../chart-time.ts'
import { price } from '../format.ts'
import { nowOf } from '../now.ts'
import { simTime, type Clock } from '../time.ts'
import type { SymbolView, Wire } from '../types.ts'

const INTERVALS = [
  ['1m', '1 min'],
  ['5m', '5 min'],
  ['15m', '15 min'],
  ['1h', '1 h'],
  ['4h', '4 h'],
  ['8h', '8 h'],
  ['1d', '1 day'],
] as const
/** The intervals of hours, whose candles span days: each is named by its day and its time. */
const HOURS: ReadonlySet<string> = new Set(['1h', '4h', '8h'])
type Interval = (typeof INTERVALS)[number][0]

/** A price of the open API, JPY x 1e4, as the chart draws it: in yen. Only drawn: nothing decides on it. */
const yen = (value: string): number => Number(value) / 10_000

/** The value of a design token, read from the page. */
const token = (name: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim()

/** Room at either end of the time axis for the label under the first and the last candle, in pixels. */
const EDGE_PX = 28

/**
 * The simulated price of a symbol in candles, with the day's limit band and its base: the band in indigo, as the
 * limits contract holds it, and the base as a faint line. Intervals are simulated minutes or hours, or a simulated day, and the
 * time axis says simulated Tokyo time. A candle that rose is drawn open, one that fell filled: ink on paper, and no
 * second colour. A symbol that takes no opening says so over the chart.
 */
export function PriceChart(props: { readonly symbol: Wire<SymbolView>; readonly clock: Clock }) {
  const { symbol, clock } = props
  const [interval, setShownInterval] = useState<Interval>('5m')
  const candles = useCandles(symbol.id, interval)
  const box = useRef<HTMLDivElement>(null)
  const chart = useRef<IChartApi | null>(null)
  const series = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const lines = useRef<IPriceLine[]>([])
  const clockRef = useRef(clock)
  clockRef.current = clock
  const intervalRef = useRef(interval)
  intervalRef.current = interval

  // The chart is made once, and drawn into a box its column has room for.
  useEffect(() => {
    const element = box.current
    if (!element) return
    const ink = token('--ink')
    const label = (time: Time): string => {
      const at = simTime(clockRef.current, instantOf(Number(time)))
      return at ? `day ${String(at.day)} ${at.jst}` : ''
    }
    const made = createChart(element, {
      autoSize: true,
      layout: {
        background: { color: token('--paper') },
        textColor: token('--ink-soft'),
        fontFamily: token('--font-text'),
        fontSize: 11,
        attributionLogo: false,
      },
      grid: { vertLines: { visible: false }, horzLines: { color: token('--rule') } },
      rightPriceScale: { borderColor: token('--rule-strong') },
      timeScale: {
        borderColor: token('--rule-strong'),
        // Room after the last candle for the label under it, which would be cut at the edge.
        rightOffsetPixels: EDGE_PX,
        // A day's candles are named by their day, those of hours, which span days, by their day and their time, and
        // those of minutes by their simulated time.
        tickMarkFormatter: (time: Time) => {
          const at = simTime(clockRef.current, instantOf(Number(time)))
          if (!at) return ''
          const shown = intervalRef.current
          if (shown === '1d') return `day ${String(at.day)}`
          return HOURS.has(shown) ? `day ${String(at.day)} ${at.jst}` : at.jst
        },
      },
      localization: { timeFormatter: label },
      crosshair: {
        vertLine: { labelBackgroundColor: ink },
        horzLine: { labelBackgroundColor: ink },
      },
    })
    series.current = made.addSeries(CandlestickSeries, {
      upColor: token('--paper'),
      downColor: ink,
      borderUpColor: ink,
      borderDownColor: ink,
      wickUpColor: ink,
      wickDownColor: ink,
      priceLineVisible: false,
    })
    chart.current = made
    return () => {
      made.remove()
      chart.current = null
      series.current = null
      lines.current = []
    }
  }, [])

  // The candles, and the lines of the day's band and base.
  useEffect(() => {
    const drawn = series.current
    if (!drawn || !candles.data) return
    // A day's candles are drawn with the band in view: over days the price can come near either limit. Within a day
    // the scale fits the candles, and the head of the chart names the three lines.
    const band = { minValue: yen(symbol.band.low), maxValue: yen(symbol.band.high) }
    drawn.applyOptions({
      autoscaleInfoProvider: (
        original: () => { priceRange: { minValue: number; maxValue: number } } | null,
      ) => {
        const fitted = original()
        if (interval !== '1d' || fitted === null) return fitted
        return {
          priceRange: {
            minValue: Math.min(fitted.priceRange.minValue, band.minValue),
            maxValue: Math.max(fitted.priceRange.maxValue, band.maxValue),
          },
        }
      },
      priceFormat: {
        type: 'custom',
        formatter: (value: number) => price(BigInt(Math.round(value * 10_000)), symbol.kind),
        minMove: symbol.kind === 'fx' ? 0.001 : symbol.kind === 'stock' ? 0.1 : 1,
      },
    })
    drawn.setData(
      candles.data.candles.map((candle) => ({
        time: chartTime(candle.startMs) as UTCTimestamp,
        open: yen(candle.open),
        high: yen(candle.high),
        low: yen(candle.low),
        close: yen(candle.close),
      })),
    )
    for (const line of lines.current) drawn.removePriceLine(line)
    const indigo = token('--indigo')
    lines.current = [
      drawn.createPriceLine({
        price: yen(symbol.band.high),
        color: indigo,
        lineWidth: 1,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: 'Limit up',
      }),
      drawn.createPriceLine({
        price: yen(symbol.band.low),
        color: indigo,
        lineWidth: 1,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: 'Limit down',
      }),
      drawn.createPriceLine({
        price: yen(candles.data.day.base),
        color: token('--ink-faint'),
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: false,
        title: 'Base',
      }),
    ]
  }, [candles.data, interval, symbol.band.high, symbol.band.low, symbol.kind])

  // A new symbol or interval is shown whole, with room before the first candle for the label under it, as after the
  // last: a label at the edge would be cut.
  useEffect(() => {
    const scale = chart.current?.timeScale()
    if (!scale) return
    scale.fitContent()
    const frame = requestAnimationFrame(() => {
      const range = scale.getVisibleLogicalRange()
      const width = scale.width()
      if (range === null || width <= 0 || range.to <= range.from) return
      const perBar = width / (range.to - range.from)
      scale.setVisibleLogicalRange({ from: range.from - EDGE_PX / perBar, to: range.to })
    })
    return () => {
      cancelAnimationFrame(frame)
    }
  }, [symbol.id, interval, candles.data === undefined])

  const now = nowOf(symbol)
  return (
    <figure className="chart">
      <div className="chart-head">
        <span className="label">Simulated price</span>
        <span className="chart-lines num">
          <span className="onchain">Limit up {price(symbol.band.high, symbol.kind)}</span>
          {candles.data && <span>Base {price(candles.data.day.base, symbol.kind)}</span>}
          <span className="onchain">Limit down {price(symbol.band.low, symbol.kind)}</span>
        </span>
        <div className="chart-intervals" role="group" aria-label="Interval, in simulated time">
          {INTERVALS.map(([id, name]) => (
            <button
              key={id}
              type="button"
              className="chip"
              aria-pressed={interval === id}
              onClick={() => {
                setShownInterval(id)
              }}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <div className="chart-box" ref={box}>
        {now.can !== 'open' && (
          <p className="chart-state" role="status">
            {now.can === 'close' ? 'CLOSE ONLY' : now.label.toUpperCase()}
          </p>
        )}
        {/* Until the candles come. A first answer of many days can take the simulator a while, and one that the open
            API gave up on is asked for again: the chart says it is loading, and never shows an empty frame alone. */}
        {candles.data === undefined && (
          <p className="chart-loading" role="status">
            Loading the chart…
          </p>
        )}
      </div>
      <figcaption>
        The simulator's own price, in simulated time. The desk's reference price is the median of
        its providers' quotes around it.{' '}
        <span className="onchain">The band is the limits contract's.</span> Chart by TradingView
        Lightweight Charts™, copyright TradingView, Inc.,{' '}
        <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer noopener">
          tradingview.com
        </a>
        .
      </figcaption>
    </figure>
  )
}
