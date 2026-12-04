#!/usr/bin/env node
// pr-ready: answers "is this head ready for the next stage, and does it need a merge from trunk?" (docs/pr-flow.md).
// It runs checks and prints commands. It never merges or pushes, so the owner decides every history change.
//
//   node .github/baseline/pr-ready.mjs --stage code-ready --attest deslop,no-comments
//       pr-gate, then the head must sit on current trunk. Prints the head SHA and the Code-ready line.
//   node .github/baseline/pr-ready.mjs --stage fix      pr-gate, then merge trunk in only for a reason below
//   node .github/baseline/pr-ready.mjs --stage merge    merge prep: merge trunk in only for a reason below
//   --base <ref>   trunk (default: PR_BASE, then origin/HEAD)     --no-fetch   skip `git fetch origin`
//
// Move reasons, from pstack autopilot-full: a conflict with trunk, a file both sides changed, or a trunk change to
// which checks run. Exit 0: ready. Exit 1: a gate or a check failed. Exit 3: merge trunk in first, then rerun.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { globToRegExp } from './pr-context.mjs'
import { git, repoRoot, resolveBase, mergeBase, changedFiles, dirtyFiles, conflicts } from './pr-git.mjs'
import { gate } from './pr-gate.mjs'

export const STAGES = ['code-ready', 'fix', 'merge']
export const REQUIRED_PASSES = ['deslop', 'no-comments']
export const CHECK_PATHS = ['.github/workflows/**', '.github/actions/**', '.github/pr-gate.json'].map(globToRegExp)
export const EXIT = { ready: 0, fail: 1, usage: 2, rebase: 3 }

// Pure: why this branch must merge trunk in, or [] when it can stay on its base.
export function rebaseReasons({ conflict, trunkFiles, branchFiles }) {
  const reasons = []
  if (conflict) reasons.push('trunk conflicts with this branch')
  const both = branchFiles.filter((f) => trunkFiles.includes(f))
  if (both.length) reasons.push(`trunk changed files this branch changes: ${both.slice(0, 5).join(', ')}${both.length > 5 ? ', ...' : ''}`)
  const checks = trunkFiles.filter((f) => CHECK_PATHS.some((re) => re.test(f)))
  if (checks.length) reasons.push(`trunk changed which checks run: ${checks.slice(0, 5).join(', ')}`)
  return reasons
}

export function parseArgs(argv) {
  const args = { stage: null, base: undefined, fetch: true, attest: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--stage' && argv[i + 1]) args.stage = argv[++i]
    else if (a === '--base' && argv[i + 1]) args.base = argv[++i]
    else if (a === '--attest' && argv[i + 1]) args.attest = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--no-fetch') args.fetch = false
    else throw new Error(`unknown argument ${a}`)
  }
  if (!STAGES.includes(args.stage)) throw new Error(`--stage is one of ${STAGES.join(', ')}`)
  return args
}

export function ready(argv, { cwd = process.cwd(), log = console.log, runGate = gate } = {}) {
  const args = parseArgs(argv)
  const root = repoRoot(cwd)
  if (args.stage === 'code-ready') {
    const missing = REQUIRED_PASSES.filter((p) => !args.attest.includes(p))
    if (missing.length) { log(`pr-ready: run ${missing.map((p) => `/${p}`).join(' and ')} on the diff, commit the result, then pass --attest ${REQUIRED_PASSES.join(',')}`); return EXIT.fail }
  }
  const base = resolveBase(root, args.base)
  if (!base) throw new Error('no trunk ref resolves; pass --base origin/<trunk>')
  if (args.fetch) {
    const [remote, ...rest] = base.split('/')
    if (rest.length) git(['fetch', '--quiet', remote, rest.join('/')], { cwd: root })
  }
  const dirty = dirtyFiles(root)
  if (dirty.length) { log(`pr-ready: commit or stash tracked edits first:\n${dirty.join('\n')}`); return EXIT.fail }
  const head = git(['rev-parse', 'HEAD'], { cwd: root })
  const trunk = git(['rev-parse', base], { cwd: root })
  const mb = mergeBase(root, base, 'HEAD')
  if (mb !== trunk && args.stage === 'code-ready') { log(`pr-ready: the code-ready head sits on current trunk. Run: git merge --no-edit ${base}`); return EXIT.rebase }
  if (mb !== trunk) {
    const trunkFiles = git(['diff', '--name-only', '--no-renames', mb, trunk], { cwd: root }).split('\n').filter(Boolean)
    const reasons = rebaseReasons({ conflict: conflicts(root, base), trunkFiles, branchFiles: changedFiles(root, base) })
    if (reasons.length) { log(`pr-ready: merge ${base} into this branch, then rerun:\n${reasons.map((r) => `- ${r}`).join('\n')}`); return EXIT.rebase }
    log('pr-ready: trunk moved, but nothing it changed reaches this branch; stay on the current base')
    if (args.stage === 'merge') log("pr-ready: when trunk changed code this patch calls or a dependency it uses, run the patch's checks on the merge result before merging")
  }
  if (args.stage !== 'merge' && runGate(['--base', base], { cwd: root, log }) !== 0) return EXIT.fail
  const upstream = git(['rev-parse', '--verify', '--quiet', '@{upstream}'], { cwd: root, allowFail: true })
  if (upstream !== head) log(`pr-ready: the remote branch is at ${upstream ? upstream.slice(0, 12) : 'nothing'}; push this head before you report it`)
  log(`head ${head}`)
  if (args.stage === 'code-ready') log(`- Code-ready: ${REQUIRED_PASSES.join(', ')}, \`pr-gate\` → pass at ${head.slice(0, 12)} on ${base} ${trunk.slice(0, 12)}`)
  return EXIT.ready
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = ready(process.argv.slice(2)) } catch (error) { console.error(`pr-ready: ${error.message}`); process.exitCode = EXIT.usage }
}
