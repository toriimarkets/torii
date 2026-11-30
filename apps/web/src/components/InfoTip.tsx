import { useEffect, useId, useRef, useState, type ReactNode } from 'react'

/**
 * A small "i" beside a figure or a heading: what a client may want to know of it, and does not need to read to trade,
 * opens under it on a tap and closes on another, on Escape, or on a tap elsewhere.
 */
export function InfoTip(props: {
  /** What the button says to a screen reader: what the note is about. */
  readonly label: string
  /** Which edge of the "i" the note lines up with: the start where the "i" is near the left of the screen. */
  readonly align?: 'start' | 'end'
  readonly children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (event: PointerEvent): void => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  return (
    <span className="info" ref={box}>
      <button
        type="button"
        className="info-button"
        aria-label={props.label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen((was) => !was)
        }}
      >
        <span className="info-dot" aria-hidden="true">
          i
        </span>
      </button>
      {open && (
        <span className={`info-note info-${props.align ?? 'end'}`} id={id} role="note">
          {props.children}
        </span>
      )}
    </span>
  )
}
