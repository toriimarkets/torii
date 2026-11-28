/**
 * The public name of the service, as the build wrote it into the site.
 *
 * The code has it in one place, `packages/params/src/name.ts`, and `vite.config.ts` hands it
 * on. The site shows it in its header and in the title of its tab, whether or not the desk
 * answers.
 */
export const APP_NAME = import.meta.env.VITE_APP_NAME as string

/** What a tab is called beside its page: the name, and what the name is the name of. */
export const SITE_TITLE = `${APP_NAME} · Testnet simulation`
