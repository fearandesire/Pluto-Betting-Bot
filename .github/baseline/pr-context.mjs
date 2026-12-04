// charyon/repository-kit: baseline/pr-context.mjs (draft)
// Writes service buttons into a PR description, only for services this PR touches, and only between
//   <!-- kit:services:start --> and <!-- kit:services:end -->.
// Everything outside the markers is never modified. Running twice gives the same body (no update call).
// No markers (author deleted them) = no-op. Pure functions first; run() is the only part that calls the API.
// The sync inlines this file (minus `export`) into actions/github-script in .github/workflows/baseline.yml.

export const START = '<!-- kit:services:start -->'
export const END = '<!-- kit:services:end -->'
const HTTPS = /^https:\/\/[^\s"<>]+$/

// Glob subset: ** (any depth, incl. none), * (within a segment), ? , {a,b} (not nested). Matched against the full repo path.
// An unterminated or nested { throws, so resolveRules() stops the sync before a broken rule reaches a consumer.
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      i++
      if (glob[i + 1] === '/') { i++; re += '(?:.*/)?' } else re += '.*'
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '{') {
      const j = glob.indexOf('}', i)
      if (j === -1) throw new Error(`glob "${glob}": unterminated {`)
      if (glob.slice(i + 1, j).includes('{')) throw new Error(`glob "${glob}": nested { is not supported`)
      re += '(?:' + glob.slice(i + 1, j).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|') + ')'; i = j }
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + re + '$')
}

// catalog: parsed services.yml; override: repo-override `services:` array (the allowlist).
export function resolveRules(catalog, override = []) {
  const seen = new Set()
  return override.map((o) => {
    const base = catalog.services?.[o.id]
    if (!base) throw new Error(`unknown service "${o.id}"`)
    if (seen.has(o.id)) throw new Error(`service "${o.id}" listed twice`)
    seen.add(o.id)
    const r = { id: o.id, title: base.title, label: base.label,
      href: o.href ?? base.href, paths: o.paths ?? base.paths ?? [], labels: o.labels ?? base.labels ?? [], refs: o.refs ?? base.refs ?? null }
    if (!r.href) throw new Error(`service "${o.id}" needs href in the repo override`)
    if (o.id === 'linear' && !r.refs) throw new Error('service "linear" needs refs in the repo override')
    for (const g of r.paths) { try { globToRegExp(g) } catch (err) { throw new Error(`service "${o.id}" paths: ${err.message}`) } }
    if (r.refs) { try { new RegExp(`\\b(?:${r.refs})\\b`, 'i') } catch (err) { throw new Error(`service "${o.id}" refs is not a valid regular expression: ${err.message}`) } }
    if (r.href.includes('{ref}') && !r.refs) throw new Error(`service "${o.id}" uses {ref} without refs`)
    if (!r.paths.length && !r.labels.length && !r.refs) throw new Error(`service "${o.id}" has no trigger (paths, labels or refs)`)
    return r
  })
}

// pr: { repo, number, headSha, headRef, labels: [names], files: [{filename, previous_filename?}] }
export function selectServices(rules, pr) {
  const paths = pr.files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean))
  const out = []
  for (const r of rules) {
    const why = []
    const res = r.paths.map(globToRegExp)
    const hit = paths.find((p) => res.some((re) => re.test(p)))
    if (hit) why.push(`path ${hit}`)
    const lab = r.labels.find((l) => pr.labels.includes(l))
    if (lab) why.push(`label ${lab}`)
    let ref = null
    if (r.refs) {
      // The head branch only: PR titles carry no issue key (docs/pr-bodies.md#titles).
      const re = new RegExp(`\\b(?:${r.refs})\\b`, 'i')
      const m = re.exec(pr.headRef ?? '')
      if (m) { ref = m[0].toUpperCase(); why.push(`ref ${ref}`) }
    }
    if (!why.length) continue
    if (r.href.includes('{ref}') && !ref) continue        // link needs a ref this PR does not have
    const href = r.href.replaceAll('{repo}', pr.repo).replaceAll('{pr}', String(pr.number))
      .replaceAll('{head_sha}', pr.headSha ?? '').replaceAll('{head_ref}', encodeURIComponent(pr.headRef ?? '')).replaceAll('{ref}', ref ?? '')
    if (!HTTPS.test(href)) throw new Error(`service "${r.id}" href is not https after substitution: ${href}`)
    out.push({ ...r, href, why })
  }
  return out
}

const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
export function renderButtons(selected, assetsBase) {
  return selected.map((s) =>
    `<a href="${attr(s.href)}"><picture><source media="(prefers-color-scheme: dark)" srcset="${assetsBase}/buttons/${s.id}-dark.svg">` +
    `<img src="${assetsBase}/buttons/${s.id}-light.svg" alt="${attr(`${s.label} (${s.title})`)}" height="20" align="absmiddle"></picture></a>`).join('&nbsp;')
}

// Replace only what sits between the markers. Keeps the body's line ending style.
export function applyBlock(body, inner) {
  if (typeof body !== 'string') return { changed: false, body, reason: 'empty body' }
  const s = body.indexOf(START), e = body.indexOf(END)
  if (s < 0 || e < 0) return { changed: false, body, reason: 'no kit:services markers (author removed them)' }
  if (e < s || body.indexOf(START, s + 1) >= 0 || body.indexOf(END, e + 1) >= 0) return { changed: false, body, reason: 'markers out of order or repeated' }
  const nl = body.includes('\r\n') ? '\r\n' : '\n'
  const next = body.slice(0, s + START.length) + nl + (inner ? inner + nl : '') + body.slice(e)
  return { changed: next !== body, body: next, reason: next !== body ? 'updated' : 'already current' }
}

// config: { assetsBase, rules } (rules already resolved by the sync and embedded in the workflow)
export async function run({ github, context, core, config }) {
  const { owner, repo } = context.repo
  const number = context.payload.pull_request.number
  const files = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number: number, per_page: 100 })
  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number })   // fresh body, not the event copy
  const selected = selectServices(config.rules, {
    repo: `${owner}/${repo}`, number, headSha: pr.head.sha, headRef: pr.head.ref,
    labels: pr.labels.map((l) => l.name), files })
  const result = applyBlock(pr.body, renderButtons(selected, config.assetsBase))
  core.info(`services: ${selected.map((s) => `${s.id} (${s.why.join(', ')})`).join('; ') || 'none'}; body: ${result.reason}`)
  if (!result.changed) return result
  try {
    await github.rest.pulls.update({ owner, repo, pull_number: number, body: result.body })
  } catch (err) {
    if (err.status === 403) { core.notice('kit:services: no write access to this PR (fork?); buttons not updated'); return { ...result, changed: false, reason: 'forbidden' } }
    throw err
  }
  return result
}

// For the sync: the github-script body that runs this file with the repo's resolved config.
export function inlineForGithubScript(source) {
  const body = source.slice(0, source.indexOf('// For the sync:')).replace(/^export (?=const|function|async function)/gm, '')
  return body + 'return await run({ github, context, core, config: JSON.parse(process.env.KIT_SERVICES) })\n'
}
