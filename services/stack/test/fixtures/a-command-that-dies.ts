// The operator's commands share this module: importing it is what a command does first.
import '../../src/tools/setup.ts'

void Promise.reject(
  new Error(
    `HTTP request failed. Status: 429 URL: ${process.argv[2] ?? ''} Details: Too Many Requests`,
  ),
)
