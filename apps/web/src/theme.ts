import { useSyncExternalStore } from 'react'

/** The page's theme: dark unless the visitor has chosen light. */
export type Theme = 'dark' | 'light'

/** Where this browser keeps the visitor's choice: a convenience of theirs, kept nowhere else. */
const SLOT = 'desk.theme'
/** Told when the theme changes, so that what draws its own colours, the chart, draws them again. */
const CHANGED = 'desk-theme'

/** The theme this browser was left in: light only where the visitor chose it. */
export function savedTheme(): Theme {
  try {
    return localStorage.getItem(SLOT) === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

/** The theme the page shows now. */
export function shownTheme(): Theme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}

/** Shows a theme without keeping it: at load, before anything is drawn. */
export function showTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme
  window.dispatchEvent(new Event(CHANGED))
}

/** The visitor's choice: shown, and kept for their next visit in this browser. */
export function chooseTheme(theme: Theme): void {
  showTheme(theme)
  try {
    localStorage.setItem(SLOT, theme)
  } catch {
    // A browser that keeps nothing shows dark on the next visit.
  }
}

/** The theme shown, for whatever draws its own colours. */
export function useTheme(): Theme {
  return useSyncExternalStore(
    (changed) => {
      window.addEventListener(CHANGED, changed)
      return () => {
        window.removeEventListener(CHANGED, changed)
      }
    },
    shownTheme,
    () => 'dark',
  )
}
