import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CODEX_LOGIN,
  codexRequestOf,
  codexReviewsRepo,
  evaluateCodex,
  hasCodexActivity,
  headTimeOf,
  parsePullUrl,
  parseRequestArgs,
  pushTimeOf,
} from './codex-review.mjs'

const HEAD = 'd8773a000f58cf40d5cbd88741873ef0711be90c'
const OLD = '1a60882365c1ff7fb8a32356c5f8d6973bb243af'
const SCRIPT = fileURLToPath(new URL('./codex-review.mjs', import.meta.url))

function codexState(review, updatedAt = '2026-12-10T01:19:41Z') {
  const state = { code_review: review, security_review: { commit_sha: null, status: null } }
  return {
    user: { login: CODEX_LOGIN },
    updated_at: updatedAt,
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->\n\n<details>`,
  }
}

const clean = { commit_sha: HEAD, has_any_findings: false, has_unresolved_findings: false, status: 'completed' }
const plusOne = [{ content: '+1', user: { login: CODEX_LOGIN } }]

test('parsePullUrl accepts only pull request URLs', () => {
  assert.deepEqual(parsePullUrl('https://github.com/o/r/pull/12'), { owner: 'o', name: 'r', repo: 'o/r', number: 12 })
  assert.equal(parsePullUrl('https://github.com/o/r/pull/12/files').number, 12)
  assert.equal(parsePullUrl('https://github.com/o/r/issues/12'), null)
  assert.equal(parsePullUrl('12'), null)
})

test('codex: needs a +1 and a clean review of the head commit', () => {
  assert.equal(evaluateCodex(plusOne, [codexState(clean)], HEAD).ok, true)
  assert.equal(evaluateCodex([], [codexState(clean)], HEAD).ok, false)
  assert.equal(evaluateCodex([{ content: '+1', user: { login: 'someone' } }], [codexState(clean)], HEAD).ok, false)
  assert.match(evaluateCodex(plusOne, [codexState({ ...clean, commit_sha: OLD })], HEAD).detail, /not the head/)
  assert.equal(evaluateCodex(plusOne, [codexState({ ...clean, has_unresolved_findings: true })], HEAD).ok, false)
  assert.equal(evaluateCodex(plusOne, [], HEAD).ok, false)
  // The latest review state decides.
  const states = [codexState({ ...clean, commit_sha: OLD }, '2026-12-10T02:00:00Z'), codexState(clean, '2026-12-10T01:00:00Z')]
  assert.equal(evaluateCodex(plusOne, states, HEAD).ok, false)
})

test('codex: a review that is not finished on the head commit is pending', () => {
  // Codex did not review the head commit yet.
  assert.equal(evaluateCodex(plusOne, [codexState({ ...clean, commit_sha: OLD })], HEAD).pending, true)
  assert.equal(evaluateCodex([], [], HEAD).pending, true)
  assert.equal(evaluateCodex(plusOne, [codexState({ ...clean, status: 'in_progress' })], HEAD).pending, true)
  // A clean review without the +1 yet.
  assert.equal(evaluateCodex([], [codexState(clean)], HEAD).pending, true)
  // Findings on the head commit need a repair.
  assert.equal(evaluateCodex([], [codexState({ ...clean, has_unresolved_findings: true })], HEAD).pending, undefined)
  assert.equal(evaluateCodex(plusOne, [], HEAD).pending, undefined)
})

function codexComment(body, createdAt) {
  return { user: { login: CODEX_LOGIN }, created_at: createdAt, updated_at: createdAt, body }
}

const LIMITS = [
  'You have reached your Codex usage limits for code reviews. You can see your limits in the [Codex usage dashboard](https://chatgpt.com/codex/cloud/settings/usage).',
  'Codex usage limits have been reached for code reviews. Please check with the admins of this repo to increase the limits by adding credits.',
]
const SETUP = 'To use Codex here, [create an environment for this repo](https://chatgpt.com/codex/cloud/settings/environments).'

test('codex: a usage limit waives the review', () => {
  const failed = codexState({ ...clean, has_any_findings: true, has_unresolved_findings: true, status: 'failed' }, '2026-12-10T01:00:00Z')
  // A failed review without the notice is not waived.
  assert.equal(evaluateCodex([], [failed], HEAD).pending, true)
  for (const body of LIMITS) {
    const notice = codexComment(body, '2026-12-10T01:00:02Z')
    const result = evaluateCodex([], [failed, notice], HEAD)
    assert.deepEqual([result.ok, result.waived], [true, 'usage_limit'])
    assert.equal(evaluateCodex([], [notice], HEAD).ok, true)
    // Codex does not answer each new commit.
    const old = codexState({ ...clean, commit_sha: OLD }, '2026-12-10T01:00:00Z')
    assert.equal(evaluateCodex([], [old, notice], HEAD).waived, 'usage_limit')
    // Codex started a review after the notice.
    const running = codexState({ ...clean, status: 'in_progress' }, '2026-12-10T02:00:00Z')
    assert.equal(evaluateCodex([], [running, notice], HEAD).pending, true)
    // A completed review of the head commit decides.
    const findings = codexState({ ...clean, has_unresolved_findings: true }, '2026-12-10T01:00:00Z')
    assert.equal(evaluateCodex([], [findings, notice], HEAD).ok, false)
    // Only a notice from Codex counts, and only as the start of the comment.
    assert.equal(evaluateCodex([], [failed, { ...notice, user: { login: 'someone' } }], HEAD).ok, false)
    assert.equal(evaluateCodex([], [failed, { ...notice, body: `The text "${body}" is wrong` }], HEAD).ok, false)
  }
})

test('codex: a repository without Codex reviews waives the review', () => {
  const result = evaluateCodex([], [], HEAD, false)
  assert.deepEqual([result.ok, result.waived], [true, 'not_configured'])
  // A setup notice is not a review.
  assert.equal(evaluateCodex([], [codexComment(SETUP, '2026-12-10T01:00:00Z')], HEAD, false).ok, true)
  // Codex works on this pull request.
  const eyes = [{ content: 'eyes', user: { login: CODEX_LOGIN } }]
  assert.equal(hasCodexActivity(eyes, []), true)
  assert.equal(evaluateCodex(eyes, [], HEAD, false).pending, true)
  assert.equal(evaluateCodex([], [codexState({ ...clean, commit_sha: OLD })], HEAD, false).pending, true)
})

test('codexReviewsRepo: Codex answered a recent pull request', () => {
  const now = Date.parse('2026-12-30T00:00:00Z')
  const pull = (login, body, createdAt = '2026-12-20T00:00:00Z') => ({ createdAt, comments: { nodes: [{ author: { login }, body }] }, reviews: { nodes: [] } })
  const codex = 'chatgpt-codex-connector'
  assert.equal(codexReviewsRepo([], now), false)
  assert.equal(codexReviewsRepo([pull('someone', 'x'), pull(codex, LIMITS[0])], now), true)
  assert.equal(codexReviewsRepo([pull(codex, SETUP)], now), false)
  assert.equal(codexReviewsRepo([pull(codex, LIMITS[0], '2026-10-01T00:00:00Z')], now), false)
  const reviewed = { createdAt: '2026-12-20T00:00:00Z', comments: { nodes: [] }, reviews: { nodes: [{ author: { login: codex }, body: 'Codex Review' }, { author: null, body: '' }] } }
  assert.equal(codexReviewsRepo([reviewed], now), true)
})

const receipt = (sha, createdAt = '2026-12-10T01:30:00Z', text = "Didn't find any major issues. Swish!") =>
  codexComment(`<!-- codex-review-receipt:v1 -->\n\nCodex Review: ${text}\n\n**Reviewed commit:** \`${sha.slice(0, 10)}\`\n`, createdAt)

test('codex: a clean answer to a review request replaces the +1', () => {
  // Codex left these states after a requested review, without a +1.
  const noResult = codexState({ ...clean, has_any_findings: null, has_unresolved_findings: null })
  const resolved = codexState({ ...clean, has_any_findings: true })
  for (const state of [noResult, resolved]) {
    assert.equal(evaluateCodex([], [state, receipt(HEAD)], HEAD).ok, true)
    assert.equal(evaluateCodex([], [state], HEAD).pending, true)
    assert.equal(evaluateCodex([], [state, receipt(OLD)], HEAD).pending, true)
    assert.equal(evaluateCodex([], [state, { ...receipt(HEAD), user: { login: 'someone' } }], HEAD).pending, true)
    assert.equal(evaluateCodex([], [state, receipt(HEAD, undefined, 'Here are some suggestions.')], HEAD).pending, true)
  }
  // The review state still decides.
  assert.equal(evaluateCodex([], [codexState({ ...clean, has_unresolved_findings: true }), receipt(HEAD)], HEAD).pending, undefined)
  assert.equal(evaluateCodex([], [codexState({ ...clean, commit_sha: OLD }), receipt(HEAD)], HEAD).ok, false)
  // The receipt does not cover the security review.
  const security = (review) => {
    const state = { code_review: clean, security_review: { commit_sha: HEAD, ...review } }
    return { ...noResult, body: `<!-- codex-review-state:v1 ${JSON.stringify(state)} -->` }
  }
  assert.equal(evaluateCodex([], [security({ status: 'running' }), receipt(HEAD)], HEAD).pending, true)
  assert.equal(evaluateCodex([], [security({ status: 'completed', has_unresolved_findings: true }), receipt(HEAD)], HEAD).ok, false)
  assert.equal(evaluateCodex([], [security({ status: 'completed', has_unresolved_findings: null }), receipt(HEAD)], HEAD).ok, true)
})

test('headTimeOf: the latest event that lets Codex review the head commit', () => {
  const pr = (...times) => ({ createdAt: '2026-12-10T01:00:00Z', timelineItems: { nodes: times.map((createdAt) => ({ createdAt })) } })
  const commit = (committedDate, ...suites) => ({ committedDate, checkSuites: { nodes: suites.map((createdAt) => ({ createdAt })) } })
  const time = (...args) => new Date(headTimeOf(...args)).toISOString()
  assert.equal(time(pr(), commit('2026-12-10T00:00:00Z')), '2026-12-10T01:00:00.000Z')
  // Ready for review, or a force push.
  assert.equal(time(pr('2026-12-10T03:00:00Z'), commit('2026-12-10T00:00:00Z')), '2026-12-10T03:00:00.000Z')
  // A push: the first check suite, not a later one.
  assert.equal(time(pr(), commit('2026-12-10T00:00:00Z', '2026-12-10T05:00:00Z', '2026-12-10T02:00:00Z')), '2026-12-10T02:00:00.000Z')
  assert.equal(time(pr(), undefined), '2026-12-10T01:00:00.000Z')
  // The known time of the push replaces the times of the commit, which can be
  // earlier or later. The events of the pull request still count.
  const push = Date.parse('2026-12-10T04:00:00Z')
  assert.equal(time(pr(), commit('2026-12-10T00:00:00Z', '2026-12-10T02:00:00Z'), push), '2026-12-10T04:00:00.000Z')
  assert.equal(time(pr(), commit('2026-12-11T00:00:00Z'), push), '2026-12-10T04:00:00.000Z')
  assert.equal(time(pr('2026-12-10T05:00:00Z'), commit('2026-12-10T00:00:00Z'), push), '2026-12-10T05:00:00.000Z')
})

test('pushTimeOf: the latest push of the head commit', () => {
  const activity = (after, timestamp) => ({ after, timestamp })
  const activities = [activity(HEAD, '2026-12-10T04:00:00Z'), activity(OLD, '2026-12-10T03:00:00Z'), activity(HEAD, '2026-12-10T02:00:00Z')]
  assert.equal(pushTimeOf(activities, HEAD), Date.parse('2026-12-10T04:00:00Z'))
  assert.equal(pushTimeOf([activity(OLD, '2026-12-10T03:00:00Z')], HEAD), null)
  assert.equal(pushTimeOf([], HEAD), null)
})

test('codexRequestOf: asks when Codex is quiet on the head commit', () => {
  const headTime = Date.parse('2026-12-10T02:00:00Z')
  const at = (minutes) => headTime + minutes * 60_000
  const iso = (minutes) => new Date(at(minutes)).toISOString()
  const ask = (comments, minutes, overrides = {}) => codexRequestOf({
    codex: evaluateCodex([], comments, HEAD), comments, headSha: HEAD, headTime, inUse: true, isDraft: false, requester: 'me', now: at(minutes), ...overrides,
  })
  const mine = (minutes, login = 'me', body = '@codex review') => ({ user: { login }, created_at: iso(minutes), updated_at: iso(minutes), body })

  // No reaction to the pull request.
  assert.deepEqual(ask([], 4), { at: iso(5), due: false })
  assert.equal(ask([], 5).due, true)
  // No reaction to a push.
  const old = codexState({ ...clean, commit_sha: OLD }, '2026-12-10T01:00:00Z')
  assert.equal(ask([old], 5).due, true)
  // A review that runs, is stuck, or failed.
  const running = codexState({ ...clean, status: 'running' }, iso(1))
  assert.equal(ask([running], 30).due, false)
  assert.equal(ask([running], 31).due, true)
  assert.equal(ask([codexState({ ...clean, status: 'failed' }, iso(1))], 6).due, true)
  // Completed, but without a +1.
  assert.equal(ask([codexState({ ...clean, has_any_findings: true }, iso(1))], 6).due, true)

  // Not necessary.
  assert.equal(ask([], 60, { isDraft: true }), null)
  assert.equal(ask([], 60, { inUse: false }), null)
  assert.equal(ask([codexComment(LIMITS[0], iso(1))], 60), null)
  assert.equal(ask([codexState({ ...clean, has_unresolved_findings: true }, iso(1))], 60), null)
  assert.equal(ask([codexState(clean, iso(1)), receipt(HEAD)], 60), null)

  // A request restarts the time, also one of another person. At most two.
  assert.deepEqual(ask([mine(5)], 9), { at: iso(10), due: false })
  assert.equal(ask([mine(5)], 10).due, true)
  assert.equal(ask([mine(5, 'other')], 9).due, false)
  assert.equal(ask([mine(5), mine(10)], 14).due, false)
  assert.match(ask([mine(5), mine(10)], 15).blocked, /2 requested reviews/)
  assert.equal(ask([mine(1, 'other'), mine(2, 'other'), mine(3, 'other')], 60).due, true)
  // Requests for an older commit, and other mentions, do not count.
  assert.equal(ask([mine(-30), mine(-20)], 5).due, true)
  assert.equal(ask([mine(4, 'me', '@codex security review'), mine(4, 'me', 'I wrote "@codex review"')], 5).due, true)

  // From the time `at`, a request is due or blocked. merge-thread-prs relies on
  // this to check a passed time only one time.
  for (const comments of [[], [mine(0)], [mine(0), mine(6)], [running], [mine(0), mine(6), running]]) {
    const { at: time } = ask(comments, 7)
    const later = ask(comments, (Date.parse(time) - headTime) / 60_000)
    assert.ok(later.due === true || later.blocked, JSON.stringify(later))
  }
  // Codex does not accept requests of the account.
  assert.match(ask([], 60, { requester: 'my-app[bot]' }).blocked, /bot account/)
  assert.match(ask([], 60, { requester: null }).blocked, /no human account/)
  assert.match(ask([mine(5), codexComment(SETUP, iso(6))], 60).blocked, /refused/)
  assert.equal(ask([codexComment(SETUP, iso(1))], 60).due, true)
})

test('parseRequestArgs', () => {
  const url = 'https://github.com/o/r/pull/1'
  assert.equal(parseRequestArgs(['request', url, url]).targets.length, 1)
  assert.equal(parseRequestArgs(['request', url]).wait, 0)
  assert.equal(parseRequestArgs(['request', '--wait', url]).wait, 540)
  assert.equal(parseRequestArgs(['request', '--wait', '60', url]).wait, 60)
  for (const argv of [[], ['request'], ['post', url], ['request', '12']]) assert.throws(() => parseRequestArgs(argv), /usage/)
})

test('request posts one comment from the human account, and only when it is due', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-review-'))
  try {
    const log = join(dir, 'log')
    writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2).join(' ')
const created = process.env.TEST_CREATED
const out = (value) => console.log(JSON.stringify(value))
const human = process.env.GH_BOT_AUTH === '0'
if (args.includes('viewer')) out({ data: { viewer: { login: human ? process.env.TEST_VIEWER : 'my-app[bot]' } } })
else if (args.includes('pullRequests(first')) out({ data: { repository: { pullRequests: { nodes: [{ createdAt: created, comments: { nodes: [{ body: 'x', author: { login: 'chatgpt-codex-connector' } }] }, reviews: { nodes: [] } }] } } } })
else if (args.includes('graphql')) out({ data: { repository: { pullRequest: { url: 'https://github.com/o/r/pull/1', state: 'OPEN', isDraft: false, headRefOid: '${HEAD}', headRefName: 'fix/a', headRepository: { nameWithOwner: 'fork/r' }, createdAt: created, timelineItems: { nodes: [] }, commits: { nodes: [{ commit: { committedDate: created, checkSuites: { nodes: [] } } }] } } } } })
else if (args.includes('/activity')) {
  if (!process.env.TEST_PUSHED || !args.includes('repos/fork/r/activity') || !args.includes('ref=refs%2Fheads%2Ffix%2Fa')) process.exit(1)
  out([{ after: '${HEAD}', timestamp: process.env.TEST_PUSHED }])
}
else if (args.includes('--paginate')) out([args.includes('/comments') ? JSON.parse(process.env.TEST_COMMENTS) : []])
else {
  appendFileSync(${JSON.stringify(log)}, (human ? 'human: ' : 'bot: ') + args + '\\n')
  out({ html_url: 'https://github.com/o/r/pull/1#issuecomment-1' })
}
`)
    chmodSync(join(dir, 'gh'), 0o755)
    writeFileSync(log, '')
    const request = (minutes, viewer = 'me', comments = [], options = [], pushed = '') => {
      const env = { ...process.env, PATH: dir + delimiter + process.env.PATH, TEST_VIEWER: viewer, TEST_PUSHED: pushed, TEST_COMMENTS: JSON.stringify(comments), GH_BOT_AUTH: '1', TEST_CREATED: new Date(Date.now() - minutes * 60_000).toISOString() }
      const result = spawnSync(process.execPath, [SCRIPT, 'request', ...options, 'https://github.com/o/r/pull/1'], { env, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout).pullRequests[0]
    }
    assert.equal(request(1).outcome, 'waiting')
    assert.equal(request(60, 'my-app[bot]').outcome, 'blocked')
    assert.equal(readFileSync(log, 'utf8'), '')
    const result = request(60)
    assert.deepEqual([result.outcome, result.commentUrl], ['requested', 'https://github.com/o/r/pull/1#issuecomment-1'])
    assert.equal(readFileSync(log, 'utf8'), 'human: api repos/o/r/issues/1/comments -f body=@codex review\n')
    // --wait stops when a review of the head commit runs, but not when the
    // review failed: its request is due 5 minutes after the failure.
    writeFileSync(log, '')
    const review = (status) => codexState({ commit_sha: HEAD, status }, new Date(Date.now() - (5 * 60 - 2) * 1000).toISOString())
    const running = request(60, 'me', [review('in_progress')], ['--wait', '4'])
    assert.deepEqual([running.outcome, running.started], ['waiting', true])
    assert.equal(readFileSync(log, 'utf8'), '')
    assert.equal(request(60, 'me', [review('failed')], ['--wait', '4']).outcome, 'requested')
    assert.equal(readFileSync(log, 'utf8'), 'human: api repos/o/r/issues/1/comments -f body=@codex review\n')
    // The requests for the previous head do not count for a head commit that
    // was pushed later. Without the time of the push, the estimate counts them.
    const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString()
    const mine = [40, 30].map((minutes) => ({ user: { login: 'me' }, created_at: ago(minutes), updated_at: ago(minutes), body: '@codex review' }))
    assert.equal(request(60, 'me', mine, [], ago(10)).outcome, 'requested')
    assert.equal(request(60, 'me', mine, [], ago(35)).outcome, 'requested')
    assert.equal(request(60, 'me', mine, [], ago(2)).outcome, 'waiting')
    assert.equal(request(60, 'me', mine).outcome, 'blocked')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
