// Media hosting for PR bodies (docs/pr-bodies.md#screenshots). Images, videos and GIFs load from the R2 agent-media bucket.
// Private-repo links (blob/...?raw=true, raw.githubusercontent, user-attachments) show as empty squares in the
// GitHub mobile app, and other hosts drift. Pure functions plus run(); the sync inlines this file into baseline.yml.
export const VIDEO_HOSTS = ['pub-d2ec45ebfe5f4142847cc16da3ae409b.r2.dev']
export const IMAGE_HOSTS = [...VIDEO_HOSTS, 'i.ibb.co']   // i.ibb.co: older PR bodies still pass when edited; upload new images to R2
// Badges and platform footers, not evidence. The PR tooling appends them after the body, outside the diff, so the
// author cannot remove them: the kit badge block on capy.ai and the proof image on pr-comments-assets.blacksmith.sh.
export const DECOR_HOSTS = ['img.shields.io', 'capy.ai', 'pr-comments-assets.blacksmith.sh']
const VIDEO = /\.(mp4|webm|mov|gif)$/i
const MEDIA = /\.(png|jpe?g|webp|avif|svg|mp4|webm|mov|gif)$/i
const ATTACHMENT = /\/user-attachments\/assets\/|user-images\.githubusercontent\.com|private-user-images/

// One pass over HTML comments: each ends at the first `-->` after its `<!--`, and an unclosed `<!--` stays, so the
// check still sees what follows it. Text left behind is only checked, never stripped again, so a leftover `<!--`
// can only keep more URLs in view.
function stripComments(text) {
  let out = ''
  let at = 0
  for (let open = text.indexOf('<!--'); open !== -1; open = text.indexOf('<!--', at)) {
    const close = text.indexOf('-->', open + 4)
    if (close === -1) break
    out += text.slice(at, open)
    at = close + 3
  }
  return out + text.slice(at)
}

// Prose and code that mention a URL are not embeds: drop comments, fenced and inline code, and the kit:services block.
export function stripNonEmbeds(body) {
  return stripComments(String(body ?? '').replace(/<!-- kit:services:start -->[\s\S]*?<!-- kit:services:end -->/g, ''))
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
    .replace(/`[^`\n]*`/g, '')
}

// Every embedded image or video, plus plain links that point at a media file.
export function mediaUrls(body) {
  const text = stripNonEmbeds(body)
  const out = []
  for (const m of text.matchAll(/<(img|video|source)\b[^>]*?\bsrc\s*=\s*["']?([^"'\s>]+)/gi)) out.push({ url: m[2], embed: true, video: m[1].toLowerCase() !== 'img' })
  for (const m of text.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)) out.push({ url: m[1], embed: true })
  const refs = new Map([...text.matchAll(/^[ \t]{0,3}\[([^\]]+)\]:[ \t]*<?([^\s>]+)/gm)].map((m) => [m[1].trim().toLowerCase(), m[2]]))
  for (const m of text.matchAll(/!\[([^\]]*)\](?:\[([^\]]*)\])?(?![(:])/g)) {
    const url = refs.get((m[2] || m[1]).trim().toLowerCase())   // full, collapsed ([]) and shortcut references
    if (url) out.push({ url, embed: true })
  }
  for (const m of text.matchAll(/(?<!!)\[[^\]]*\]\(\s*<?([^)\s>]+)/g)) out.push({ url: m[1], embed: false })
  for (const m of text.matchAll(/(?<![("'=<])\bhttps?:\/\/[^\s)<>"']+/g)) out.push({ url: m[0], embed: false })
  const seen = new Set()
  return out.filter(({ url, embed }) => (embed || MEDIA.test(pathOf(url)) || ATTACHMENT.test(url)) && !seen.has(url) && seen.add(url))
}

function pathOf(url) {
  try { return new URL(url).pathname } catch { return url.split(/[?#]/)[0] }
}
function hostOf(url) {
  try { return new URL(url).host.toLowerCase() } catch { return '' }
}

export function checkMedia(body) {
  const problems = []
  for (const { url, video: tag } of mediaUrls(body)) {
    const host = hostOf(url)
    const video = tag || VIDEO.test(pathOf(url))
    if (video ? VIDEO_HOSTS.includes(host) : [...IMAGE_HOSTS, ...DECOR_HOSTS].includes(host)) continue
    problems.push({ url, want: 'R2 agent-media', why: reason(url, host) })
  }
  return problems
}

function reason(url, host) {
  if (/\/blob\/[^?#]+\?raw=true/.test(url) || host === 'raw.githubusercontent.com') return 'a repo file link: empty in GitHub mobile for a private repo'
  if (ATTACHMENT.test(url)) return 'a GitHub attachment: expires and needs a session'
  if (!host) return 'a relative path: it does not load from a PR body'
  return `hosted on ${host}`
}

export function report(problems) {
  if (!problems.length) return 'PR media: every embed is on an approved host.'
  return [
    `PR media: ${problems.length} embed(s) on the wrong host (repository-kit docs/pr-bodies.md#screenshots).`,
    ...problems.map((p) => `- ${p.url}\n  ${p.why}. Host it on ${p.want}.`),
    `Put images, videos and GIFs in the R2 bucket agent-media and link https://${VIDEO_HOSTS[0]}/<key>.`,
    'Edit the PR body; this check re-runs on the edit.',
  ].join('\n')
}

export async function run({ context, core }) {
  const pr = context.payload.pull_request
  if (pr.user?.type === 'Bot') { core.info('PR media: bot-authored PR, skipped'); return [] }
  const problems = checkMedia(pr.body)
  if (problems.length) core.setFailed(report(problems))
  else core.info(report(problems))
  return problems
}

// For the sync: the github-script body that runs this file.
export function inlineMediaForGithubScript(source) {
  const body = source.slice(0, source.indexOf('// For the sync:')).replace(/^export (?=const|function|async function)/gm, '')
  return body + 'return await run({ context, core })\n'
}
