// Evaluates the pull requests of a thread for $merge-thread-prs. The script
// only reads. It does not merge, repair, or change a pull request, and it does
// not enable or disable auto-merge.
//
// Usage:
//   node <SKILL_DIR>/scripts/merge-thread-prs.mjs check [--accept-codspeed <key>]... <PR_URL>...
//   node <SKILL_DIR>/scripts/merge-thread-prs.mjs wait [--timeout <seconds> | --deadline <time>]
//     [--interval <seconds>]
//     [--accept-codspeed <key>]... <PR_URL>...
//
// For each pull request, the script checks four merge conditions:
//
// - codex: chatgpt-codex-connector[bot] put a +1 reaction on the pull request,
//   and its review state says that it completed the review of the head commit
//   with no unresolved findings. The condition passes with `waived` when Codex
//   cannot review: `usage_limit` when the latest answer of Codex on the pull
//   request says that its usage limits are reached, and `not_configured` when
//   Codex does not review pull requests in the repository.
// - codspeed: when the repository has CodSpeed, the CodSpeed result of the
//   head commit shows no regressed benchmark, or the agent accepted the
//   regressions with --accept-codspeed. When the repository has no CodSpeed,
//   the condition passes.
// - ci: every required check of the head commit passed.
// - conflict: GitHub reports no merge conflict.
//
// A condition that fails only because a bot or a check has not finished on
// the head commit yet has `pending: true`.
//
// Each pull request gets a `verdict`:
//
// - merge: all conditions pass, and the pull request can be merged now.
// - auto_merge: codex and codspeed pass, every other failing condition is
//   pending and GitHub checks it itself (ci, conflict), the pull request can
//   be merged when they pass, the repository allows auto-merge, and auto-merge
//   is not enabled yet. GitHub merges it when the required checks pass.
// - review_codspeed: only the codspeed condition fails, and CodSpeed lists
//   every regressed benchmark. The agent decides whether the improvements
//   outweigh the regressions, and runs the check again with the `key` of
//   `codspeedReview` to accept them.
// - repair: at least one condition fails, and the failure is not pending.
// - wait: every failing condition is pending, or only an unaccepted CodSpeed
//   review waits for other pending conditions. Waiting can make the pull
//   request ready.
// - stack_wait: all conditions pass, but another layer of its GitHub stack is
//   not ready yet and can become ready. The layers are merged together later.
// - hold: all conditions pass, but the pull request cannot be merged now, for
//   example because it is a draft, its base is another branch, or a lower
//   layer of its stack is not a target.
// - skip: the pull request is merged or closed.
// - error: a query for this pull request failed.
//
// `check` evaluates each pull request one time. `wait` evaluates them again
// every --interval seconds (default 30) until no pull request has the verdict
// `wait`, or a pull request gets the verdict merge, auto_merge,
// review_codspeed, repair, or error, or `disableAutoMerge`, or --timeout
// seconds (default 540) pass. --deadline <time> (an ISO 8601 time) sets the
// timeout to the seconds until that time. With an --interval longer than the
// timeout, `wait` checks one time at the start and one time at the deadline.
//
// The PR watch of T3 Code (`watch_pull_request`) wakes the thread when a
// check fails, when the required checks pass, on a new comment or review, on
// a conflict, and on a merge or close. Its description does not name a
// reaction or an edited comment, so it can miss the +1 of Codex. A pending
// condition has `wakesWatch: true` when the watch wakes the thread at the
// latest when the condition stops being pending. A pull request with the
// verdict `wait` has `wakesWatch: true` when one of its pending conditions
// has it. `waitMode` is `watch` when every pull request with the verdict
// `wait` has `wakesWatch: true`, `script` when another pull request has the
// verdict `wait`, and null when no pull request has it.
//
// `mergeBatch` lists the merges for the pull requests with the verdict `merge`.
// Each entry is one merge request: `url` and `headSha` of the pull request to
// merge, its `stack` number or null, and `lowerLayers` (`url` and `headSha`,
// bottom to top) that GitHub merges in the same request. When only a part of a
// stack is merged, GitHub rebases the next layer onto the base branch, and the
// new head commit needs a new review and new checks. Thus the ready layers of a
// stack wait (`stack_wait`) while the lowest layer that is not ready can still
// become ready. When that layer cannot (a draft, or not a target, for example
// because the agent stopped it), the ready layers below it are merged.
//
// `repairBatch` lists the pull requests with the verdict `repair` that can be
// repaired at the same time: at most one of each stack. A stack is a chain of
// pull requests of the same repository in which the base branch of one is the
// head branch of another. In each stack, the batch takes the lowest layer with
// the verdict `repair`; `repairDeferred` lists the other layers, which the next
// round checks again after the repair of the lower layer.
//
// A pull request with auto-merge has `autoMergeEnabled: true`. It gets
// `disableAutoMerge: true` when GitHub could merge it without the conditions
// that GitHub does not check: codex or codspeed does not pass (for example
// after a new commit), or the verdict is repair or review_codspeed.
//
// The script prints one JSON object to stdout. It exits with 0 when every
// pull request was evaluated, with 1 when a query of a pull request failed,
// and with 2 when the arguments are wrong. A timeout of `wait` is not an
// error: `timedOut` is true.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const CODEX_LOGIN = 'chatgpt-codex-connector[bot]'
export const CODSPEED_LOGIN = 'codspeed[bot]'
export const CODSPEED_APP = 'codspeed'
const CODEX_STATE = /<!--\s*codex-review-state:v1\s+(\{.*?\})\s*-->/s
// Codex posts one of these comments in place of a review:
//
//   You have reached your Codex usage limits for code reviews. ...
//   Codex usage limits have been reached for code reviews. ...
const CODEX_LIMIT = /^\s*(?:You have reached your Codex usage limits|Codex usage limits have been reached)\b/i
// "To use Codex here, create an environment for this repo." answers a mention
// that is not a review request. It says nothing about reviews: Codex also posts
// it in repositories that it reviews.
const CODEX_SETUP = /^\s*To use Codex here\b/i
// Codex reacts in seconds to a new pull request. Do not decide that it is not
// configured before this time.
const CODEX_GRACE_MS = 10 * 60 * 1000
const CODEX_HISTORY_MS = 30 * 24 * 60 * 60 * 1000
const CODSPEED_MARKER = '<!-- __CODSPEED_PERFORMANCE_REPORT_COMMENT__ -->'
const PASSING_CHECK = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const UNKNOWN_RETRIES = 3
const CONCURRENCY = 4

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pass(detail, extra = {}) {
  return { ok: true, detail, ...extra }
}

function fail(detail, extra = {}) {
  return { ok: false, detail, ...extra }
}

// A failure that can change without a repair, because a bot or a check has
// not finished on the head commit yet.
function pending(detail, extra = {}) {
  return fail(detail, { pending: true, ...extra })
}

function latest(items) {
  const time = (c) => Date.parse(c.updated_at ?? c.created_at ?? 0)
  return [...items].sort((a, b) => time(b) - time(a))[0]
}

// A pull request URL: https://github.com/<owner>/<repo>/pull/<number>.
export function parsePullUrl(value) {
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(value)
  if (!match) return null
  return { owner: match[1], name: match[2], repo: `${match[1]}/${match[2]}`, number: Number(match[3]) }
}

// REST gives the login of the app with the suffix [bot], GraphQL without it.
const isCodex = (login) => login === CODEX_LOGIN || login === CODEX_LOGIN.replace('[bot]', '')

// True when Codex reacted to the pull request or commented on it, other than
// with a setup notice.
export function hasCodexActivity(reactions, comments) {
  return reactions.some((r) => isCodex(r.user?.login))
    || comments.some((c) => isCodex(c.user?.login) && !CODEX_SETUP.test(c.body ?? ''))
}

// pulls: the latest pull requests of the repository from GraphQL. True when
// Codex commented on or reviewed one that is not older than 30 days.
export function codexReviewsRepo(pulls, now = Date.now()) {
  return pulls.some((p) => now - Date.parse(p.createdAt) <= CODEX_HISTORY_MS
    && hasCodexActivity([], [...p.comments.nodes, ...p.reviews.nodes].map((c) => ({ user: c.author, body: c.body }))))
}

// True when the latest answer of Codex is a usage limit notice. A review state
// that is newer than the notice means that Codex started a review again.
function codexLimitReached(comments, state) {
  const notices = comments.filter((c) => isCodex(c.user?.login) && CODEX_LIMIT.test(c.body ?? ''))
  if (notices.length === 0) return false
  if (!state) return true
  const noticeTime = Math.max(...notices.map((c) => Date.parse(c.created_at)))
  return noticeTime >= Date.parse(state.updated_at ?? state.created_at)
}

// reactions: the reactions of the pull request. comments: its issue comments.
// configured: false when Codex does not review pull requests in the
// repository. Codex puts the +1 reaction when its review has no findings, so a
// missing reaction is pending until Codex completed a review of the head
// commit that has findings.
//
// The usage limit waives the condition also when the notice is for an older
// commit, because Codex does not answer each new commit. A completed review of
// the head commit still decides.
export function evaluateCodex(reactions, comments, headSha, configured = true) {
  const states = comments.filter((c) => isCodex(c.user?.login) && CODEX_STATE.test(c.body ?? ''))
  const result = evaluateCodexReview(reactions, states, headSha)
  if (result.ok || result.reviewed) return result
  if (codexLimitReached(comments, latest(states))) {
    return pass('waived: the Codex usage limits are reached, so Codex cannot review', { waived: 'usage_limit' })
  }
  if (!configured && !hasCodexActivity(reactions, comments)) {
    return pass('waived: Codex does not review pull requests in the repository', { waived: 'not_configured' })
  }
  return result
}

// states: the comments with a Codex review state. `reviewed` is true when Codex
// completed the review of the head commit.
function evaluateCodexReview(reactions, states, headSha) {
  const plusOne = reactions.some((r) => r.content === '+1' && isCodex(r.user?.login))
  if (states.length === 0) {
    return plusOne ? fail('no Codex review state') : pending(`no +1 reaction from ${CODEX_LOGIN}, and no Codex review state yet`)
  }
  let review
  try {
    review = JSON.parse(CODEX_STATE.exec(latest(states).body)[1]).code_review
  } catch {
    return fail('the Codex review state is not valid JSON')
  }
  if (!review) return fail('the Codex review state has no code review')
  if (review.commit_sha !== headSha) {
    return pending(`Codex reviewed ${String(review.commit_sha).slice(0, 7)}, not the head ${headSha.slice(0, 7)}`)
  }
  if (review.status !== 'completed') return pending(`the Codex review is ${review.status}`)
  if (review.has_unresolved_findings !== false) return fail('the Codex review has unresolved findings', { reviewed: true })
  if (!plusOne) return pending(`no +1 reaction from ${CODEX_LOGIN} yet`, { reviewed: true })
  return pass(`+1, reviewed ${headSha.slice(0, 7)}`, { reviewed: true })
}

// The rows of the CodSpeed "Performance Changes" table that start with the
// marker (❌ for a regression, ⚡ for an improvement):
//
//   | ❌ | [`` image/compare[P7] ``](https://app.codspeed.io/...) | 1.5 ms | 1.6 ms | -9.45% |
function tableRows(text, marker) {
  const rows = []
  let malformed = 0
  for (const line of String(text ?? '').split('\n')) {
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim())
    if (cells[0] !== marker) continue
    if (cells.length < 5) {
      malformed++
      continue
    }
    const link = /^\[(.*)\]\((\S+)\)$/.exec(cells[1])
    rows.push({
      name: (link ? link[1] : cells[1]).replace(/^`+\s*|\s*`+$/g, ''),
      url: link?.[2] ?? null,
      base: cells[2],
      head: cells[3],
      change: cells[4],
    })
  }
  return { rows, malformed }
}

function badgeCount(text, label) {
  const match = new RegExp('`[^`\\d]*(\\d+)` ' + label).exec(String(text ?? ''))
  return match ? Number(match[1]) : null
}

// The benchmark changes of a CodSpeed report. `complete` is true when the
// report lists every changed benchmark of that kind.
export function reportOf(text) {
  const regressed = tableRows(text, '❌')
  const improved = tableRows(text, '⚡')
  const regressedCount = Math.max(badgeCount(text, 'regressed') ?? 0, regressed.rows.length + regressed.malformed)
  const improvedCount = Math.max(badgeCount(text, 'improved') ?? 0, improved.rows.length + improved.malformed)
  return {
    regressedCount,
    improvedCount,
    regressions: regressed.rows,
    improvements: improved.rows,
    regressionsComplete: regressed.malformed === 0 && regressed.rows.length === regressedCount,
    improvementsComplete: improved.malformed === 0 && improved.rows.length === improvedCount,
    warnings: [...String(text ?? '').matchAll(/^>\s*:warning:\s*\*\*(.+?)\*\*\s*$/gm)].map((m) => m[1].trim()),
  }
}

// The key of a CodSpeed review. It changes when the pull request, its head
// commit, or the set of regressed benchmarks changes, so that an acceptance
// applies only to the regressions that the agent reviewed.
export function codspeedKey(repo, number, headSha, regressions) {
  const names = regressions.map((b) => b.url ?? b.name).sort()
  return createHash('sha256').update(JSON.stringify([repo.toLowerCase(), number, headSha, names])).digest('hex').slice(0, 16)
}

function regressionResult(detail, source, link, report) {
  const result = fail(detail, { source, link })
  if (report.regressionsComplete && report.regressedCount > 0) result.review = report
  else if (report.regressedCount > 0) result.detail += '; the report does not list every regressed benchmark'
  else result.detail += '; the report lists no regressed benchmark'
  return result
}

// The result of the latest CodSpeed comment, or null when no comment reports
// on the head commit.
function evaluateCodspeedComment(comments, headSha) {
  const reports = comments.filter((c) => c.user?.login === CODSPEED_LOGIN && (c.body ?? '').includes(CODSPEED_MARKER))
  if (reports.length === 0) return null
  const comment = latest(reports)
  const body = comment.body
  const commit = /Comparing <code>[^<]*<\/code> \(([0-9a-f]{7,40})\)/.exec(body)?.[1]
  if (!commit || !headSha.startsWith(commit)) return null
  const heading = /^## Merging this PR will (.+)$/m.exec(body)?.[1].replaceAll('*', '').trim()
  const link = comment.html_url ?? null
  if (!heading) return fail('the CodSpeed comment has an unknown format', { source: 'comment', link })
  const report = reportOf(body)
  if (/regress|degrade/i.test(heading) || report.regressedCount > 0) {
    return regressionResult(`CodSpeed comment: ${heading}`, 'comment', link, { title: heading, ...report })
  }
  if (!/^(not alter performance|improve performance\b)/.test(heading)) {
    return fail(`the CodSpeed comment has an unknown result: ${heading}`, { source: 'comment', link })
  }
  return pass(`CodSpeed comment: ${heading}`, { source: 'comment', link })
}

// configured: true when the repository has CodSpeed. comments: the issue
// comments of the pull request. checkRuns: the check runs of the head commit.
//
// 1. The check run of the CodSpeed app is the main result.
// 2. Without a check run, a CodSpeed comment on the head commit is the result.
// 3. Without both, CodSpeed did not run. This passes only when every check
//    run of the head commit is complete and no CodSpeed job ran, for example
//    because a path filter skipped the benchmarks.
export function evaluateCodspeed(configured, comments, checkRuns, headSha) {
  const runs = checkRuns.filter((r) => r.head_sha === headSha)
  const analysis = runs.filter((r) => r.app?.slug === CODSPEED_APP).sort((a, b) => b.id - a.id)[0]
  const comment = analysis ? null : evaluateCodspeedComment(comments, headSha)
  if (!configured && !analysis && !comment) return pass('the repository has no CodSpeed', { configured: false })

  if (analysis) {
    const title = analysis.output?.title ?? analysis.name
    const link = analysis.details_url ?? analysis.html_url ?? null
    if (analysis.status !== 'completed') return pending(`the CodSpeed analysis is ${analysis.status}`, { source: 'check_run', link })
    const report = reportOf(analysis.output?.summary ?? '')
    if (analysis.conclusion !== 'success' || /regress|degrade/i.test(title) || report.regressedCount > 0) {
      return regressionResult(`CodSpeed: ${title} (${analysis.conclusion})`, 'check_run', link, { title, ...report })
    }
    return pass(`CodSpeed: ${title}`, { source: 'check_run', link })
  }
  if (comment) return comment

  if (runs.length === 0) return pending('no CodSpeed result, and no check has run on the head commit')
  const running = runs.filter((r) => r.status !== 'completed')
  if (running.length > 0) {
    return pending(`no CodSpeed result yet, and ${running.length} checks are still running: ${running.map((r) => r.name).join(', ')}`)
  }
  const jobs = runs.filter((r) => /codspeed/i.test(r.name))
  const ran = jobs.filter((r) => r.conclusion !== 'skipped')
  if (ran.length > 0) {
    return fail(`no CodSpeed result, but CodSpeed jobs ran: ${ran.map((r) => `${r.name} (${r.conclusion})`).join(', ')}`)
  }
  return pass(`CodSpeed did not run on the head commit${jobs.length > 0 ? ' (its jobs were skipped)' : ''}`)
}

// codspeed: the result of evaluateCodspeed. key: the key of its review, or
// null. accepted: the keys of --accept-codspeed.
export function applyCodspeedAccept(codspeed, key, accepted) {
  if (codspeed.ok || !codspeed.review || !key || !accepted.has(key)) return codspeed
  const names = codspeed.review.regressions.map((b) => `${b.name} (${b.change})`).join(', ')
  return { ...codspeed, ok: true, accepted: true, detail: `the agent accepted ${codspeed.review.regressedCount} regressed benchmarks: ${names}; ${codspeed.detail}` }
}

// contexts: the nodes of statusCheckRollup.contexts. requiredNames: the
// required check names of the branch rules. A check is required when GitHub
// marks it as required, or when the branch rules name it.
export function evaluateCi(contexts, requiredNames) {
  const groups = new Map()
  for (const node of contexts) {
    const name = node.__typename === 'StatusContext' ? node.context : node.name
    if (!name) continue
    const status = node.__typename === 'StatusContext'
      ? { done: node.state !== 'PENDING' && node.state !== 'EXPECTED', ok: node.state === 'SUCCESS', result: node.state, time: node.createdAt }
      : { done: node.status === 'COMPLETED', ok: PASSING_CHECK.has(node.conclusion), result: node.status === 'COMPLETED' ? node.conclusion : node.status, time: node.startedAt ?? node.completedAt }
    const required = node.isRequired === true || requiredNames.has(name)
    const group = groups.get(name) ?? { name, required: false, attempts: [] }
    group.required ||= required
    group.attempts.push(status)
    groups.set(name, group)
  }
  for (const name of requiredNames) if (!groups.has(name)) groups.set(name, { name, required: true, attempts: [] })

  const required = [...groups.values()].filter((g) => g.required)
  if (required.length === 0) return pass('the base branch has no required checks', { required: [] })
  const summary = required.map((g) => {
    if (g.attempts.length === 0) return { name: g.name, result: 'MISSING', ok: false, done: false }
    // The latest attempt decides; a running attempt is not done.
    const last = [...g.attempts].sort((a, b) => Date.parse(b.time ?? 0) - Date.parse(a.time ?? 0))[0]
    const running = g.attempts.some((a) => !a.done)
    return { name: g.name, result: running ? 'PENDING' : last.result, ok: !running && last.ok, done: !running }
  })
  const failing = summary.filter((c) => !c.ok)
  if (failing.length === 0) return pass(`${summary.length} required checks passed`, { required: summary })
  const detail = `required checks not passed: ${failing.map((c) => `${c.name} (${c.result})`).join(', ')}`
  // Pending while no required check finished with a failure. When every
  // required check that did not pass is running, the PR watch wakes the
  // thread when they finish. A required check that did not report can stay
  // missing, for example when a path filter skips its workflow.
  if (failing.every((c) => !c.done)) {
    return pending(detail, { required: summary, wakesWatch: failing.every((c) => c.result === 'PENDING') })
  }
  return fail(detail, { required: summary })
}

export function evaluateConflict(mergeable, mergeStateStatus) {
  if (mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY') return fail('the pull request has a merge conflict')
  if (mergeable === 'UNKNOWN') return pending(`GitHub did not compute the merge state (${mergeable}, ${mergeStateStatus})`)
  if (mergeable !== 'MERGEABLE') return fail(`GitHub did not compute the merge state (${mergeable}, ${mergeStateStatus})`)
  return pass(`no conflict (${mergeStateStatus})`)
}

// The conditions that GitHub checks before an auto-merge.
const GITHUB_CONDITIONS = new Set(['ci', 'conflict'])

// True when an enabled auto-merge must be disabled, because GitHub could merge
// the pull request although a condition that GitHub does not check fails.
export function shouldDisableAutoMerge(pr, verdict, checks) {
  if (!pr.autoMergeRequest || pr.merged || pr.state !== 'OPEN') return false
  if (verdict === 'repair' || verdict === 'review_codspeed') return true
  return Object.entries(checks ?? {}).some(([name, c]) => !GITHUB_CONDITIONS.has(name) && !c.ok)
}

// The branch that a merge of the pull request changes.
export function mergeBaseOf(pr) {
  return pr.stack?.baseRefName ?? pr.baseRefName
}

// pr: the GraphQL pull request. checks: the four conditions.
export function verdictOf(pr, checks) {
  if (pr.merged) return { verdict: 'skip', reasons: ['the pull request is merged'] }
  if (pr.state !== 'OPEN') return { verdict: 'skip', reasons: [`the pull request is ${pr.state.toLowerCase()}`] }
  const failing = Object.entries(checks).filter(([, c]) => !c.ok)
  const reasons = failing.map(([name, c]) => `${name}: ${c.detail}`)
  const decided = failing.filter(([, c]) => !c.pending)
  const onlyReview = decided.length === 1 && decided[0][0] === 'codspeed' && checks.codspeed.review
  // Review the CodSpeed regressions after the other conditions are decided.
  if (onlyReview && failing.length === 1) return { verdict: 'review_codspeed', reasons }
  if (decided.length > 0 && !onlyReview) return { verdict: 'repair', reasons: decided.map(([name, c]) => `${name}: ${c.detail}`) }
  if (failing.length > 0) {
    // GitHub waits for the required checks and the merge state itself.
    const githubOnly = failing.every(([name]) => GITHUB_CONDITIONS.has(name))
    // GitHub has no auto-merge for a pull request in a stack.
    const mergeable = !pr.isDraft && !pr.stack && pr.baseRefName === pr.defaultBranch
    if (githubOnly && mergeable && pr.autoMergeAllowed === true && !pr.autoMergeRequest) return { verdict: 'auto_merge', reasons }
    return { verdict: 'wait', reasons }
  }
  const holds = []
  if (pr.isDraft) holds.push('the pull request is a draft')
  // GitHub merges every layer of a stack into the base branch of the stack.
  const base = mergeBaseOf(pr)
  if (base !== pr.defaultBranch) holds.push(`the base is ${base}, not the default branch ${pr.defaultBranch}`)
  if (holds.length > 0) return { verdict: 'hold', reasons: holds }
  return { verdict: 'merge', reasons: [] }
}

const pullKey = (repo, number) => `${repo}#${number}`.toLowerCase()

// The verdicts of a stack layer that is not ready, but can become ready.
const PROGRESSING = new Set(['wait', 'review_codspeed', 'repair', 'error'])

// Finds the merges of this round, and prefers one merge request for all layers
// of a GitHub stack. stacks: a map from the key of a stack to its `members`
// (the REST pull requests, bottom to top) or an `error`. Changes the verdict
// `merge` of a stack layer that must not be merged now.
export function planMerges(pullRequests, stacks) {
  const byKey = new Map(pullRequests.map((p) => [pullKey(p.repo, p.number), p]))
  const set = (p, verdict, reason) => Object.assign(p, { verdict, reasons: [reason] })
  const entries = new Map()
  for (const [key, stack] of stacks) {
    const targets = pullRequests.filter((p) => p.stack && pullKey(p.repo, p.stack.number) === key)
    const ready = (p) => p?.verdict === 'merge'
    if (stack.error) {
      for (const p of targets.filter(ready)) set(p, 'error', stack.error)
      continue
    }
    const layers = stack.members
      .filter((m) => m.merged_at == null)
      .map((m) => ({ number: m.number, sha: m.head?.sha, pr: byKey.get(pullKey(targets[0].repo, m.number)) }))
    for (const p of targets.filter(ready)) {
      const layer = layers.find((l) => l.pr === p)
      if (layer?.sha === p.headSha) continue
      set(p, 'wait', 'the stack changed while it was checked')
      p.wakesWatch = false
    }
    const end = layers.findIndex((l) => !ready(l.pr))
    const blocker = end < 0 ? null : layers[end]
    const below = (end < 0 ? layers : layers.slice(0, end)).map((l) => l.pr)
    const above = (end < 0 ? [] : layers.slice(end)).map((l) => l.pr).filter(ready)
    if (blocker?.pr && PROGRESSING.has(blocker.pr.verdict)) {
      for (const p of [...below, ...above]) set(p, 'stack_wait', `ready, but layer #${blocker.number} of the stack has the verdict ${blocker.pr.verdict}`)
      continue
    }
    for (const p of above) {
      set(p, 'hold', `the lower layer #${blocker.number} of the stack ${blocker.pr ? `has the verdict ${blocker.pr.verdict}` : 'is not a target'}`)
    }
    if (below.length === 0) continue
    const top = below.at(-1)
    entries.set(top, below.slice(0, -1).map((p) => ({ url: p.url, headSha: p.headSha })))
  }
  return pullRequests
    .filter((p) => p.verdict === 'merge' && (!p.stack || entries.has(p)))
    .map((p) => ({ url: p.url, headSha: p.headSha, stack: p.stack?.number ?? null, lowerLayers: entries.get(p) ?? [] }))
}

// True when the PR watch wakes the thread at the latest when one of the
// pending conditions stops being pending.
export function wakesWatch(checks) {
  return Object.values(checks ?? {}).some((c) => !c.ok && c.pending && c.wakesWatch === true)
}

// How to wait for the pull requests with the verdict `wait`: `watch` when the
// PR watch wakes the thread for each of them, else `script`. null when no pull
// request waits.
export function waitModeOf(pullRequests) {
  const waiting = pullRequests.filter((p) => p.verdict === 'wait')
  if (waiting.length === 0) return null
  return waiting.every((p) => p.wakesWatch === true) ? 'watch' : 'script'
}

// GH_REPO would make gh use another repository than the one in the URL.
const { GH_REPO: _ignored, ...GH_ENV } = process.env

export function repairBatchOf(pullRequests) {
  const byHead = new Map()
  for (const p of pullRequests) {
    if (p.repo && p.headRefName) byHead.set(`${p.repo}#${p.headRefName}`, p)
  }
  const parentOf = (p) => (p.repo && p.baseRefName ? byHead.get(`${p.repo}#${p.baseRefName}`) : undefined)
  // Union-find over the base links, so that every layer of a stack (also a
  // malformed cyclic one) gets the same stack key.
  const link = new Map(pullRequests.map((p) => [p, p]))
  const rootOf = (p) => {
    let cur = p
    while (link.get(cur) !== cur) cur = link.get(cur)
    return cur
  }
  for (const p of pullRequests) {
    const parent = parentOf(p)
    if (parent) {
      const a = rootOf(p)
      const b = rootOf(parent)
      if (a !== b) link.set(a, b)
    }
  }
  const depthOf = (p) => {
    const seen = new Set([p])
    let depth = 0
    for (let parent = parentOf(p); parent && !seen.has(parent); parent = parentOf(parent)) {
      seen.add(parent)
      depth += 1
    }
    return depth
  }
  const chosen = new Map()
  for (const p of pullRequests) {
    if (p.verdict !== 'repair') continue
    const root = rootOf(p)
    const current = chosen.get(root)
    if (!current || depthOf(p) < depthOf(current)) chosen.set(root, p)
  }
  const batch = new Set(chosen.values())
  const repairBatch = []
  const repairDeferred = []
  for (const p of pullRequests) {
    if (p.verdict !== 'repair') continue
    ;(batch.has(p) ? repairBatch : repairDeferred).push(p.url)
  }
  return { repairBatch, repairDeferred }
}

async function gh(args) {
  try {
    const { stdout } = await execFileAsync('gh', args, { env: GH_ENV, maxBuffer: 256 * 1024 * 1024 })
    return stdout
  } catch (error) {
    const message = `${error.stderr ?? ''}${error.stdout ?? ''}`.trim() || error.message
    throw Object.assign(new Error(`gh ${args.join(' ')}: ${message}`), { output: message })
  }
}

const notFound = (error) => /HTTP 404/.test(error.output ?? '')

async function api(path, headers = []) {
  return gh(['api', ...headers.flatMap((h) => ['-H', h]), path])
}

async function apiAll(path) {
  return JSON.parse(await gh(['api', '--paginate', '--slurp', path])).flat()
}

const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    autoMergeAllowed
    pullRequest(number: $number) {
      number title url state createdAt isDraft merged mergeable mergeStateStatus
      headRefOid headRefName baseRefName author { login }
      autoMergeRequest { enabledAt } mergeCommit { oid }
      stack { number baseRefName }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on CheckRun { name status conclusion startedAt completedAt isRequired(pullRequestNumber: $number) }
          ... on StatusContext { context state createdAt isRequired(pullRequestNumber: $number) }
        }
      } } } } }
    }
  }
}`

async function readPull(target) {
  let after = null
  let pr = null
  const contexts = []
  for (;;) {
    const args = ['api', 'graphql', '-f', `query=${PR_QUERY}`, '-F', `owner=${target.owner}`, '-F', `name=${target.name}`, '-F', `number=${target.number}`]
    if (after) args.push('-f', `after=${after}`)
    const data = JSON.parse(await gh(args)).data.repository
    if (!data?.pullRequest) throw new Error(`${target.repo}#${target.number} was not found`)
    const page = data.pullRequest
    const commit = page.commits.nodes[0]?.commit
    if (pr && commit?.oid !== pr.headRefOid) throw new Error('the head commit changed while the checks were read')
    pr ??= { ...page, defaultBranch: data.defaultBranchRef?.name ?? null, autoMergeAllowed: data.autoMergeAllowed }
    const rollup = commit?.statusCheckRollup?.contexts
    contexts.push(...(rollup?.nodes ?? []))
    if (!rollup?.pageInfo.hasNextPage) break
    after = rollup.pageInfo.endCursor
  }
  return { pr, contexts }
}

// The required check names of the branch rules: rulesets and the classic
// branch protection.
async function requiredNamesOf(target, branch) {
  const names = new Set()
  const encoded = encodeURIComponent(branch)
  const rules = await apiAll(`repos/${target.repo}/rules/branches/${encoded}?per_page=100`).catch((error) => {
    if (notFound(error)) return []
    throw error
  })
  for (const rule of rules) {
    if (rule.type !== 'required_status_checks') continue
    for (const check of rule.parameters?.required_status_checks ?? []) names.add(check.context)
  }
  const branchInfo = JSON.parse(await api(`repos/${target.repo}/branches/${encoded}`))
  const protection = branchInfo.protection?.required_status_checks
  for (const name of protection?.contexts ?? []) names.add(name)
  for (const check of protection?.checks ?? []) names.add(check.context)
  return names
}

// True when a workflow of the commit mentions CodSpeed.
async function workflowsUseCodspeed(target, sha) {
  let entries
  try {
    entries = JSON.parse(await api(`repos/${target.repo}/contents/.github/workflows?ref=${sha}`))
  } catch (error) {
    if (notFound(error)) return false
    throw error
  }
  for (const entry of entries) {
    if (entry.type !== 'file' || !/\.ya?ml$/.test(entry.name)) continue
    const text = await api(`repos/${target.repo}/contents/${entry.path.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`, ['Accept: application/vnd.github.raw'])
    if (/codspeed/i.test(text)) return true
  }
  return false
}

const CODEX_HISTORY_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 30, orderBy: { field: CREATED_AT, direction: DESC }) { nodes {
      createdAt
      comments(first: 30) { nodes { body author { login } } }
      reviews(first: 10) { nodes { body author { login } } }
    } }
  }
}`

// False when Codex did nothing on the pull request in the grace period, and
// nothing on the latest pull requests of the repository. history: a cache of
// the repository queries of this check.
async function codexConfigured(target, pr, reactions, comments, history) {
  if (hasCodexActivity(reactions, comments)) return true
  if (Date.now() - Date.parse(pr.createdAt) < CODEX_GRACE_MS) return true
  const key = target.repo.toLowerCase()
  if (!history.has(key)) {
    history.set(key, gh(['api', 'graphql', '-f', `query=${CODEX_HISTORY_QUERY}`, '-f', `owner=${target.owner}`, '-f', `name=${target.name}`])
      .then((out) => codexReviewsRepo(JSON.parse(out).data.repository.pullRequests.nodes)))
  }
  return history.get(key)
}

async function evaluatePull(target, accepted, history) {
  let read = await readPull(target)
  // GitHub computes the merge state in the background after a change.
  for (let attempt = 1; attempt < UNKNOWN_RETRIES && read.pr.state === 'OPEN' && read.pr.mergeable === 'UNKNOWN'; attempt++) {
    await sleep(3000 * attempt)
    read = await readPull(target)
  }
  const { pr, contexts } = read
  const base = {
    url: pr.url,
    repo: target.repo,
    number: pr.number,
    title: pr.title,
    author: pr.author?.login ?? null,
    state: pr.merged ? 'MERGED' : pr.state,
    isDraft: pr.isDraft,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    defaultBranch: pr.defaultBranch,
    headSha: pr.headRefOid,
    mergeStateStatus: pr.mergeStateStatus,
    autoMergeEnabled: Boolean(pr.autoMergeRequest),
    stack: pr.stack ?? null,
  }
  if (pr.merged) base.mergeCommitSha = pr.mergeCommit?.oid ?? null
  if (pr.merged || pr.state !== 'OPEN') return { ...base, ...verdictOf(pr, {}), checks: null }

  const headSha = pr.headRefOid
  const [reactions, comments, checkRuns, requiredNames, configured] = await Promise.all([
    apiAll(`repos/${target.repo}/issues/${pr.number}/reactions?per_page=100`),
    apiAll(`repos/${target.repo}/issues/${pr.number}/comments?per_page=100`),
    JSON.parse(await gh(['api', '--paginate', '--slurp', `repos/${target.repo}/commits/${headSha}/check-runs?per_page=100`])).flatMap((p) => p.check_runs),
    requiredNamesOf(target, mergeBaseOf(pr)),
    workflowsUseCodspeed(target, headSha),
  ])
  let codspeed = evaluateCodspeed(configured, comments, checkRuns, headSha)
  const key = codspeed.review ? codspeedKey(target.repo, pr.number, headSha, codspeed.review.regressions) : null
  codspeed = applyCodspeedAccept(codspeed, key, accepted)
  const checks = {
    codex: evaluateCodex(reactions, comments, headSha, await codexConfigured(target, pr, reactions, comments, history)),
    codspeed,
    ci: evaluateCi(contexts, requiredNames),
    conflict: evaluateConflict(pr.mergeable, pr.mergeStateStatus),
  }
  const result = { ...base, ...verdictOf(pr, checks), checks }
  if (result.verdict === 'wait') result.wakesWatch = wakesWatch(checks)
  if (shouldDisableAutoMerge(pr, result.verdict, checks)) result.disableAutoMerge = true
  if (key) result.codspeedReview = { key, accepted: accepted.has(key), link: codspeed.link ?? null, ...codspeed.review }
  if (checks.codspeed.review) delete checks.codspeed.review
  return result
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

const USAGE = [
  'usage: merge-thread-prs.mjs check [--accept-codspeed <key>]... <PR_URL>...',
  '       merge-thread-prs.mjs wait [--timeout <seconds> | --deadline <time>] [--interval <seconds>] [--accept-codspeed <key>]... <PR_URL>...',
].join('\n')
const ACTIONABLE = new Set(['merge', 'auto_merge', 'review_codspeed', 'repair', 'error'])

// True when `wait` can stop: no pull request waits, or one needs an action.
export function waitDone(pullRequests) {
  return pullRequests.some((p) => ACTIONABLE.has(p.verdict) || p.disableAutoMerge) || !pullRequests.some((p) => p.verdict === 'wait')
}

function seconds(name, value, min) {
  if (!/^\d+$/.test(value ?? '') || Number(value) < min) throw new Error(`${USAGE}\n${name} needs an integer of at least ${min}: ${value ?? ''}`)
  return Number(value)
}

// now: the current time in milliseconds, for --deadline.
export function parseArgs(argv, now = Date.now()) {
  const [command, ...rest] = argv
  if (command !== 'check' && command !== 'wait') throw new Error(USAGE)
  const accepted = new Set()
  const targets = new Map()
  let timeout = 540
  let interval = 30
  let limit = null
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    const option = /^--(timeout|interval|deadline)(?:=(.*))?$/.exec(arg)
    if (option && command === 'wait') {
      const value = option[2] ?? rest[++i]
      if (option[1] === 'interval') {
        interval = seconds('--interval', value, 5)
        continue
      }
      if (limit && limit !== option[1]) throw new Error(`${USAGE}\n--timeout and --deadline cannot be used together`)
      limit = option[1]
      if (option[1] === 'timeout') timeout = seconds('--timeout', value, 0)
      else {
        const time = /^\d{4}-\d{2}-\d{2}T/.test(value ?? '') ? Date.parse(value) : NaN
        if (Number.isNaN(time)) throw new Error(`${USAGE}\n--deadline needs an ISO 8601 time: ${value ?? ''}`)
        timeout = Math.max(0, Math.ceil((time - now) / 1000))
      }
      continue
    }
    const key = arg === '--accept-codspeed' ? rest[++i] : arg.startsWith('--accept-codspeed=') ? arg.slice(18) : undefined
    if (key !== undefined) {
      if (!/^[0-9a-f]{16}$/.test(key ?? '')) throw new Error(`${USAGE}\ninvalid key: ${key ?? ''}`)
      accepted.add(key)
      continue
    }
    const target = parsePullUrl(arg)
    if (!target) throw new Error(`${USAGE}\nnot a pull request URL: ${arg}`)
    targets.set(`${target.repo.toLowerCase()}#${target.number}`, target)
  }
  if (targets.size === 0) throw new Error(`${USAGE}\nno pull request URL`)
  const sorted = [...targets.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number)
  return { command, accepted, targets: sorted, timeout, interval }
}

// Reads each stack that has a pull request ready to merge.
async function readStacks(pullRequests) {
  const ready = pullRequests.filter((p) => p.verdict === 'merge' && p.stack)
  const keys = new Map(ready.map((p) => [pullKey(p.repo, p.stack.number), p]))
  return new Map(await mapLimit([...keys], CONCURRENCY, async ([key, p]) => {
    try {
      const members = JSON.parse(await api(`repos/${p.repo}/stacks/${p.stack.number}`)).pull_requests
      if (!Array.isArray(members)) throw new Error(`cannot read the layers of stack ${p.stack.number}`)
      return [key, { members }]
    } catch (error) {
      return [key, { error: error.message }]
    }
  }))
}

async function evaluateAll(args) {
  const history = new Map()
  const pullRequests = await mapLimit(args.targets, CONCURRENCY, (target) =>
    evaluatePull(target, args.accepted, history).catch((error) => ({
      url: `https://github.com/${target.repo}/pull/${target.number}`,
      repo: target.repo,
      number: target.number,
      verdict: 'error',
      reasons: [error.message],
    })),
  )
  const mergeBatch = planMerges(pullRequests, await readStacks(pullRequests))
  return { pullRequests, mergeBatch }
}

async function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    console.error(error.message)
    return 2
  }
  const started = Date.now()
  let { pullRequests, mergeBatch } = await evaluateAll(args)
  let timedOut = false
  if (args.command === 'wait') {
    for (;;) {
      if (waitDone(pullRequests)) break
      const left = args.timeout * 1000 - (Date.now() - started)
      if (left <= 0) {
        timedOut = true
        break
      }
      await sleep(Math.min(args.interval * 1000, left))
      ;({ pullRequests, mergeBatch } = await evaluateAll(args))
    }
  }
  const used = new Set(pullRequests.map((p) => p.codspeedReview?.key).filter(Boolean))
  const byVerdict = {}
  for (const p of pullRequests) (byVerdict[p.verdict] ??= []).push(p.url)
  const waited = args.command === 'wait' ? { waitedSeconds: Math.round((Date.now() - started) / 1000), timedOut } : {}
  console.log(JSON.stringify({
    checkedAt: new Date().toISOString(),
    ...waited,
    waitMode: waitModeOf(pullRequests),
    byVerdict,
    mergeBatch,
    ...repairBatchOf(pullRequests),
    unmatchedAcceptKeys: [...args.accepted].filter((k) => !used.has(k)),
    pullRequests,
  }, null, 2))
  return pullRequests.some((p) => p.verdict === 'error') ? 1 : 0
}

// import.meta.url is the real path; argv[1] may run through a symlinked skill directory.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error(error.message)
      process.exitCode = 1
    },
  )
}
