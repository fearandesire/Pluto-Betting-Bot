#!/usr/bin/env node
// PreToolUse guard: runs the baseline pr-title and pr-body checks on a PR's title and body before the call that
// opens or edits the PR, and denies the call with the problems if they would fail CI. Covers `gh pr create|edit`,
// `gh api .../pulls[/N]` with -f/-F/--input fields, and GitHub MCP create/update_pull_request tools.
// Uses the kit modules in .github/baseline (the same code CI inlines). Offline, no installs.
// Fails open: anything it cannot read (dynamic $VARS, missing files, no kit modules) is allowed through.
// Off switch: delete this hook's entry from .claude/settings.json.
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const allow = () => process.exit(0)

let input
try { input = JSON.parse(readFileSync(0, 'utf8')) } catch { allow() }
const tool = input.tool_name ?? ''
const ti = input.tool_input ?? {}
const cwd = input.cwd || process.cwd()

let pr = null
if (tool === 'Bash') {
  const cmd = String(ti.command ?? '')
  if (!/\bgh\b/.test(cmd) || !/\bpr\s+(create|edit)\b|\/pulls\b/.test(cmd)) allow()
  pr = fromBash(cmd, cwd)
} else if (/create_pull_request$|update_pull_request$/.test(tool)) {
  pr = {
    create: /create_pull_request$/.test(tool),
    title: typeof ti.title === 'string' ? ti.title : null,
    body: typeof ti.body === 'string' ? ti.body : null,
    base: typeof ti.base === 'string' ? ti.base : null,
  }
}
if (!pr || (pr.title == null && pr.body == null)) allow()

const root = git(['rev-parse', '--show-toplevel'], cwd) ?? input.cwd
const kit = join(root ?? '.', '.github/baseline')
if (!existsSync(join(kit, 'pr-body.mjs'))) allow()
const load = (f) => import(pathToFileURL(join(kit, f)).href)
const [{ checkBody, report: bodyReport }, { checkMedia, report: mediaReport }, { checkTitleShape }] =
  await Promise.all([load('pr-body.mjs'), load('pr-media.mjs'), load('pr-meta.mjs')])

const problems = []
if (pr.title != null) {
  const shape = checkTitleShape(pr.title)
  // commitlint's subject-case rule (CI) also rejects a Capitalised first word; the offline shape check does not.
  const subject = /^[^:]+:\s*(.*)$/.exec(pr.title)?.[1] ?? ''
  if (/^[A-Z][a-z]/.test(subject)) shape.push('the subject must not start with a capital letter (commitlint subject-case)')
  if (shape.length) problems.push(`PR title "${pr.title}": ${shape.join('; ')}.`)
}

const files = pr.create ? changed(root, pr.base) : null
if (pr.body != null) {
  let bodyProblems
  if (files?.length) bodyProblems = checkBody(pr.body, files)
  else {
    // File list unknown: report only what fails under both the code rules and the lighter docs-only rules.
    const docs = new Set(checkBody(pr.body, ['README.md']))
    bodyProblems = checkBody(pr.body, ['(unknown)']).filter((p) => docs.has(p))
  }
  if (bodyProblems.length) problems.push(bodyReport(bodyProblems))
  const media = checkMedia(pr.body)
  if (media.length) problems.push(mediaReport(media))
  if (pr.create && files?.length && !pr.labels) problems.push(...(await docsImpact(root, pr, files)))
}

if (!problems.length) allow()
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason:
      `This PR would fail the baseline checks in CI. Fix the title/body and retry (local check: node .github/baseline/pr-meta.mjs --offline --title "..." --body-file <file>).\n\n${problems.join('\n\n')}`,
  },
}))
process.exit(0)

function git(args, dir) {
  try { return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
}

function baseRef(dir, base) {
  const ref = base ? `origin/${base}` : git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], dir)
  return ref && git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir) ? ref : null
}

function changed(dir, base) {
  const ref = dir && baseRef(dir, base)
  const mb = ref && git(['merge-base', ref, 'HEAD'], dir)
  const out = mb && git(['diff', '--name-only', '--no-renames', mb, 'HEAD'], dir)
  return out ? out.split('\n').filter(Boolean) : null
}

// Repos with .github/scripts/docs-impact.mjs: the Docs impact check reads a declaration from the PR body.
async function docsImpact(dir, pr, files) {
  const script = join(dir, '.github/scripts/docs-impact.mjs')
  const mapFile = join(dir, 'docs/docs-impact.yml')
  if (!existsSync(script) || !existsSync(mapFile)) return []
  try {
    const { evaluateDocsImpact, parseMappingYaml } = await import(pathToFileURL(script).href)
    const mb = git(['merge-base', baseRef(dir, pr.base), 'HEAD'], dir)
    const changedFiles = files.map((filename) => ({
      filename,
      patch: (git(['diff', mb, 'HEAD', '--', filename], dir) ?? '').replace(/^[\s\S]*?(?=^@@)/m, ''),
    }))
    const r = evaluateDocsImpact({ changedFiles, prTitle: pr.title ?? '', prBody: pr.body, labels: [], mapping: parseMappingYaml(readFileSync(mapFile, 'utf8')) })
    return r.ok ? [] : [`Docs impact (.github/scripts/docs-impact.mjs) would fail:\n${r.markdown.trim()}`]
  } catch { return [] }
}

// ---- Bash parsing -------------------------------------------------------------------------------------------------

function fromBash(raw, dir) {
  // Heredocs: `"$(cat <<'EOF' ... EOF\n)"` become sentinels; a bare `<<EOF` feeds stdin (for `--body-file -`).
  const docs = []
  let stdin = null
  let cmd = raw.replace(/"?\$\(\s*cat\s+<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*\n?\s*\)"?/g, (_, _q, _t, text) => {
    docs.push(text)
    return ` \u0001${docs.length - 1}\u0001 `
  })
  cmd = cmd.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g, (_, _q, _t, text) => { stdin = text; return '' })

  const segments = tokenize(cmd)
  if (!segments) return null
  for (const toks of segments) {
    const i = toks.findIndex((t) => t.v === 'gh')
    if (i < 0) continue
    const args = toks.slice(i + 1).map((t) => {
      const m = /^\u0001(\d+)\u0001$/.exec(t.v.trim())
      return m ? { v: docs[+m[1]], dyn: false } : t
    })
    // Keep scanning past reads (`gh api .../pulls/N --jq`): a later segment may be the write.
    const found = args[0]?.v === 'pr' && ['create', 'edit'].includes(args[1]?.v)
      ? ghPr(args.slice(2), args[1].v === 'create', dir, stdin)
      : args[0]?.v === 'api' ? ghApi(args.slice(1), dir, stdin) : null
    if (found) return found
  }
  return null
}

function readFile(p, dir, stdin) {
  if (p === '-') return stdin
  const f = isAbsolute(p) ? p : resolve(dir, p)
  try { return readFileSync(f, 'utf8') } catch { return null }
}

function val(t) { return t && !t.dyn ? t.v : null }

function ghPr(args, create, dir, stdin) {
  const out = { create, title: null, body: null, base: null, labels: false }
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].v.startsWith('--') && args[i].v.includes('=') ? args[i].v.split(/=(.*)/s) : [args[i].v, undefined]
    const next = () => (inline !== undefined ? (args[i].dyn ? null : inline) : val(args[++i]))
    if (flag === '--title' || flag === '-t') out.title = next()
    else if (flag === '--body' || flag === '-b') out.body = next()
    else if (flag === '--body-file' || flag === '-F') { const p = next(); out.body = p == null ? null : readFile(p, dir, stdin) }
    else if (flag === '--base' || flag === '-B') out.base = next()
    else if (flag === '--label' || flag === '-l' || flag === '--add-label') { out.labels = true; next() }
    else if (flag === '--fill' || flag === '--fill-first' || flag === '--fill-verbose' || flag === '--template' || flag === '-T') return null
  }
  return out
}

function ghApi(args, dir, stdin) {
  let path = null
  let method = null
  const fields = {}
  let inputFile = null
  for (let i = 0; i < args.length; i++) {
    const a = args[i].v
    if (a === '-X' || a === '--method') method = val(args[++i])?.toUpperCase()
    else if (/^-X[A-Z]+$/.test(a)) method = a.slice(2)
    else if (['-f', '--raw-field', '-F', '--field'].includes(a)) {
      const t = args[++i]
      if (!t) break
      const m = /^([^=]+)=([\s\S]*)$/.exec(t.v)
      if (!m) continue
      let v = t.dyn ? null : m[2]
      if (v != null && (a === '-F' || a === '--field') && v.startsWith('@')) v = readFile(v.slice(1), dir, stdin)
      fields[m[1]] = v
    } else if (a === '--input') inputFile = val(args[++i])
    else if (['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview'].includes(a)) i++
    else if (!a.startsWith('-') && path == null) path = args[i].dyn ? null : a
  }
  const m = path && /^\/?repos\/[^/]+\/[^/]+\/pulls(\/\d+)?\/?$/.exec(path)
  if (!m) return null
  if (inputFile) {
    try { Object.assign(fields, JSON.parse(readFile(inputFile, dir, stdin) ?? '')) } catch { return null }
  }
  const create = !m[1]
  if (create && method && method !== 'POST') return null
  if (!create && method !== 'PATCH') return null
  const str = (k) => (typeof fields[k] === 'string' ? fields[k] : null)
  return { create, title: str('title'), body: str('body'), base: str('base'), labels: false }
}

// Minimal POSIX-ish tokenizer: quotes, escapes, and ;, &&, ||, | as separators. `dyn` marks a token whose value
// depends on an expansion we do not evaluate ($VAR, $(...), backticks), so its value is not trusted.
function tokenize(s) {
  const segments = [[]]
  let cur = null
  const push = () => { if (cur) segments.at(-1).push(cur); cur = null }
  const add = (c, dyn = false) => { cur ??= { v: '', dyn: false }; cur.v += c; if (dyn) cur.dyn = true }
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "'") {
      const j = s.indexOf("'", i + 1)
      if (j < 0) return null
      add(s.slice(i + 1, j)); i = j
    } else if (c === '"') {
      let j = i + 1
      cur ??= { v: '', dyn: false }
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && '"\\$`\n'.includes(s[j + 1])) { if (s[j + 1] !== '\n') add(s[j + 1]); j++ }
        else add(s[j], s[j] === '$' || s[j] === '`')
      }
      if (j >= s.length) return null
      i = j
    } else if (c === '\\') { if (s[i + 1] !== '\n') add(s[i + 1] ?? ''); i++ }
    else if (/\s/.test(c)) { push(); if (c === '\n') segments.push([]) }
    else if (c === ';' || c === '|' || c === '&') { push(); segments.push([]); if (s[i + 1] === c) i++ }
    else add(c, c === '$' || c === '`')
  }
  push()
  return segments.filter((x) => x.length)
}
