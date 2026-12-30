// The Codex review of a pull request: reads its state, and asks Codex for a
// review when Codex does not leave one. $repair-pr runs this script, and
// $merge-thread-prs imports it.
//
// Usage:
//   node <SKILL_DIR>/scripts/codex-review.mjs request [--wait [<seconds>]] <PR_URL>...
//
// Codex usually starts a review less than one minute after a pull request is
// opened, and finishes it in less than 10 minutes. Sometimes it does nothing,
// for example after a push. A comment "@codex review" then starts the review.
//
// `request` posts that comment on each open pull request that needs it (see
// codexRequestOf). It is safe to run it again: a request on the pull request
// restarts the time, and one account posts at most 2 requests for a head
// commit. The comment comes from the human account, also in a thread that uses
// the bot account of gh-bot-auth, because Codex refuses requests from a bot. With --wait, it reads the pull requests again every 15 seconds until
// Codex reviews the head commit, the comment is posted, or <seconds> (default
// 540) pass. It does not wait for the result of the review.
//
// The script prints one JSON object. Each item of `pullRequests` has `url`,
// `headSha`, `codex` (the condition, with `ok` and `detail`), and `outcome`:
//
// - requested: the comment was posted. `commentUrl` is its URL.
// - not_needed: Codex reviewed the head commit or cannot review, or the pull
//   request is a draft or not open. `detail` gives the reason.
// - waiting: Codex can still answer. The comment is due at `requestAt`.
// - blocked: a comment does not help. `detail` gives the reason.
// - error: a query or the comment failed.
//
// It exits with 0 when no item has the outcome `error`, with 1 when one has
// it, and with 2 when the arguments are wrong.

import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const CODEX_LOGIN = 'chatgpt-codex-connector[bot]'
export const CODEX_REQUEST = '@codex review'
const CODEX_STATE = /<!--\s*codex-review-state:v1\s+(\{.*?\})\s*-->/s
// The answer to a requested review without findings:
//
//   <!-- codex-review-receipt:v1 -->
//   Codex Review: Didn't find any major issues. Hooray!
//   **Reviewed commit:** `841790d12d`
//
// Codex does not always put the +1 reaction after this answer.
const CODEX_RECEIPT = /^\s*<!--\s*codex-review-receipt:v1\s*-->\s*Codex Review: Didn['’]t find any major issues\b/i
const RECEIPT_COMMIT = /^\*\*Reviewed commit:\*\*\s*`([0-9a-f]{7,40})`/m
// Codex posts one of these comments in place of a review:
//
//   You have reached your Codex usage limits for code reviews. ...
//   Codex usage limits have been reached for code reviews. ...
const CODEX_LIMIT = /^\s*(?:You have reached your Codex usage limits|Codex usage limits have been reached)\b/i
// "To use Codex here, create an environment for this repo." answers a mention
// that is not a review request, and "To use Codex here, create a Codex account
// and connect to github." a request from an account that Codex does not know.
// They say nothing about reviews: Codex also posts them in repositories that it
// reviews.
const CODEX_SETUP = /^\s*To use Codex here\b/i
const REQUEST = /^\s*@codex\s+review\b/i

const MINUTE = 60 * 1000
// Codex reacts in seconds to a new pull request. Do not decide that it is not
// configured before this time.
const CODEX_GRACE_MS = 10 * MINUTE
const CODEX_HISTORY_MS = 30 * 24 * 60 * MINUTE
// Codex did not answer when nothing happened for this time.
export const QUIET_MS = 5 * MINUTE
// A review of the head commit that runs for this time is stuck.
const STUCK_MS = 30 * MINUTE
const MAX_REQUESTS = 2

// GH_REPO would make gh use another repository than the one in the URL.
const { GH_REPO: _ignored, ...GH_ENV } = process.env
// The gh shim of gh-bot-auth runs the real gh as the human with this setting.
// Use it only for the Codex request.
const HUMAN_ENV = { ...GH_ENV, GH_BOT_AUTH: '0' }

export async function gh(args, env = GH_ENV) {
  try {
    const { stdout } = await execFileAsync('gh', args, { env, maxBuffer: 256 * 1024 * 1024 })
    return stdout
  } catch (error) {
    const message = `${error.stderr ?? ''}${error.stdout ?? ''}`.trim() || error.message
    throw Object.assign(new Error(`gh ${args.join(' ')}: ${message}`), { output: message })
  }
}

export async function apiAll(path) {
  return JSON.parse(await gh(['api', '--paginate', '--slurp', path])).flat()
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function pass(detail, extra = {}) {
  return { ok: true, detail, ...extra }
}

export function fail(detail, extra = {}) {
  return { ok: false, detail, ...extra }
}

// A failure that can change without a repair, because a bot or a check has
// not finished on the head commit yet.
export function pending(detail, extra = {}) {
  return fail(detail, { pending: true, ...extra })
}

const timeOf = (c) => Date.parse(c.updated_at ?? c.created_at ?? 0)

export function latest(items) {
  return [...items].sort((a, b) => timeOf(b) - timeOf(a))[0]
}

// A pull request URL: https://github.com/<owner>/<repo>/pull/<number>.
export function parsePullUrl(value) {
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(value)
  if (!match) return null
  return { owner: match[1], name: match[2], repo: `${match[1]}/${match[2]}`, number: Number(match[3]) }
}

// REST gives the login of the app with the suffix [bot], GraphQL without it.
const isCodex = (login) => login === CODEX_LOGIN || login === CODEX_LOGIN.replace('[bot]', '')

const statesOf = (comments) => comments.filter((c) => isCodex(c.user?.login) && CODEX_STATE.test(c.body ?? ''))

// The JSON of a review state comment, or null when it is not valid.
function parseState(comment) {
  try {
    return JSON.parse(CODEX_STATE.exec(comment.body)[1])
  } catch {
    return null
  }
}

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
  return noticeTime >= timeOf(state)
}

// True when Codex answered a review request for the head commit, and found
// nothing.
function hasCleanReceipt(comments, headSha) {
  return comments.some((c) => {
    if (!isCodex(c.user?.login) || !CODEX_RECEIPT.test(c.body ?? '')) return false
    const commit = RECEIPT_COMMIT.exec(c.body)?.[1]
    return commit !== undefined && headSha.startsWith(commit)
  })
}

// reactions: the reactions of the pull request. comments: its issue comments.
// configured: false when Codex does not review pull requests in the
// repository. Codex puts the +1 reaction, or answers a request with a receipt,
// when its review has no findings, so a missing answer is pending until Codex
// completed a review of the head commit that has findings.
//
// The usage limit waives the condition also when the notice is for an older
// commit, because Codex does not answer each new commit. A completed review of
// the head commit still decides.
export function evaluateCodex(reactions, comments, headSha, configured = true) {
  const states = statesOf(comments)
  const result = evaluateCodexReview(reactions, comments, states, headSha)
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
function evaluateCodexReview(reactions, comments, states, headSha) {
  const plusOne = reactions.some((r) => r.content === '+1' && isCodex(r.user?.login))
  if (states.length === 0) {
    return plusOne ? fail('no Codex review state') : pending(`no +1 reaction from ${CODEX_LOGIN}, and no Codex review state yet`)
  }
  const state = parseState(latest(states))
  if (!state) return fail('the Codex review state is not valid JSON')
  const review = state.code_review
  if (!review) return fail('the Codex review state has no code review')
  if (review.commit_sha !== headSha) {
    return pending(`Codex reviewed ${String(review.commit_sha).slice(0, 7)}, not the head ${headSha.slice(0, 7)}`)
  }
  if (review.status !== 'completed') return pending(`the Codex review is ${review.status}`)
  if (review.has_unresolved_findings === true) return fail('the Codex review has unresolved findings', { reviewed: true })
  // The receipt is only for the code review. The +1 is for all reviews.
  const security = state.security_review
  const securityOpen = Boolean(security?.status) && (security.status !== 'completed' || security.has_unresolved_findings === true)
  if (!securityOpen && hasCleanReceipt(comments, headSha)) {
    return pass(`no findings in the requested review of ${headSha.slice(0, 7)}`, { reviewed: true })
  }
  if (review.has_unresolved_findings !== false) return pending('the Codex review gives no result yet', { reviewed: true })
  if (!plusOne) return pending(`no +1 reaction from ${CODEX_LOGIN} yet`, { reviewed: true })
  return pass(`+1, reviewed ${headSha.slice(0, 7)}`, { reviewed: true })
}

// The GraphQL fields of a pull request and of its head commit that readHeadTime
// needs.
export const HEAD_TIME_PULL_FIELDS = `createdAt headRefOid headRefName headRepository { nameWithOwner }
      timelineItems(last: 10, itemTypes: [READY_FOR_REVIEW_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]) { nodes {
        ... on ReadyForReviewEvent { createdAt }
        ... on HeadRefForcePushedEvent { createdAt }
      } }`
export const HEAD_TIME_COMMIT_FIELDS = 'committedDate checkSuites(first: 20) { nodes { createdAt } }'

// The time in milliseconds from which Codex can review the head commit.
// pushTime: the result of pushTimeOf. Without it, the time is an estimate:
// GitHub creates the first check suites of a commit at its first push. The
// estimate is too early when the commit is older than its push to this branch,
// for example because another branch had it before.
export function headTimeOf(pr, commit, pushTime = null) {
  const times = [pr.createdAt, ...pr.timelineItems.nodes.map((n) => n.createdAt)].map((t) => Date.parse(t))
  if (pushTime !== null) times.push(pushTime)
  else {
    const suites = (commit?.checkSuites?.nodes ?? []).map((s) => Date.parse(s.createdAt))
    times.push(Date.parse(commit?.committedDate))
    if (suites.length > 0) times.push(Math.min(...suites))
  }
  return Math.max(...times.filter((t) => !Number.isNaN(t)))
}

// activities: the REST activities of the head branch. The time in milliseconds
// of the latest push that made headSha the head, or null when no activity has it.
export function pushTimeOf(activities, headSha) {
  const times = activities.filter((a) => a.after === headSha).map((a) => Date.parse(a.timestamp)).filter((t) => !Number.isNaN(t))
  return times.length > 0 ? Math.max(...times) : null
}

// Reads the time from which Codex can review the head commit (see headTimeOf).
// GitHub gives no activities when the head repository is deleted or not
// readable, or when the branch is deleted. The estimate is then used.
export async function readHeadTime(pr) {
  let pushTime = null
  if (pr.headRepository) {
    try {
      const ref = encodeURIComponent(`refs/heads/${pr.headRefName}`)
      pushTime = pushTimeOf(JSON.parse(await gh(['api', `repos/${pr.headRepository.nameWithOwner}/activity?per_page=100&ref=${ref}`])), pr.headRefOid)
    } catch {
      // Use the estimate.
    }
  }
  return headTimeOf(pr, pr.commits.nodes[0]?.commit, pushTime)
}

// Whether a comment "@codex review" is necessary. codex: the result of
// evaluateCodex. inUse: true when Codex reviews pull requests in the
// repository. headTime: the result of readHeadTime. requester: the login
// that posts the comment (see readRequester).
//
// null: no request is necessary. `blocked`: a request does not help. Else `at`
// is the time from which the comment is due, and `due` is true from that time.
export function codexRequestOf({ codex, comments, headSha, headTime, inUse, isDraft, requester, now = Date.now() }) {
  if (codex.ok || !codex.pending || isDraft || !inUse) return null
  const state = latest(statesOf(comments))
  const parsed = state ? parseState(state) : null
  if (parsed?.security_review?.commit_sha === headSha && parsed.security_review.has_unresolved_findings === true) {
    return { blocked: 'the Codex security review has unresolved findings' }
  }
  if (!requester) return { blocked: 'gh has no human account that can request a Codex review' }
  if (requester.endsWith('[bot]')) {
    return { blocked: `Codex does not accept a review request from the bot account ${requester}` }
  }
  const requests = comments.filter((c) => !isCodex(c.user?.login) && REQUEST.test(c.body ?? '') && Date.parse(c.created_at) >= headTime)
  const own = requests.filter((c) => c.user?.login === requester)
  if (own.length > 0) {
    const last = Math.max(...own.map((c) => Date.parse(c.created_at)))
    const answers = comments
      .filter((c) => isCodex(c.user?.login) && !CODEX_STATE.test(c.body ?? '') && Date.parse(c.created_at) >= last)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    if (CODEX_SETUP.test(answers[0]?.body ?? '')) return { blocked: `Codex refused the review request of ${requester}` }
    if (own.length >= MAX_REQUESTS && now - last >= QUIET_MS) return { blocked: `Codex did not complete ${own.length} requested reviews` }
  }
  const review = parsed?.code_review
  const running = review?.commit_sha === headSha && !['completed', 'failed'].includes(review.status)
  const activity = Math.max(headTime, state ? timeOf(state) : 0, ...requests.map((c) => Date.parse(c.created_at)))
  const at = activity + (running ? STUCK_MS : QUIET_MS)
  return { at: new Date(at).toISOString(), due: now >= at && own.length < MAX_REQUESTS }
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

// Reads the evidence for the Codex condition. `inUse` is false when Codex did
// nothing on the pull request and nothing on the latest pull requests of the
// repository. `codex` waives the review for this reason only after the grace
// period. history: a cache of the repository queries.
export async function readCodex({ target, createdAt, headSha, reactions, comments, history }) {
  let inUse = hasCodexActivity(reactions, comments)
  if (!inUse) {
    const key = target.repo.toLowerCase()
    if (!history.has(key)) {
      history.set(key, gh(['api', 'graphql', '-f', `query=${CODEX_HISTORY_QUERY}`, '-f', `owner=${target.owner}`, '-f', `name=${target.name}`])
        .then((out) => codexReviewsRepo(JSON.parse(out).data.repository.pullRequests.nodes)))
    }
    inUse = await history.get(key)
  }
  const configured = inUse || Date.now() - Date.parse(createdAt) < CODEX_GRACE_MS
  return { inUse, codex: evaluateCodex(reactions, comments, headSha, configured) }
}

// The login of the human account that posts the requests, or null when gh cannot
// read it. A GitHub App has the suffix [bot], for example when GH_TOKEN is its
// token.
export async function readRequester() {
  try {
    return JSON.parse(await gh(['api', 'graphql', '-f', 'query={ viewer { login } }'], HUMAN_ENV)).data.viewer.login
  } catch {
    return null
  }
}

// Posts the request from the human account, and returns the URL of the comment.
export async function postCodexRequest(target) {
  return JSON.parse(await gh(['api', `repos/${target.repo}/issues/${target.number}/comments`, '-f', `body=${CODEX_REQUEST}`], HUMAN_ENV)).html_url
}

const PULL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url state isDraft
      ${HEAD_TIME_PULL_FIELDS}
      commits(last: 1) { nodes { commit { ${HEAD_TIME_COMMIT_FIELDS} } } }
    }
  }
}`

async function requestOne(target, requester) {
  const out = await gh(['api', 'graphql', '-f', `query=${PULL_QUERY}`, '-f', `owner=${target.owner}`, '-f', `name=${target.name}`, '-F', `number=${target.number}`])
  const pr = JSON.parse(out).data.repository?.pullRequest
  if (!pr) throw new Error(`${target.repo}#${target.number} was not found`)
  const headSha = pr.headRefOid
  const base = { url: pr.url, headSha }
  if (pr.state !== 'OPEN') return { ...base, outcome: 'not_needed', detail: `the pull request is ${pr.state.toLowerCase()}` }
  const [reactions, comments] = await Promise.all([
    apiAll(`repos/${target.repo}/issues/${target.number}/reactions?per_page=100`),
    apiAll(`repos/${target.repo}/issues/${target.number}/comments?per_page=100`),
  ])
  const { codex, inUse } = await readCodex({ target, createdAt: pr.createdAt, headSha, reactions, comments, history: new Map() })
  const headTime = await readHeadTime(pr)
  const request = codexRequestOf({ codex, comments, headSha, headTime, inUse, isDraft: pr.isDraft, requester })
  const result = { ...base, codex }
  if (!request) {
    const why = codex.ok || !codex.pending ? codex.detail : pr.isDraft ? 'the pull request is a draft' : 'Codex does not review pull requests in the repository'
    return { ...result, outcome: 'not_needed', detail: why }
  }
  if (request.blocked) return { ...result, outcome: 'blocked', detail: request.blocked }
  if (request.due) return { ...result, outcome: 'requested', detail: codex.detail, commentUrl: await postCodexRequest(target) }
  return { ...result, outcome: 'waiting', detail: codex.detail, requestAt: request.at, started: hasStarted(comments, headSha) }
}

// True when the latest review state is for the head commit. A failed review does
// not count: Codex does not continue it, so a request can become due.
function hasStarted(comments, headSha) {
  const state = latest(statesOf(comments))
  const review = state ? parseState(state)?.code_review : undefined
  return review?.commit_sha === headSha && review.status !== 'failed'
}

const USAGE = 'usage: codex-review.mjs request [--wait [<seconds>]] <PR_URL>...'

export function parseRequestArgs(argv) {
  const [command, ...rest] = argv
  if (command !== 'request') throw new Error(USAGE)
  const targets = new Map()
  let wait = 0
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--wait') {
      wait = /^\d+$/.test(rest[i + 1] ?? '') ? Number(rest[++i]) : 540
      continue
    }
    const target = parsePullUrl(rest[i])
    if (!target) throw new Error(`${USAGE}\nnot a pull request URL: ${rest[i]}`)
    targets.set(`${target.repo.toLowerCase()}#${target.number}`, target)
  }
  if (targets.size === 0) throw new Error(`${USAGE}\nno pull request URL`)
  return { wait, targets: [...targets.values()] }
}

async function main(argv) {
  let args
  try {
    args = parseRequestArgs(argv)
  } catch (error) {
    console.error(error.message)
    return 2
  }
  const end = Date.now() + args.wait * 1000
  const requester = await readRequester()
  const evaluate = (target) => requestOne(target, requester).catch((error) => ({
    url: `https://github.com/${target.repo}/pull/${target.number}`,
    outcome: 'error',
    detail: error.message,
  }))
  const pullRequests = await Promise.all(args.targets.map(async (target) => {
    for (;;) {
      const result = await evaluate(target)
      const left = end - Date.now()
      if (result.outcome !== 'waiting' || result.started || left <= 0) return result
      await sleep(Math.min(15 * 1000, left))
    }
  }))
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), pullRequests }, null, 2))
  return pullRequests.some((p) => p.outcome === 'error') ? 1 : 0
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
