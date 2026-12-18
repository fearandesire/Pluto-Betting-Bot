#!/usr/bin/env node
// Stop hook: when the branch touches TypeScript, runs `tsc --noEmit` (the CI "Typecheck" step) before Claude
// finishes, and blocks the stop with the errors if it fails. Runs once per stop: a second stop after a block
// (stop_hook_active) always goes through, so it cannot loop. Skips when dependencies are not installed.
// Off switch: delete this hook's entry from .claude/settings.json.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const done = (msg) => { if (msg) process.stdout.write(JSON.stringify({ systemMessage: msg })); process.exit(0) }

let input = {}
try { input = JSON.parse(readFileSync(0, 'utf8')) } catch {}
if (input.stop_hook_active) done()

const git = (args) => {
  try { return execFileSync('git', args, { cwd: input.cwd || process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' }
}
const root = git(['rev-parse', '--show-toplevel'])
if (!root) done()
const tsc = join(root, 'node_modules/typescript/bin/tsc')
if (!existsSync(tsc)) done('Typecheck skipped: dependencies not installed (pnpm install).')

// Uncommitted and new files plus everything the branch adds over origin/main.
const mb = git(['merge-base', 'origin/main', 'HEAD'])
const touched = [git(['diff', '--name-only', 'HEAD']), git(['ls-files', '--others', '--exclude-standard']), mb ? git(['diff', '--name-only', mb, 'HEAD']) : '']
  .join('\n').split('\n').filter((f) => /\.(c|m)?tsx?$|(^|\/)tsconfig.*\.json$|(^|\/)package\.json$/.test(f))
if (!touched.length) done()

const r = spawnSync(process.execPath, [tsc, '--noEmit', '--pretty', 'false'], { cwd: root, encoding: 'utf8' })
if (r.status === 0) done('Typecheck passed.')
const out = `${r.stdout}${r.stderr}`.trim().split('\n')
process.stdout.write(JSON.stringify({
  decision: 'block',
  reason: `pnpm typecheck fails (CI's Verify > Typecheck step will too). Fix these before finishing:\n${out.slice(0, 40).join('\n')}${out.length > 40 ? `\n… ${out.length - 40} more lines` : ''}`,
}))
