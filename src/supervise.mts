import { logFileOf, redirectOutput, rotatingLog } from './logs.mts'
import { runStack } from './supervisor.mts'

const [worktreePath, expectedSlug] = process.argv.slice(2)
if (!worktreePath || !expectedSlug) {
  process.stderr.write('tsb: usage: supervise.mts <worktree> <slug>\n')
  process.exit(2)
}
redirectOutput(rotatingLog(logFileOf(expectedSlug)))
await runStack(worktreePath, { expectedSlug })
