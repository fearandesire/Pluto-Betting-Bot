// PR body shape (docs/pr-bodies.md#sections). Agents open PRs through the API with their own body, so the template
// alone never reaches them; this check holds every body to the template's sections, its length cap, the verdict line
// format and the screenshot layout. Pure functions plus run(); the sync inlines this file into baseline.yml like
// pr-media.mjs, and baseline/pr-meta.mjs imports it so a local check and CI give the same answer.
export const DOCS_URL = 'https://github.com/charyon/repository-kit/blob/main/docs/pr-bodies.md'
export const DECOR_HOSTS = ['img.shields.io', 'capy.ai', 'pr-comments-assets.blacksmith.sh']   // the footers pr-media allows

// The pstack shape (docs/pr-flow.md#4-open-early-and-ready): these headings, in this order, empty ones dropped.
export const SECTIONS = ['Why', 'What changed', 'Scope', 'Tradeoffs', 'Blast Radius', 'Verification']
export const TRAILING = ['Screenshots', 'Docs']   // optional, after Verification
export const MAX_LINES = 39                      // "a one-minute briefing under 40 lines"; the shots group does not count
const REQUIRED_CODE = ['Why', 'What changed', 'Blast Radius', 'Verification']
const REQUIRED_DOCS = ['Why', 'Verification']
const RENAMED = {
  'summary': 'Why', 'outcome': 'Why', 'outcome (required)': 'Why', 'motivation': 'Why', 'context': 'Why', 'problem': 'Why',
  'what': 'What changed', 'changes': 'What changed', 'guided tour': 'What changed', 'tour': 'What changed',
  'trade-offs': 'Tradeoffs', 'tradeoff': 'Tradeoffs', 'alternatives': 'Tradeoffs',
  'risk': 'Blast Radius', 'risks': 'Blast Radius', 'impact': 'Blast Radius',
  'verified': 'Verification', 'validation': 'Verification', 'validation (required)': 'Verification', 'testing': 'Verification',
  'test plan': 'Verification', 'test run': 'Verification', 'tests': 'Verification', 'checklist': 'Verification',
  'docs impact': 'Docs', 'screenshots (required for visual changes)': 'Screenshots',
}

// The verifier record (docs/pr-flow.md#verify-record). One line under ## Verification, written by baseline/pr-verdict.mjs:
//   - Verdict: PASS at 1a2b3c4 · full swarm · lanes: gates, live, diff · trail: https://...
export const VERDICTS = ['PASS', 'PASS+NOTES', 'FAIL']
export const VERIFY_KINDS = ['full swarm', 'single verifier', 'wording-only']
export const SWARM_LANES = ['gates', 'live', 'diff']
const VERDICT_LINE = /^[ \t]*[-*][ \t]+Verdict:/

export function parseVerdict(line) {
  const parts = line.replace(VERDICT_LINE, '').trim().split(/\s+·\s+/)
  const m = /^(PASS\+NOTES|PASS|FAIL) at ([0-9a-f]{7,40})$/.exec(parts[0] ?? '')
  if (!m) return { error: 'starts with PASS, PASS+NOTES or FAIL, then "at <head sha>"' }
  const [, verdict, sha] = m
  const kind = parts[1]
  if (!VERIFY_KINDS.includes(kind)) return { error: `names its kind (${VERIFY_KINDS.join(', ')}) after the SHA` }
  const fields = {}
  for (const p of parts.slice(2)) {
    const f = /^(lanes|trail): (.+)$/.exec(p)
    if (!f || fields[f[1]] != null) return { error: `has "${p}"; after the kind come "lanes: ..." and "trail: ...", once each` }
    fields[f[1]] = f[2].trim()
  }
  const lanes = fields.lanes ? fields.lanes.split(/\s*,\s*/).filter(Boolean) : []
  if (kind === 'wording-only' && lanes.length) return { error: 'is wording-only, which runs no verifier lanes' }
  if (kind === 'single verifier' && !lanes.length) return { error: 'names the single verifier\'s lanes' }
  if (kind === 'full swarm' && verdict !== 'FAIL') {
    const missing = SWARM_LANES.filter((l) => !lanes.includes(l))
    if (missing.length) return { error: `is a passing full swarm without the ${missing.join(', ')} lane(s)` }
  }
  return { verdict, sha, kind, lanes, trail: fields.trail ?? null }
}

export function verdictLines(body) {
  return withoutCode(visible(body)).split('\n').filter((l) => VERDICT_LINE.test(l))
}

const DOC_FILE = /(^|\/)docs?\/|\.(md|mdx|markdown|rst|txt)$/i

const visible = (body) => String(body ?? '').replace(/\r\n?/g, '\n')
  .replace(/<!-- kit:services:start -->[\s\S]*?<!-- kit:services:end -->/g, '')
  .replace(/<!--[\s\S]*?(-->|$)/g, '')
const withoutCode = (text) => text
  .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
  .replace(/`[^`\n]*`/g, '')

export function headings(body) {
  const out = []
  for (const line of withoutCode(visible(body)).split('\n')) {
    const m = /^ {0,3}#{1,2}[ \t]+(.+?)[ \t#]*$/.exec(line)
    if (m) out.push(m[1].trim())
  }
  return out
}

const SHOTS = /<details\b[^>]*\bname\s*=\s*["']?shots["']?[^>]*>[\s\S]*?<\/details>/gi

export function imagesOutsideShots(body) {
  const text = withoutCode(visible(body)).replace(SHOTS, '')
  const urls = [
    ...[...text.matchAll(/<(?:img|video|source)\b[^>]*?\bsrc\s*=\s*["']?([^"'\s>]+)/gi)].map((m) => m[1]),
    ...[...text.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)].map((m) => m[1]),
  ]
  const host = (u) => { try { return new URL(u).host.toLowerCase() } catch { return '' } }
  return [...new Set(urls)].filter((u) => !DECOR_HOSTS.includes(host(u)))
}

// The previous Summary / Guided Tour / Verified / Risk shape. Bodies that open with ## Summary still pass until every
// enrolled repo has merged the baseline-v4 sync (docs/pr-bodies.md#legacy-shape); then this function goes.
const LEGACY_CORE = ['Summary', 'Guided Tour', 'Verified', 'Risk']
const LEGACY_OPTIONAL = ['Screenshots', 'Docs']
const LEGACY_RENAMED = {
  'tour': 'Guided Tour', 'what': 'Summary', 'what changed': 'Summary', 'why': 'Summary', 'outcome': 'Summary',
  'outcome (required)': 'Summary', 'validation': 'Verified', 'validation (required)': 'Verified', 'verification': 'Verified',
  'test run': 'Verified', 'blast radius': 'Risk', 'docs impact': 'Docs', 'checklist': 'Verified',
  'screenshots (required for visual changes)': 'Screenshots',
}

function firstLine(body) { return visible(body).split('\n').map((l) => l.trim()).find(Boolean) }

// files: the PR's changed paths. A PR whose files are all documentation needs only Why and Verification.
export function checkBody(body, files = []) {
  const first = firstLine(body)
  if (first == null) return [`the body is empty; fill the template: ${REQUIRED_CODE.map((h) => `## ${h}`).join(', ')}`]
  if (/^##[ \t]+Summary$/i.test(first)) return checkLegacyBody(body, files)
  const problems = []
  const opensWrong = !/^##[ \t]+Why$/i.test(first)
  if (opensWrong) problems.push(`the body must open with ## Why (after the kit:services markers); it opens with "${first.slice(0, 80)}"`)
  const docsOnly = files.length > 0 && files.every((f) => DOC_FILE.test(f))
  const required = docsOnly ? REQUIRED_DOCS : REQUIRED_CODE
  const known = [...SECTIONS, ...TRAILING]
  const canon = (h) => known.find((c) => c.toLowerCase() === h.toLowerCase())
  const found = headings(body)
  const core = found.map(canon).filter((h) => SECTIONS.includes(h))
  for (const h of SECTIONS) if (core.filter((c) => c === h).length > 1) problems.push(`## ${h} appears more than once`)
  for (const h of required) if (!core.includes(h) && !(h === 'Why' && opensWrong)) problems.push(`missing ## ${h}`)
  const seen = [...new Set(core)]
  const order = SECTIONS.filter((h) => seen.includes(h))
  if (seen.join() !== order.join()) problems.push(`sections are out of order (${seen.map((h) => `## ${h}`).join(', ')}); the order is ${SECTIONS.map((h) => `## ${h}`).join(', ')}`)
  const lastCore = found.map(canon).lastIndexOf(order.at(-1))
  found.forEach((h, i) => {
    const c = canon(h)
    if (c && TRAILING.includes(c) && i < lastCore) problems.push(`## ${c} goes after ## ${order.at(-1)}`)
    if (c) return
    const renamed = RENAMED[h.toLowerCase()]
    if (renamed) problems.push(`## ${h} is not a template heading; use ## ${renamed}`)
    else if (i < lastCore) problems.push(`## ${h} sits between the template sections; move it after ## ${order.at(-1)}`)
  })
  const lines = briefingLines(body)
  if (lines > MAX_LINES) problems.push(`the body is ${lines} lines; keep it under ${MAX_LINES + 1} and link logs, tables and swarm output instead of pasting them`)
  for (const line of verdictLines(body)) {
    const v = parseVerdict(line)
    if (v.error) problems.push(`the verdict line "${line.trim().slice(0, 80)}" ${v.error}`)
  }
  const loose = imagesOutsideShots(body)
  if (loose.length) problems.push(`${loose.length} image(s) sit outside a <details name="shots"> group: ${loose.join(', ')}`)
  return problems
}

// Non-blank lines a reviewer reads: comments, the services block and the screenshot group do not count.
export function briefingLines(body) {
  return visible(body).replace(SHOTS, '').split('\n').filter((l) => l.trim()).length
}

function checkLegacyBody(body, files) {
  const first = firstLine(body)
  const problems = []
  const opensWrong = !/^##[ \t]+Summary$/i.test(first)
  if (opensWrong) problems.push(`the body must open with ## Summary (after the kit:services markers); it opens with "${first.slice(0, 80)}"`)
  const docsOnly = files.length > 0 && files.every((f) => DOC_FILE.test(f))
  const required = docsOnly ? ['Summary', 'Verified'] : ['Summary', ...(files.length > 1 ? ['Guided Tour'] : []), 'Verified', 'Risk']
  const canon = (h) => [...LEGACY_CORE, ...LEGACY_OPTIONAL].find((c) => c.toLowerCase() === h.toLowerCase())
  const found = headings(body)
  const core = found.map(canon).filter((h) => LEGACY_CORE.includes(h))
  for (const h of LEGACY_CORE) if (core.filter((c) => c === h).length > 1) problems.push(`## ${h} appears more than once`)
  for (const h of required) if (!core.includes(h) && !(h === 'Summary' && opensWrong)) problems.push(`missing ## ${h}${h === 'Guided Tour' ? ' (required when the PR changes more than one file)' : ''}`)
  const order = LEGACY_CORE.filter((h) => core.includes(h))
  const seen = [...new Set(core)]
  if (seen.join() !== order.join()) problems.push(`sections are out of order (${seen.map((h) => `## ${h}`).join(', ')}); the order is ${LEGACY_CORE.map((h) => `## ${h}`).join(', ')}`)
  const lastCore = order.length ? found.map(canon).lastIndexOf(order.at(-1)) : -1
  found.forEach((h, i) => {
    if (canon(h)) return
    const renamed = LEGACY_RENAMED[h.toLowerCase()]
    if (renamed) problems.push(`## ${h} is not a template heading; use ## ${renamed}`)
    else if (i < lastCore) problems.push(`## ${h} sits between the template sections; move it into the Evidence or Scope toggle, or after ## ${order.at(-1)}`)
  })
  const loose = imagesOutsideShots(body)
  if (loose.length) problems.push(`${loose.length} image(s) sit outside a <details name="shots"> group: ${loose.join(', ')}`)
  return problems
}

export function report(problems) {
  if (!problems.length) return 'PR body: matches the template.'
  return [`PR body: ${problems.length} problem(s) with the template shape.`, ...problems.map((p) => `- ${p}.`),
    `Sections, order and the screenshot layout: ${DOCS_URL}`, 'Edit the PR body; this check re-runs on the edit.'].join('\n')
}

export async function run({ github, context, core }) {
  const pr = context.payload.pull_request
  if (pr.user?.type === 'Bot') { core.info('PR body: bot-authored PR, skipped'); return [] }
  const { owner, repo } = context.repo
  const files = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number: pr.number, per_page: 100 })
  const problems = checkBody(pr.body, files.map((f) => f.filename))
  if (problems.length) core.setFailed(report(problems))
  else core.info(report(problems))
  return problems
}

// For the sync: the github-script body that runs this file.
export function inlineBodyForGithubScript(source) {
  const body = source.slice(0, source.indexOf('// For the sync:')).replace(/^export (?=const|function|async function)/gm, '')
  return body + 'return await run({ github, context, core })\n'
}
