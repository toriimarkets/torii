import type { ReactNode } from 'react'

/**
 * A page of the site other than Trade: a heading, a sentence that says what the page
 * shows, and sections under rules. No cards: a section begins at a rule, as on a ledger.
 */
export function Page(props: {
  readonly title: string
  /** What the page shows, in a sentence or two. */
  readonly lede: ReactNode
  readonly children: ReactNode
}) {
  return (
    <article className="page">
      <header className="page-head">
        <h1>{props.title}</h1>
        <p className="lede">{props.lede}</p>
      </header>
      {props.children}
    </article>
  )
}

export function Section(props: {
  readonly title: string
  /** A sentence under the heading, where the figures need one. */
  readonly note?: ReactNode
  readonly children: ReactNode
}) {
  return (
    <section className="section" aria-label={props.title}>
      <header className="section-head">
        <h2>{props.title}</h2>
        {props.note && <p className="note">{props.note}</p>}
      </header>
      {props.children}
    </section>
  )
}

/** A row of figures, each under a small label: the head of a page or of a section. */
export function Facts(props: { readonly children: ReactNode }) {
  return <dl className="facts">{props.children}</dl>
}

export function Fact(props: {
  readonly label: string
  readonly children: ReactNode
  /** The key figure of the row is set larger. */
  readonly large?: boolean
  /** A line under the figure. */
  readonly note?: ReactNode
}) {
  return (
    <div className={props.large ? 'fact fact-large' : 'fact'}>
      <dt className="label">{props.label}</dt>
      <dd className="num">{props.children}</dd>
      {props.note && <dd className="fact-note">{props.note}</dd>}
    </div>
  )
}

/** What a page says while it has nothing to show yet, or cannot be told. */
export function Waiting(props: { readonly failed: boolean; readonly what: string }) {
  return (
    <p className="empty" role="status">
      {props.failed
        ? `The desk does not answer for ${props.what} right now. This page asks again by itself.`
        : `Asking the desk for ${props.what}…`}
    </p>
  )
}
