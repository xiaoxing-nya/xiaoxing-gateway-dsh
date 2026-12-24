/**
 * Run each Node test file in an isolated child process with inherited stdio
 * (avoids piped stdio EPERM under Windows DSH sandbox).
 */

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const TEST_FILES = [
  'command-protocol.test.mjs',
  'manager-core.test.mjs',
  'cli-scripts.test.mjs',
  'host-service.test.mjs',
  'client-contract.test.mjs',
  'reliability-audit.test.mjs',
  'reliability-audit-r2.test.mjs',
  'reliability-audit-r3.test.mjs',
  'linux-acceptance-fixes.test.mjs',
  'windows-acceptance-fixes.test.mjs',
  'shell-review-fixes.test.mjs',
  'ui-review-fixes.test.mjs',
]

for (const name of TEST_FILES) {
  const file = fileURLToPath(new URL(name, import.meta.url))
  const result = spawnSync(process.execPath, [file], { stdio: 'inherit', timeout: 30_000 })
  if (result.error) {
    console.error(`${name}: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

console.log(`All ${TEST_FILES.length} test suites passed.`)
