import { APP_NAME } from '@desk/params'
import { sendTestAlert } from '../alerts.ts'
import './setup.ts'

/**
 * `pnpm alert:test`: sends one test alert to the address in `ALERT_WEBHOOK_URL`, as the desk on its
 * host would send a real one, and prints `sent` or the reason it was not.
 *
 * The address is a secret: whoever has it can post there, and a bot's token is in its path. This
 * command prints nothing of it, whatever goes wrong. It ends with status 1 if the alert was not sent.
 */
const url = process.env.ALERT_WEBHOOK_URL
if (url === undefined || url === '') {
  console.log('not sent: ALERT_WEBHOOK_URL is not set in .env')
  process.exit(1)
}
const outcome = await sendTestAlert(url, APP_NAME)
console.log(outcome)
process.exit(outcome === 'sent' ? 0 : 1)
