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
import { useTheme } from '../theme.ts'
import { simTime, type Clock } from '../time.ts'
import type { SymbolView, Wire } from '../types.ts'

const INTERVALS = [
  ['1m', '1m', '1 minute'],
  ['5m', '5m', '5 minutes'],
  ['15m', '15m', '15 minutes'],
  ['1h', '1h', '1 hour'],
  ['4h', '4h', '4 hours'],
  ['8h', '8h', '8 hours'],
  ['1d', '1D', '1 day'],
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

/** The colours of the chart, read from the tokens: green candles that rose, red ones that fell, on a panel. */
function colours() {
  return {
    panel: token('--panel'),
    text: token('--text-soft'),
    line: token('--line'),
    edge: token('--edge'),
    up: token('--buy'),
    down: token('--sell'),
    base: token('--text-faint'),
  }
}

/**
 * The simulated price of a symbol in candles, green where a candle rose and red where it fell, with the day's base as a
 * faint dashed line: what the day's change is counted from, which the page is told (`onBase`). Intervals are simulated
 * minutes or hours, or a simulated day, and the time axis says simulated Tokyo time.
 */
export function PriceChart(props: {
  readonly symbol: Wire<SymbolView>
  readonly clock: Clock
  readonly onBase?: (symbolId: number, base: bigint) => void
}) {
  const { symbol, clock, onBase } = props
  const [interval, setShownInterval] = useState<Interval>('5m')
  const candles = useCandles(symbol.id, interval)
  const theme = useTheme()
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
    const shade = colours()
    const label = (time: Time): string => {
      const at = simTime(clockRef.current, instantOf(Number(time)))
      return at ? `day ${String(at.day)} ${at.jst}` : ''
    }
    const made = createChart(element, {
      autoSize: true,
      layout: {
        background: { color: shade.panel },
        textColor: shade.text,
        fontFamily: token('--font-text'),
        fontSize: 11,
        attributionLogo: false,
      },
      grid: { vertLines: { color: shade.line }, horzLines: { color: shade.line } },
      rightPriceScale: { borderColor: shade.line },
      timeScale: {
        borderColor: shade.line,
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
        vertLine: { labelBackgroundColor: shade.edge },
        horzLine: { labelBackgroundColor: shade.edge },
      },
    })
    series.current = made.addSeries(CandlestickSeries, {
      upColor: shade.up,
      downColor: shade.down,
      borderUpColor: shade.up,
      borderDownColor: shade.down,
      wickUpColor: shade.up,
      wickDownColor: shade.down,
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

  // The chart's own colours, read again from the tokens where the theme changes.
  useEffect(() => {
    const made = chart.current
    const drawn = series.current
    if (!made || !drawn) return
    const shade = colours()
    made.applyOptions({
      layout: { background: { color: shade.panel }, textColor: shade.text },
      grid: { vertLines: { color: shade.line }, horzLines: { color: shade.line } },
      rightPriceScale: { borderColor: shade.line },
      timeScale: { borderColor: shade.line },
      crosshair: {
        vertLine: { labelBackgroundColor: shade.edge },
        horzLine: { labelBackgroundColor: shade.edge },
      },
    })
    drawn.applyOptions({
      upColor: shade.up,
      downColor: shade.down,
      borderUpColor: shade.up,
      borderDownColor: shade.down,
      wickUpColor: shade.up,
      wickDownColor: shade.down,
    })
  }, [theme])

  // The candles, and the line of the day's base. The scale fits the candles.
  useEffect(() => {
    const drawn = series.current
    if (!drawn || !candles.data) return
    drawn.applyOptions({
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
    lines.current = [
      drawn.createPriceLine({
        price: yen(candles.data.day.base),
        color: colours().base,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: false,
        title: '',
      }),
    ]
  }, [candles.data, symbol.kind, theme])

  // The day's base, for the day's change beside the last price.
  const base = candles.data?.day.base
  useEffect(() => {
    if (base !== undefined) onBase?.(symbol.id, BigInt(base))
  }, [base, symbol.id, onBase])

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

  return (
    <figure className="chart">
      <div className="chart-head">
        <div className="chart-intervals" role="group" aria-label="Interval, in simulated time">
          {INTERVALS.map(([id, name, spoken]) => (
            <button
              key={id}
              type="button"
              aria-pressed={interval === id}
              title={spoken}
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
        {/* Until the candles come. A first answer of many days can take the simulator a while, and one that the open
            API gave up on is asked for again: the chart says it is loading, and never shows an empty frame alone. */}
        {candles.data === undefined && (
          <p className="chart-loading" role="status">
            Loading the chart…
          </p>
        )}
      </div>
      <figcaption>
        Chart by TradingView Lightweight Charts™, copyright TradingView, Inc.,{' '}
        <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer noopener">
          tradingview.com
        </a>
      </figcaption>
    </figure>
  )
}
