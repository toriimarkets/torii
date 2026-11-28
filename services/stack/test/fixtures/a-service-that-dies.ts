import { jsonLogger } from '@desk/runtime'
import { endOnWhatNobodyHandled } from '../../src/process/config.ts'

// A service whose task fails on a request to its node, as the client library reports it.
endOnWhatNobodyHandled(jsonLogger(Date.now).with({ service: 'fixture' }))
const failed = new Error(
  `HTTP request failed. Status: 429 URL: ${process.argv[2] ?? ''} Details: Too Many Requests`,
)
if (process.argv[3] === 'rejection') void Promise.reject(failed)
else
  setImmediate(() => {
    throw failed
  })
