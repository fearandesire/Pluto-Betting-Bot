#!/usr/bin/env node
// pr-gate: the repo's checks for the paths a branch touches, in one entry point. The pre-push hook and CI both call
// it, so a push that passes locally passes the same commands in CI (docs/pr-flow.md#3-run-the-local-gate).
//
//   node .github/baseline/pr-gate.mjs            touched-path steps against trunk; refuses uncommitted tracked edits
//   node .github/baseline/pr-gate.mjs --all      every step (CI on trunk, a shallow checkout, or a full re-run)
//   node .github/baseline/pr-gate.mjs --list     print the plan and run nothing
//   --base <ref>  trunk to diff against (default: PR_BASE, then origin/HEAD)
//
// Config: .github/pr-gate.json at the repo root.
//   { "steps": [ { "name": "lint", "run": "npm run lint", "paths": ["**/*.mjs"] }, { "name": "test", "run": "npm test" } ] }
// A step without `paths` always runs. A step with `paths` runs when a changed file matches one glob. Steps run in
// order and stop at the first failure. Each step sees PR_GATE_BASE and PR_GATE_CHANGED (a file listing changed paths).
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { globToRegExp } from './pr-context.mjs'
import { repoRoot, resolveBase, changedFiles, dirtyFiles } from './pr-git.mjs'

export const CONFIG = '.github/pr-gate.json'
export const EXIT = { pass: 0, fail: 1, usage: 2 }

export function parseConfig(text) {
  let config
  try { config = JSON.parse(text) } catch (error) { throw new Error(`${CONFIG} is not JSON: ${error.message}`) }
  const steps = config?.steps
  if (!Array.isArray(steps) || !steps.length) throw new Error(`${CONFIG} needs a non-empty "steps" array`)
  const names = new Set()
  return steps.map((s, i) => {
    if (typeof s?.name !== 'string' || !/^[\w:.-]+$/.test(s.name)) throw new Error(`${CONFIG} step ${i + 1} needs a "name" of letters, digits and : . _ -`)
    if (names.has(s.name)) throw new Error(`${CONFIG} has two steps named ${s.name}`)
    names.add(s.name)
    if (typeof s.run !== 'string' || !s.run.trim()) throw new Error(`${CONFIG} step ${s.name} needs a "run" command`)
    if (s.paths != null && (!Array.isArray(s.paths) || !s.paths.length || !s.paths.every((p) => typeof p === 'string'))) throw new Error(`${CONFIG} step ${s.name}: "paths" is a non-empty list of globs`)
    return { name: s.name, run: s.run, paths: s.paths?.map((g) => ({ glob: g, re: globToRegExp(g) })) ?? null }
  })
}

// changed: the branch's changed paths, or null to run every step.
export function plan(steps, changed) {
  return steps.map((s) => {
    if (!s.paths) return { ...s, runs: true, why: 'always' }
    if (changed == null) return { ...s, runs: true, why: 'all steps' }
    const hit = changed.find((f) => s.paths.some((p) => p.re.test(f)))
    return { ...s, runs: Boolean(hit), why: hit ? `touches ${hit}` : 'no matching path' }
  })
}

export function parseArgs(argv) {
  const args = { all: false, list: false, base: undefined }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--all') args.all = true
    else if (a === '--list') args.list = true
    else if (a === '--base' && argv[i + 1]) args.base = argv[++i]
    else throw new Error(`unknown argument ${a}; usage: pr-gate [--all] [--list] [--base <ref>]`)
  }
  return args
}

export function gate(argv, { cwd = process.cwd(), log = console.log, env = process.env } = {}) {
  const args = parseArgs(argv)
  const root = repoRoot(cwd)
  let text
  try { text = readFileSync(join(root, CONFIG), 'utf8') } catch { throw new Error(`no ${CONFIG}; add one with the repo's checks (docs/pr-flow.md#3-run-the-local-gate)`) }
  const steps = parseConfig(text)
  const base = args.all ? null : resolveBase(root, args.base ?? env.PR_BASE)
  const changed = base ? changedFiles(root, base) : null
  if (!args.all && !base) log('pr-gate: no trunk ref resolves (shallow checkout?); running every step')
  const planned = plan(steps, changed)
  for (const s of planned) log(`${s.runs ? 'run ' : 'skip'} ${s.name}: ${s.why}`)
  if (args.list) return EXIT.pass
  const dirty = dirtyFiles(root)
  if (dirty.length) { log(`pr-gate: commit or stash tracked edits first, so the gate checks the head you push:\n${dirty.join('\n')}`); return EXIT.fail }
  const dir = mkdtempSync(join(tmpdir(), 'pr-gate-'))
  try {
    const list = join(dir, 'changed.txt')
    writeFileSync(list, (changed ?? []).join('\n'))
    for (const s of planned.filter((p) => p.runs)) {
      const start = Date.now()
      const r = spawnSync(s.run, { cwd: root, shell: true, stdio: 'inherit', env: { ...env, PR_GATE_BASE: base ?? '', PR_GATE_CHANGED: list } })
      const secs = ((Date.now() - start) / 1000).toFixed(1)
      if (r.status !== 0) { log(`FAIL ${s.name} (${secs}s): ${s.run}`); return EXIT.fail }
      log(`ok   ${s.name} (${secs}s)`)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
  log('pr-gate: pass')
  return EXIT.pass
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = gate(process.argv.slice(2)) } catch (error) { console.error(`pr-gate: ${error.message}`); process.exitCode = EXIT.usage }
}
