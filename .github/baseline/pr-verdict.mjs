#!/usr/bin/env node
// pr-verdict: writes and checks the verifier record in a PR body (docs/pr-flow.md#verify-record). The line format
// and its rules live in pr-body.mjs, which CI runs on every body edit.
//
//   node .github/baseline/pr-verdict.mjs record --body-file .pr/body.md --verdict PASS --sha HEAD \
//       --kind "full swarm" --lanes gates,live,diff --trail <url>
//       Replaces the Verdict line under ## Verification, or adds one. The file is rewritten in place.
//   node .github/baseline/pr-verdict.mjs check --body-file .pr/body.md [--head HEAD] [--base <ref>]
//       current: the verdict names the head. carried: same patch-id on a new base (a clean rebase), so the verdict
//       stands and the new head still needs green CI. stale or missing: the head needs a verifier. Exit 0 or 1.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseVerdict, verdictLines } from './pr-body.mjs'
import { git, repoRoot, resolveBase, patchId } from './pr-git.mjs'

export function formatVerdict({ verdict, sha, kind, lanes = [], trail }) {
  const parts = [`${verdict} at ${sha}`, kind]
  if (lanes.length) parts.push(`lanes: ${lanes.join(', ')}`)
  if (trail) parts.push(`trail: ${trail}`)
  const line = `- Verdict: ${parts.join(' · ')}`
  const parsed = parseVerdict(line)
  if (parsed.error) throw new Error(`the verdict line ${parsed.error}`)
  return line
}

// Replace every Verdict line with one, or append it to ## Verification (adding the section when it is missing).
export function upsertVerdict(body, line) {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const isVerdict = (l) => /^[ \t]*[-*][ \t]+Verdict:/.test(l)
  const first = lines.findIndex(isVerdict)
  if (first !== -1) return lines.filter((l, i) => i === first || !isVerdict(l)).map((l, i) => (i === first ? line : l)).join('\n')
  const start = lines.findIndex((l) => /^##[ \t]+Verification[ \t]*$/i.test(l))
  if (start === -1) return `${body.trimEnd()}\n\n## Verification\n\n${line}\n`
  let end = lines.findIndex((l, i) => i > start && /^##[ \t]/.test(l))
  if (end === -1) end = lines.length
  let at = end
  while (at > start + 1 && !lines[at - 1].trim()) at--
  lines.splice(at, 0, line)
  return lines.join('\n')
}

function parseArgs(argv) {
  const [mode, ...rest] = argv
  if (!['record', 'check'].includes(mode)) throw new Error('usage: pr-verdict record|check --body-file <path> ...')
  const args = { mode }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (/^--(body-file|verdict|sha|kind|lanes|trail|head|base)$/.test(a) && rest[i + 1] != null) args[a.slice(2)] = rest[++i]
    else throw new Error(`unknown argument ${a}`)
  }
  if (!args['body-file']) throw new Error('--body-file is required')
  return args
}

export function verdictCmd(argv, { cwd = process.cwd(), log = console.log } = {}) {
  const args = parseArgs(argv)
  const file = resolve(cwd, args['body-file'])
  const body = readFileSync(file, 'utf8')
  const root = repoRoot(cwd)
  if (args.mode === 'record') {
    const sha = git(['rev-parse', '--short=12', `${args.sha ?? 'HEAD'}^{commit}`], { cwd: root })
    const line = formatVerdict({ verdict: args.verdict, sha, kind: args.kind, lanes: args.lanes ? args.lanes.split(',').map((s) => s.trim()).filter(Boolean) : [], trail: args.trail })
    writeFileSync(file, upsertVerdict(body, line))
    log(line)
    return 0
  }
  const found = verdictLines(body)
  if (!found.length) { log('missing: no Verdict line; the head needs a verifier'); return 1 }
  const v = parseVerdict(found.at(-1))
  if (v.error) { log(`invalid: the verdict line ${v.error}`); return 1 }
  if (v.verdict === 'FAIL') { log(`failed: the verdict at ${v.sha} is FAIL`); return 1 }
  const head = git(['rev-parse', `${args.head ?? 'HEAD'}^{commit}`], { cwd: root })
  const sha = git(['rev-parse', '--verify', '--quiet', `${v.sha}^{commit}`], { cwd: root, allowFail: true })
  if (sha === head) { log(`current: ${v.verdict} at ${v.sha} covers the head`); return 0 }
  const base = resolveBase(root, args.base)
  const carried = sha && base ? patchId(root, base, sha) : null
  if (carried && carried === patchId(root, base, head)) {
    log(`carried: ${v.sha} and ${head.slice(0, 12)} carry the same patch, so the verdict stands; the new head still needs green CI`)
    return 0
  }
  log(`stale: the verdict covers ${v.sha}, not ${head.slice(0, 12)}; a rebase, conflict fix or minor fix needs a single verifier, new behavior needs a full swarm`)
  return 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = verdictCmd(process.argv.slice(2)) } catch (error) { console.error(`pr-verdict: ${error.message}`); process.exitCode = 2 }
}
