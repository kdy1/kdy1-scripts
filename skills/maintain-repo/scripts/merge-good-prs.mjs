// Finds the open pull requests that the merge-good-prs task of $maintain-repo
// can merge, and squash-merges them.
//
// Usage:
//   node <SKILL_DIR>/scripts/merge-good-prs.mjs check [--ignore-codspeed <number>=<key>]...
//   node <SKILL_DIR>/scripts/merge-good-prs.mjs merge [--ignore-codspeed <number>=<key>]...
//
// The script works only on the GitHub repository of the Git checkout in the
// current directory. It has no option to select another repository, and it
// ignores the GH_REPO environment variable.
//
// `check` only reads. `merge` evaluates the pull requests in the same way and
// then merges each good pull request. A pull request is good when all of these
// conditions are true:
//
// - state: it is open, it is not a draft, and its base is the default branch.
// - author: the author is a user (not a bot) with write access to the
//   repository (the write, maintain, or admin role).
// - codex: chatgpt-codex-connector[bot] put a +1 reaction on the pull request,
//   and its review state says that it completed the review of the head commit
//   with no unresolved findings.
// - codspeed: the CodSpeed result for the head commit shows no regressed
//   benchmark, or CodSpeed did not run on the head commit. See
//   evaluateCodspeed.
//
// A pull request that fails only the codspeed condition, with a complete list
// of regressed benchmarks, gets `codspeedReview`: the regressed benchmarks,
// the changed files, and a `key`. The agent decides whether the regressions
// are related to the change. `--ignore-codspeed <number>=<key>` makes the
// codspeed condition pass for that pull request, but only while the key
// matches: the key changes when the head commit or the set of regressed
// benchmarks changes.
//
// The script prints one JSON object to stdout. It exits with 0 when all
// queries succeed (and, for `merge`, every good pull request merged), with 1
// when a good pull request did not merge, and with 2 when a query failed. A
// failed query never gives a partial result.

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
const CODSPEED_MARKER = '<!-- __CODSPEED_PERFORMANCE_REPORT_COMMENT__ -->'
const CONCURRENCY = 8

function pass(detail) {
  return { ok: true, detail }
}

function fail(detail) {
  return { ok: false, detail }
}

function latest(comments) {
  return [...comments].sort((a, b) => Date.parse(b.updated_at ?? b.created_at) - Date.parse(a.updated_at ?? a.created_at))[0]
}

// pr: an item of the REST pulls API.
export function evaluateState(pr, defaultBranch) {
  if (pr.state !== 'open') return fail(`the pull request is ${pr.state}`)
  if (pr.draft) return fail('the pull request is a draft')
  if (pr.base.ref !== defaultBranch) return fail(`the base is ${pr.base.ref}, not ${defaultBranch}`)
  return pass(`open, base ${defaultBranch}`)
}

// permission: the response of the collaborator permission API, or null when
// the API returned 404.
export function evaluateAuthor(user, permission) {
  if (user.type !== 'User') return fail(`${user.login} is a ${user.type}, not a user`)
  if (!permission) return fail(`${user.login} is not a collaborator`)
  const role = permission.role_name ?? permission.permission
  const canPush = permission.user?.permissions?.push ?? ['admin', 'maintain', 'write'].includes(role)
  if (!canPush) return fail(`${user.login} has the ${role} role, not write access`)
  return pass(`${user.login} (${role})`)
}

// reactions: the +1 reactions of the pull request. comments: its issue
// comments.
export function evaluateCodex(reactions, comments, headSha) {
  if (!reactions.some((r) => r.content === '+1' && r.user?.login === CODEX_LOGIN)) {
    return fail(`no +1 reaction from ${CODEX_LOGIN}`)
  }
  const states = comments.filter((c) => c.user?.login === CODEX_LOGIN && CODEX_STATE.test(c.body ?? ''))
  if (states.length === 0) return fail('no Codex review state')
  let review
  try {
    review = JSON.parse(CODEX_STATE.exec(latest(states).body)[1]).code_review
  } catch {
    return fail('the Codex review state is not valid JSON')
  }
  if (!review) return fail('the Codex review state has no code review')
  if (review.commit_sha !== headSha) {
    return fail(`Codex reviewed ${String(review.commit_sha).slice(0, 7)}, not the head ${headSha.slice(0, 7)}`)
  }
  if (review.status !== 'completed') return fail(`the Codex review is ${review.status}`)
  if (review.has_unresolved_findings !== false) return fail('the Codex review has unresolved findings')
  return pass(`+1, reviewed ${headSha.slice(0, 7)}`)
}

// The regressed benchmarks in a CodSpeed report. A report gives their number
// in a "`❌ 2` regressed benchmarks" badge, and lists them as table rows that
// start with ❌:
//
//   | ❌ | [`` image/compare[P7] ``](https://app.codspeed.io/...?uri=crates%2Fx%2Fbenches%2Fimage.rs%3A%3Aimage%2Fcompare%255BP7%255D) | 1.5 ms | 1.6 ms | -9.45% |
//
// count is the number of regressed benchmarks, or 0. benchmarks has the
// parsed rows. complete is true when benchmarks lists every regressed
// benchmark, so that the agent can review all of them.
export function regressionsIn(text) {
  const badge = Number(/`❌ (\d+)` regressed/.exec(text)?.[1] ?? 0)
  const benchmarks = []
  let rows = 0
  for (const line of text.split('\n')) {
    if (!/^\|\s*❌\s*\|/.test(line)) continue
    rows++
    const row = /^\|\s*❌\s*\|\s*\[(`+)\s*(.*?)\s*\1\]\(([^)\s]*)\)\s*\|([^|]*)\|([^|]*)\|([^|]*)\|\s*$/.exec(line)
    if (!row) continue
    let uri = null
    try {
      uri = new URL(row[3]).searchParams.get('uri')
    } catch {}
    benchmarks.push({
      name: row[2],
      uri,
      file: uri?.includes('::') ? uri.slice(0, uri.indexOf('::')) : null,
      base: row[4].trim(),
      head: row[5].trim(),
      change: row[6].trim(),
    })
  }
  const count = badge > 0 ? badge : rows
  const complete = count > 0 && rows === benchmarks.length && benchmarks.length === count
  return { count, benchmarks, complete }
}

// A regression failure. When the report lists every regressed benchmark, the
// failure has `regression`, which the agent can review.
function regressionFail(detail, source, regressed) {
  const result = fail(detail)
  if (regressed.complete) result.regression = { source, benchmarks: regressed.benchmarks }
  else if (regressed.count > 0) result.detail += '; the report does not list every regressed benchmark'
  else result.detail += '; the report lists no regressed benchmark'
  return result
}

// The key of a CodSpeed review. It changes when the head commit or the set of
// regressed benchmarks changes, so that a decision applies only to the
// regressions that the agent reviewed.
export function regressionKey(headSha, benchmarks) {
  const names = benchmarks.map((b) => b.uri ?? b.name).sort()
  return createHash('sha256').update(JSON.stringify([headSha, names])).digest('hex').slice(0, 16)
}

// The result of the latest CodSpeed comment, or null when no comment reports
// on the head commit. CodSpeed does not always comment, for example when no
// benchmark changed.
function evaluateCodspeedComment(comments, headSha) {
  const reports = comments.filter((c) => c.user?.login === CODSPEED_LOGIN && (c.body ?? '').includes(CODSPEED_MARKER))
  if (reports.length === 0) return null
  const body = latest(reports).body
  const commit = /Comparing <code>[^<]*<\/code> \(([0-9a-f]{7,40})\)/.exec(body)?.[1]
  if (!commit || !headSha.startsWith(commit)) return null
  const heading = /^## Merging this PR will (.+)$/m.exec(body)?.[1].replaceAll('*', '').trim()
  if (!heading) return fail('the CodSpeed comment has an unknown format')
  const regressed = regressionsIn(body)
  if (/regress|degrade/i.test(heading) || regressed.count > 0) {
    return regressionFail(`CodSpeed comment: ${heading}${regressed.count > 0 ? ` (${regressed.count} regressed)` : ''}`, 'comment', regressed)
  }
  if (!/^(not alter performance|improve performance\b)/.test(heading)) {
    return fail(`the CodSpeed comment has an unknown result: ${heading}`)
  }
  return pass(`CodSpeed comment: ${heading}`)
}

// comments: the issue comments of the pull request. checkRuns: the check runs
// of the head commit.
//
// 1. The check run of the CodSpeed app is the main result. CodSpeed creates
//    it for each analysis, also when it does not comment.
// 2. Without a check run, a CodSpeed comment on the head commit is the result.
// 3. Without both, CodSpeed did not run, for example because the change does
//    not touch the benchmarked code. This passes only when every check run of
//    the head commit is complete, and no CodSpeed job ran: a job that ran must
//    give a result, and a running workflow can still start CodSpeed.
export function evaluateCodspeed(comments, checkRuns, headSha) {
  const runs = checkRuns.filter((r) => r.head_sha === headSha)
  const analysis = runs.filter((r) => r.app?.slug === CODSPEED_APP).sort((a, b) => b.id - a.id)[0]
  if (analysis) {
    const title = analysis.output?.title ?? analysis.name
    if (analysis.status !== 'completed') return fail(`the CodSpeed analysis is ${analysis.status}`)
    const regressed = regressionsIn(analysis.output?.summary ?? '')
    if (analysis.conclusion !== 'success' || /regress|degrade/i.test(title) || regressed.count > 0) {
      return regressionFail(`CodSpeed: ${title} (${analysis.conclusion}${regressed.count > 0 ? `, ${regressed.count} regressed` : ''})`, 'check_run', regressed)
    }
    return pass(`CodSpeed: ${title}`)
  }

  const comment = evaluateCodspeedComment(comments, headSha)
  if (comment) return comment

  if (runs.length === 0) return fail('no CodSpeed result, and no check has run on the head commit')
  const running = runs.filter((r) => r.status !== 'completed')
  if (running.length > 0) {
    return fail(`no CodSpeed result yet, and ${running.length} checks are still running: ${running.map((r) => r.name).join(', ')}`)
  }
  const jobs = runs.filter((r) => /codspeed/i.test(r.name))
  const ran = jobs.filter((r) => r.conclusion !== 'skipped')
  if (ran.length > 0) {
    return fail(`no CodSpeed result, but CodSpeed jobs ran: ${ran.map((r) => `${r.name} (${r.conclusion})`).join(', ')}`)
  }
  return pass(`CodSpeed did not run on the head commit${jobs.length > 0 ? ' (its jobs were skipped)' : ''}`)
}

// codspeed: the result of evaluateCodspeed. key: the key of its regression.
// ignoreKey: the key that the agent gave with --ignore-codspeed, or undefined.
// The regressions are ignored only when the agent reviewed the same head
// commit and the same regressed benchmarks.
export function applyCodspeedIgnore(codspeed, key, ignoreKey) {
  if (ignoreKey === undefined) return { codspeed, applied: null }
  if (codspeed.ok) return { codspeed, applied: fail('CodSpeed found no regression to ignore') }
  if (!codspeed.regression) return { codspeed, applied: fail(`the CodSpeed result cannot be reviewed: ${codspeed.detail}`) }
  if (ignoreKey !== key) {
    return { codspeed, applied: fail(`the key ${ignoreKey} does not match ${key}: the head commit or the regressed benchmarks changed`) }
  }
  const names = codspeed.regression.benchmarks.map((b) => b.name).join(', ')
  const detail = `ignored ${codspeed.regression.benchmarks.length} regressed benchmarks that the agent found unrelated to the change (${names}); ${codspeed.detail}`
  return { codspeed: { ok: true, detail, ignored: true, regression: codspeed.regression }, applied: pass(detail) }
}

// GH_REPO would make gh use another repository than the current checkout.
const { GH_REPO: _ignored, ...GH_ENV } = process.env

async function gh(args) {
  try {
    const { stdout } = await execFileAsync('gh', args, { env: GH_ENV, maxBuffer: 256 * 1024 * 1024 })
    return stdout
  } catch (error) {
    const message = `${error.stderr ?? ''}${error.stdout ?? ''}`.trim() || error.message
    throw Object.assign(new Error(`gh ${args.join(' ')}: ${message}`), { output: message })
  }
}

async function api(path) {
  return JSON.parse(await gh(['api', path]))
}

async function apiAll(path) {
  const pages = JSON.parse(await gh(['api', '--paginate', '--slurp', path]))
  return pages.flat()
}

async function checkRunsOf(repo, sha) {
  const pages = JSON.parse(await gh(['api', '--paginate', '--slurp', `repos/${repo}/commits/${sha}/check-runs?per_page=100`]))
  return pages.flatMap((page) => page.check_runs)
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

// The GitHub repository of the checkout in the current directory.
async function resolveRepo() {
  try {
    await execFileAsync('git', ['rev-parse', '--show-toplevel'])
  } catch {
    throw new Error('run this script in a Git checkout of the repository to maintain')
  }
  const view = JSON.parse(await gh(['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef']))
  return { repo: view.nameWithOwner, defaultBranch: view.defaultBranchRef.name }
}

// ignores: a Map from a pull request number to the key of --ignore-codspeed.
export async function evaluate(repo, defaultBranch, ignores = new Map()) {
  const pulls = await apiAll(`repos/${repo}/pulls?state=open&per_page=100`)
  const permissions = new Map()
  const permissionOf = (login) => {
    if (!permissions.has(login)) {
      permissions.set(
        login,
        api(`repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`).catch((error) => {
          if (/HTTP 404/.test(error.output ?? '')) return null
          throw error
        }),
      )
    }
    return permissions.get(login)
  }

  const results = await mapLimit(
    pulls.sort((a, b) => a.number - b.number),
    CONCURRENCY,
    async (pr) => {
      const headSha = pr.head.sha
      const [permission, reactions, comments, checkRuns] = await Promise.all([
        pr.user.type === 'User' ? permissionOf(pr.user.login) : null,
        apiAll(`repos/${repo}/issues/${pr.number}/reactions?content=%2B1&per_page=100`),
        apiAll(`repos/${repo}/issues/${pr.number}/comments?per_page=100`),
        checkRunsOf(repo, headSha),
      ])
      const checks = {
        state: evaluateState(pr, defaultBranch),
        author: evaluateAuthor(pr.user, permission),
        codex: evaluateCodex(reactions, comments, headSha),
        codspeed: evaluateCodspeed(comments, checkRuns, headSha),
      }
      const result = {
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        author: pr.user.login,
        headSha,
        good: false,
        checks,
      }
      // Only a pull request that fails only the codspeed condition needs a
      // review of its regressions.
      const othersPass = Object.entries(checks).every(([name, c]) => name === 'codspeed' || c.ok)
      const key = checks.codspeed.regression ? regressionKey(headSha, checks.codspeed.regression.benchmarks) : null
      if (othersPass && key) {
        const files = await apiAll(`repos/${repo}/pulls/${pr.number}/files?per_page=100`)
        result.codspeedReview = {
          key,
          baseSha: pr.base.sha,
          benchmarks: checks.codspeed.regression.benchmarks,
          changedFiles: files.map((f) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
        }
      }
      const { codspeed, applied } = applyCodspeedIgnore(checks.codspeed, key, ignores.get(pr.number))
      checks.codspeed = codspeed
      if (applied) result.ignoreCodspeed = applied
      result.good = Object.values(checks).every((c) => c.ok)
      return result
    },
  )
  return results
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function merge(repo, pr) {
  const args = ['pr', 'merge', String(pr.number), '--repo', repo, '--squash', '--match-head-commit', pr.headSha]
  let output = ''
  // A merge of an earlier pull request in this run can change the base
  // branch. Try again after a short wait.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      output = (await gh(args)).trim()
      break
    } catch (error) {
      output = error.output ?? error.message
      if (!/Base branch was modified/i.test(output) || attempt === 3) break
      await sleep(2000 * attempt)
    }
  }
  const after = await api(`repos/${repo}/pulls/${pr.number}`)
  if (after.merged) {
    return { outcome: 'merged', mergeCommitSha: after.merge_commit_sha, mergedBy: after.merged_by?.login ?? null }
  }
  return { outcome: 'not_merged', state: after.state, headSha: after.head.sha, error: output }
}

const USAGE = 'usage: merge-good-prs.mjs <check|merge> [--ignore-codspeed <number>=<key>]...'

// The arguments after the command: a Map from a pull request number to the
// key of its CodSpeed review.
export function parseIgnores(args) {
  const ignores = new Map()
  for (let i = 0; i < args.length; i++) {
    const value = args[i] === '--ignore-codspeed' ? args[++i] : args[i].startsWith('--ignore-codspeed=') ? args[i].slice(18) : null
    const match = /^(\d+)=([0-9a-f]{16})$/.exec(value ?? '')
    if (!match) throw new Error(`${USAGE}\ninvalid argument: ${args[i] ?? ''}`)
    const number = Number(match[1])
    if (ignores.has(number) && ignores.get(number) !== match[2]) throw new Error(`two keys for pull request #${number}`)
    ignores.set(number, match[2])
  }
  return ignores
}

async function main(argv) {
  const [command, ...rest] = argv
  if (command !== 'check' && command !== 'merge') throw new Error(USAGE)
  const ignores = parseIgnores(rest)

  const { repo, defaultBranch } = await resolveRepo()
  const pullRequests = await evaluate(repo, defaultBranch, ignores)
  const open = new Set(pullRequests.map((p) => p.number))
  const missing = [...ignores.keys()].filter((n) => !open.has(n))
  if (missing.length > 0) throw new Error(`--ignore-codspeed names pull requests that are not open: ${missing.map((n) => `#${n}`).join(', ')}`)
  let exitCode = 0
  if (command === 'merge') {
    // Merge one at a time: each merge changes the base branch.
    for (const pr of pullRequests.filter((p) => p.good)) {
      pr.merge = await merge(repo, pr)
      if (pr.merge.outcome !== 'merged') exitCode = 1
    }
  }
  const good = pullRequests.filter((p) => p.good).length
  // The pull requests whose regressions the agent must still review.
  const codspeedReview = pullRequests.filter((p) => p.codspeedReview && !p.checks.codspeed.ok).map((p) => p.number)
  console.log(JSON.stringify({ command, repo, defaultBranch, open: pullRequests.length, good, codspeedReview, pullRequests }, null, 2))
  return exitCode
}

// import.meta.url is the real path; argv[1] may run through a symlinked skill directory.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error(error.message)
      process.exitCode = 2
    },
  )
}
