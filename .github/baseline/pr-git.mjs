// Git helpers for the local PR scripts (pr-gate, pr-meta, pr-ready, pr-verdict). docs/pr-flow.md names when each runs.
// Every call goes through execFileSync with an argument array, so no value is ever parsed by a shell.
import { execFileSync } from 'node:child_process'

export function git(args, { cwd = process.cwd(), input, allowFail = false, raw = false } = {}) {
  try {
    const out = execFileSync('git', args, { cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    return raw ? out : out.trimEnd()
  } catch (error) {
    if (allowFail) return null
    throw new Error(`git ${args.join(' ')} failed: ${String(error.stderr ?? error.message).trim()}`)
  }
}

export const repoRoot = (cwd) => git(['rev-parse', '--show-toplevel'], { cwd })

// The trunk a PR lands on: --base, then PR_BASE, then origin/HEAD. Null when none resolves (a shallow CI checkout).
export function resolveBase(cwd, explicit = process.env.PR_BASE) {
  if (explicit) return git(['rev-parse', '--verify', '--quiet', `${explicit}^{commit}`], { cwd, allowFail: true }) ? explicit : null
  const head = git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd, allowFail: true })
  return head || null
}

export const mergeBase = (cwd, a, b) => git(['merge-base', a, b], { cwd, allowFail: true })

// Paths the branch changes against its merge base with trunk.
export function changedFiles(cwd, base, head = 'HEAD') {
  const mb = mergeBase(cwd, base, head)
  if (!mb) return null
  return git(['diff', '--name-only', '--no-renames', mb, head], { cwd }).split('\n').filter(Boolean)
}

// Tracked edits not in a commit. The gate and the verdict cover the committed head, so these must be empty.
export const dirtyFiles = (cwd) => git(['status', '--porcelain', '--untracked-files=no'], { cwd }).split('\n').filter(Boolean)

// One id for the whole patch a branch carries over trunk: equal ids mean the same change on a new base. --verbatim
// keeps whitespace, so a change to the spaces inside a string or an indent-sensitive file still reads as a new patch.
export function patchId(cwd, base, sha) {
  const mb = mergeBase(cwd, base, sha)
  if (!mb) return null
  const diff = git(['diff', '--binary', mb, sha], { cwd, raw: true })
  if (!diff) return 'empty'
  return git(['patch-id', '--verbatim'], { cwd, input: diff, allowFail: true })?.split(' ')[0] || null
}

// True when HEAD and base cannot merge cleanly. git merge-tree exits 1 on a conflict and writes nothing to the index.
export function conflicts(cwd, base, head = 'HEAD') {
  try {
    execFileSync('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', base, head], { cwd, stdio: 'pipe' })
    return false
  } catch (error) {
    if (error.status === 1) return true
    throw new Error(`git merge-tree failed: ${String(error.stderr ?? error.message).trim()}`)
  }
}
