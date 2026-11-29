import { splitProblem } from '../wallet/problems.ts'

/**
 * A problem as the page shows it: the plain sentence, and under it, small, the wallet's own code and words where a
 * wallet refused, for a screenshot.
 */
export function ProblemNote(props: { readonly text: string }) {
  const { sentence, details } = splitProblem(props.text)
  return (
    <>
      {sentence}
      {details !== null && <span className="problem-details">Details: {details}</span>}
    </>
  )
}
