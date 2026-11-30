import { create } from 'qrcode'
import { useMemo } from 'react'

/** The modules of a code, as one path of squares: dark on white in either theme, with the quiet margin a scanner needs. */
export function qrPath(value: string): { readonly size: number; readonly path: string } {
  const { modules } = create(value, { errorCorrectionLevel: 'M' })
  const parts: string[] = []
  for (let row = 0; row < modules.size; row += 1) {
    for (let column = 0; column < modules.size; column += 1) {
      if (modules.data[row * modules.size + column])
        parts.push(`M${String(column)} ${String(row)}h1v1h-1z`)
    }
  }
  return { size: modules.size, path: parts.join('') }
}

/** Four modules of paper around the code, as the standard asks. */
const MARGIN = 4

/** A code to scan, drawn by the page itself: no image and no markup from anybody else. */
export function QrCode({ value, label }: { readonly value: string; readonly label: string }) {
  const { size, path } = useMemo(() => qrPath(value), [value])
  const side = size + 2 * MARGIN
  return (
    <svg
      className="qr-code"
      viewBox={`${String(-MARGIN)} ${String(-MARGIN)} ${String(side)} ${String(side)}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect x={-MARGIN} y={-MARGIN} width={side} height={side} className="qr-paper" />
      <path d={path} className="qr-ink" />
    </svg>
  )
}
