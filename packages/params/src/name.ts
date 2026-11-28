/**
 * The public name of the service. It is written here and nowhere else in the code: a
 * change of name is this one line, and `pnpm vectors` after it.
 *
 * From here it reaches the header and the tab of the web app, what the open API calls
 * itself, the first line of an alert, the demo in the terminal, and the parameters a new
 * deployment is made with. There it becomes the EIP-712 domain name, which is what a
 * wallet shows a client who signs.
 *
 * A deployment keeps the name it was made with, and its record says which. So a change
 * here changes what is shown at once, and what is signed only from the next deployment on.
 */
export const APP_NAME = 'Torii'
