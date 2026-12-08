#!/usr/bin/env node
// pr-meta: the pr-title, pr-body and pr-media checks from baseline.yml, run on a title and body file before
// `gh pr create` or `gh pr edit` (docs/pr-flow.md#4-open-early-and-ready). The body and media rules are the same
// modules CI inlines; the title runs the kit's commitlint config with the packages CI pins.
//
//   node .github/baseline/pr-meta.mjs --title "fix(auth): keep the session cookie" --body-file .pr/body.md
//   --base <ref>   trunk for the changed-file list (default: PR_BASE, then origin/HEAD)
//   --offline      check the title shape locally instead of installing commitlint
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { checkBody, report as bodyReport } from './pr-body.mjs'
import { checkMedia, report as mediaReport } from './pr-media.mjs'
import { repoRoot, resolveBase, changedFiles } from './pr-git.mjs'

// The versions the pr-title job installs. test/pr-scripts.test.mjs holds them equal to package.json.
export const COMMITLINT = ['@commitlint/cli@21.2.2', '@commitlint/config-conventional@21.2.2']
const HERE = dirname(fileURLToPath(import.meta.url))

// The kit keeps the config in release/; a consumer gets a copy beside this file.
export function commitlintConfig(here = HERE) {
  for (const p of [join(here, 'commitlint.config.mjs'), join(here, '../release/commitlint.config.mjs')]) if (existsSync(p)) return p
  throw new Error('no commitlint.config.mjs beside pr-meta.mjs or in ../release/')
}

// The offline subset of the title rule: type(scope): subject, 72 characters at most, no trailing period.
export const TITLE = /^(feat|fix|perf|refactor|docs|test|build|ci|chore|style|revert)(\([a-z0-9][\w./-]*\))?!?: \S.*[^.\s]$/
export function checkTitleShape(title) {
  const problems = []
  if (!TITLE.test(title)) problems.push('the title must read type(scope): subject, with a conventional type and no trailing period')
  if (title.length > 72) problems.push(`the title is ${title.length} characters; the limit is 72`)
  return problems
}

const failure = (r) => (r.error?.message ?? String(r.stderr ?? '').trim().split('\n').at(-1)) || `exit ${r.status}`

function commitlint(title, log) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-meta-'))
  try {
    const cfg = join(dir, 'commitlint.config.mjs')
    writeFileSync(cfg, readFileSync(commitlintConfig(), 'utf8'))
    writeFileSync(join(dir, 'package.json'), '{"private":true}\n')   // npm installs into this folder, not a parent
    // npm is npm.cmd on Windows, which Node starts only through a shell; every argument here is a constant.
    const install = spawnSync('npm', ['install', '--no-save', '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error', ...COMMITLINT], { cwd: dir, encoding: 'utf8', shell: process.platform === 'win32' })
    if (install.status !== 0) { log(`pr-meta: could not install commitlint (${failure(install)}); rerun with --offline`); return false }
    const r = spawnSync(process.execPath, [join(dir, 'node_modules/@commitlint/cli/cli.js'), '--config', cfg], { cwd: dir, input: `${title}\n`, encoding: 'utf8' })
    if (r.status !== 0) log(r.error ? `pr-meta: could not run commitlint (${failure(r)}); rerun with --offline` : r.stdout.trim())
    return r.status === 0
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function parseArgs(argv) {
  const args = { offline: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--offline') args.offline = true
    else if (['--title', '--body-file', '--base'].includes(a) && argv[i + 1] != null) args[a.slice(2)] = argv[++i]
    else throw new Error(`unknown argument ${a}`)
  }
  if (args.title == null || args['body-file'] == null) throw new Error('usage: pr-meta --title "<title>" --body-file <path> [--base <ref>] [--offline]')
  return args
}

export function meta(argv, { cwd = process.cwd(), log = console.log } = {}) {
  const args = parseArgs(argv)
  const body = readFileSync(resolve(cwd, args['body-file']), 'utf8')
  const root = repoRoot(cwd)
  const base = resolveBase(root, args.base)
  const files = base ? changedFiles(root, base) ?? [] : []
  if (!base) log('pr-meta: no trunk ref resolves; checking the body as if the PR changed code')
  let ok = true
  const shape = checkTitleShape(args.title)
  if (shape.length) { ok = false; log(`PR title: ${shape.join('; ')}.`) }
  else if (!args.offline && !commitlint(args.title, log)) ok = false
  else log('PR title: ok.')
  const bodyProblems = checkBody(body, files.length ? files : ['(unknown)'])   // no file list: hold the body to the code rules
  log(bodyReport(bodyProblems))
  const media = checkMedia(body)
  if (media.length) log(mediaReport(media))
  return ok && !bodyProblems.length && !media.length ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = meta(process.argv.slice(2)) } catch (error) { console.error(`pr-meta: ${error.message}`); process.exitCode = 2 }
}
