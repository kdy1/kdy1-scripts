import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CODSPEED_APP,
  CODSPEED_LOGIN,
  applyCodspeedAccept,
  codspeedKey,
  evaluateCi,
  evaluateCodspeed,
  evaluateConflict,
  nextDelay,
  parseArgs,
  planMerges,
  repairBatchOf,
  reportOf,
  shouldDisableAutoMerge,
  verdictOf,
  waitDone,
  waitModeOf,
  wakesWatch,
} from './merge-thread-prs.mjs'

const HEAD = 'd8773a000f58cf40d5cbd88741873ef0711be90c'
const OLD = '1a60882365c1ff7fb8a32356c5f8d6973bb243af'
const SCRIPT = fileURLToPath(new URL('./merge-thread-prs.mjs', import.meta.url))

const REGRESSED = '| ❌ | [`` image/compare[P7] ``](https://app.codspeed.io/o/r/runs/1?uri=benches%2Fimage.rs%3A%3Acompare) | 1.5 ms | 1.6 ms | -9.45% |'
const IMPROVED = '| ⚡ | [`` parse/large ``](https://app.codspeed.io/o/r/runs/1?uri=benches%2Fparse.rs%3A%3Alarge) | 10 ms | 5 ms | +100% |'

function codspeedComment(lines, commit = HEAD.slice(0, 7)) {
  return {
    user: { login: CODSPEED_LOGIN },
    updated_at: '2026-12-10T01:21:15Z',
    html_url: 'https://github.com/o/r/pull/1#issuecomment-1',
    body: [
      '<!-- __CODSPEED_PERFORMANCE_REPORT_COMMENT__ -->',
      ...lines,
      '',
      `<sub>Comparing <code>t3/fix</code> (${commit}) with <code>main</code> (4fe6a98)</sub>`,
    ].join('\n'),
  }
}

function run(overrides = {}) {
  return { id: 1, name: 'build', head_sha: HEAD, status: 'completed', conclusion: 'success', ...overrides }
}

test('reportOf parses regressions and improvements', () => {
  const report = reportOf(['`❌ 1` regressed benchmark', '`⚡ 1` improved benchmark', REGRESSED, IMPROVED].join('\n'))
  assert.equal(report.regressedCount, 1)
  assert.equal(report.improvedCount, 1)
  assert.equal(report.regressions[0].name, 'image/compare[P7]')
  assert.equal(report.regressions[0].change, '-9.45%')
  assert.equal(report.improvements[0].change, '+100%')
  assert.equal(report.regressionsComplete, true)
  assert.equal(reportOf(['`❌ 3` regressed benchmarks', REGRESSED].join('\n')).regressionsComplete, false)
})

test('codspeed: passes without CodSpeed in the repository', () => {
  const result = evaluateCodspeed(false, [], [run({ status: 'in_progress' })], HEAD)
  assert.equal(result.ok, true)
  assert.equal(result.configured, false)
})

test('codspeed: the check run decides', () => {
  const analysis = (o) => run({ id: 9, name: 'CodSpeed Performance Analysis', app: { slug: CODSPEED_APP }, ...o })
  assert.equal(evaluateCodspeed(true, [], [analysis({ output: { title: 'No performance changes' } })], HEAD).ok, true)
  assert.equal(evaluateCodspeed(true, [], [analysis({ status: 'in_progress' })], HEAD).ok, false)
  assert.equal(evaluateCodspeed(true, [], [analysis({ status: 'in_progress' })], HEAD).pending, true)
  const regressed = evaluateCodspeed(true, [], [analysis({ conclusion: 'neutral', output: { title: 'Performance Regression: -3.88%', summary: REGRESSED } })], HEAD)
  assert.equal(regressed.ok, false)
  assert.equal(regressed.review.regressions.length, 1)
  assert.equal(regressed.pending, undefined)
  // A check run is found even when no workflow mentions CodSpeed.
  assert.equal(evaluateCodspeed(false, [], [analysis({ status: 'queued' })], HEAD).ok, false)
})

test('codspeed: a comment on the head commit decides without a check run', () => {
  assert.equal(evaluateCodspeed(true, [codspeedComment(['## Merging this PR will **not alter performance**'])], [run()], HEAD).ok, true)
  const regressed = evaluateCodspeed(true, [codspeedComment(['## Merging this PR will **degrade performance by 9.45%**', '`❌ 1` regressed benchmark', REGRESSED, IMPROVED])], [run()], HEAD)
  assert.equal(regressed.ok, false)
  assert.equal(regressed.review.improvements.length, 1)
  // A comment for another commit is not a result.
  const old = evaluateCodspeed(true, [codspeedComment(['## Merging this PR will **not alter performance**'], OLD.slice(0, 7))], [run({ name: 'codspeed-benchmarks' })], HEAD)
  assert.match(old.detail, /CodSpeed jobs ran/)
})

test('codspeed: without a result, passes only when CodSpeed jobs were skipped', () => {
  assert.equal(evaluateCodspeed(true, [], [run(), run({ id: 2, name: 'codspeed', conclusion: 'skipped' })], HEAD).ok, true)
  assert.equal(evaluateCodspeed(true, [], [run({ status: 'in_progress' })], HEAD).pending, true)
  assert.equal(evaluateCodspeed(true, [], [], HEAD).pending, true)
  assert.equal(evaluateCodspeed(true, [], [run({ name: 'codspeed', conclusion: 'failure' })], HEAD).pending, undefined)
})

test('codspeed: an accepted key applies only to the same regressions', () => {
  const regressions = reportOf(REGRESSED).regressions
  const key = codspeedKey('o/r', 1, HEAD, regressions)
  assert.notEqual(key, codspeedKey('o/r', 1, OLD, regressions))
  assert.notEqual(key, codspeedKey('o/r', 2, HEAD, regressions))
  const result = { ok: false, detail: 'CodSpeed: regression', review: { regressedCount: 1, regressions } }
  assert.equal(applyCodspeedAccept(result, key, new Set([key])).ok, true)
  assert.equal(applyCodspeedAccept(result, key, new Set(['0000000000000000'])).ok, false)
  assert.equal(applyCodspeedAccept({ ok: false, detail: 'pending' }, null, new Set([key])).ok, false)
})

test('ci: every required check must pass', () => {
  const check = (name, conclusion, isRequired = true, status = 'COMPLETED', startedAt = '2026-12-10T01:00:00Z') =>
    ({ __typename: 'CheckRun', name, status, conclusion, isRequired, startedAt })
  assert.equal(evaluateCi([check('lint', 'FAILURE', false)], new Set()).ok, true)
  assert.equal(evaluateCi([check('test', 'SUCCESS'), check('lint', 'SKIPPED')], new Set()).ok, true)
  assert.equal(evaluateCi([check('test', 'FAILURE')], new Set()).ok, false)
  assert.equal(evaluateCi([check('test', null, true, 'IN_PROGRESS')], new Set()).ok, false)
  // Running or missing required checks are pending; a finished failure is not.
  assert.equal(evaluateCi([check('test', null, true, 'IN_PROGRESS')], new Set()).pending, true)
  assert.equal(evaluateCi([], new Set(['test'])).pending, true)
  assert.equal(evaluateCi([check('test', 'FAILURE'), check('lint', null, true, 'QUEUED')], new Set()).pending, undefined)
  // A required check that has not reported fails.
  assert.match(evaluateCi([check('lint', 'SUCCESS', false)], new Set(['test'])).detail, /test \(MISSING\)/)
  // A newer attempt replaces a failed one.
  assert.equal(evaluateCi([check('test', 'FAILURE', true, 'COMPLETED', '2026-12-10T01:00:00Z'), check('test', 'SUCCESS', true, 'COMPLETED', '2026-12-10T02:00:00Z')], new Set()).ok, true)
  assert.equal(evaluateCi([{ __typename: 'StatusContext', context: 'ci/x', state: 'PENDING', isRequired: true }], new Set()).ok, false)
  assert.equal(evaluateCi([{ __typename: 'StatusContext', context: 'ci/x', state: 'SUCCESS', isRequired: true }], new Set()).ok, true)
})

test('ci: a pending condition wakes the PR watch only when every unfinished required check runs', () => {
  const running = { __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: null, isRequired: true }
  assert.equal(evaluateCi([running], new Set()).wakesWatch, true)
  // A required check that did not report can stay missing.
  assert.equal(evaluateCi([], new Set(['test'])).wakesWatch, false)
  assert.equal(evaluateCi([running], new Set(['lint'])).wakesWatch, false)
  // Not pending.
  assert.equal(evaluateCi([{ ...running, status: 'COMPLETED', conclusion: 'FAILURE' }], new Set()).wakesWatch, undefined)
})

test('wakesWatch and waitModeOf', () => {
  const ci = { ok: false, pending: true, wakesWatch: true, detail: 'running' }
  const codex = { ok: false, pending: true, detail: 'no +1 yet' }
  const ok = { ok: true, detail: '' }
  assert.equal(wakesWatch({ codex: ok, ci }), true)
  assert.equal(wakesWatch({ codex, ci }), true)
  assert.equal(wakesWatch({ codex, ci: ok }), false)
  assert.equal(wakesWatch(null), false)
  const p = (verdict, wakes) => ({ verdict, wakesWatch: wakes })
  assert.equal(waitModeOf([p('merge'), p('hold')]), null)
  assert.equal(waitModeOf([p('wait', true), p('hold')]), 'watch')
  assert.equal(waitModeOf([p('wait', true), p('wait', false)]), 'script')
  assert.equal(waitModeOf([p('wait', false)]), 'script')
})

test('repairBatchOf: one repair per stack, lowest layer first', () => {
  const p = (number, base, head, verdict, repo = 'o/r') => ({ url: `u/${number}`, repo, number, baseRefName: base, headRefName: head, verdict })
  const prs = [
    p(1, 'main', 'a', 'merge'),
    p(2, 'a', 'b', 'repair'),
    p(3, 'b', 'c', 'repair'),
    p(4, 'main', 'd', 'repair'),
    p(5, 'main', 'e', 'repair', 'o/other'),
    p(6, 'e', 'f', 'hold', 'o/other'),
  ]
  assert.deepEqual(repairBatchOf(prs), { repairBatch: ['u/2', 'u/4', 'u/5'], repairDeferred: ['u/3'] })

  assert.deepEqual(repairBatchOf([p(1, 'main', 'a', 'merge')]), { repairBatch: [], repairDeferred: [] })

  const cycle = [p(1, 'b', 'a', 'repair'), p(2, 'a', 'b', 'repair')]
  assert.equal(repairBatchOf(cycle).repairBatch.length, 1)
})

// Layers of stack 7 from bottom to top: [number, verdict]. A null verdict is a
// layer that is not a target.
function stackOf(...layers) {
  const pullRequests = layers.filter(([, verdict]) => verdict).map(([number, verdict]) => (
    { url: `u/${number}`, repo: 'o/r', number, headSha: `s${number}`, stack: { number: 7, baseRefName: 'main' }, verdict, reasons: [] }))
  const members = layers.map(([number]) => ({ number, state: 'open', merged_at: null, head: { sha: `s${number}` } }))
  return { pullRequests, members, stacks: new Map([['o/r#7', { members }]]) }
}
const verdicts = (prs) => prs.map((p) => p.verdict)

test('planMerges: one merge request for all ready layers of a stack', () => {
  const { pullRequests, stacks } = stackOf([1, 'merge'], [2, 'merge'], [3, 'merge'])
  const single = { url: 'u/9', repo: 'o/r', number: 9, headSha: 's9', stack: null, verdict: 'merge', reasons: [] }
  assert.deepEqual(planMerges([...pullRequests, single], stacks), [
    { url: 'u/3', headSha: 's3', stack: 7, lowerLayers: [{ url: 'u/1', headSha: 's1' }, { url: 'u/2', headSha: 's2' }] },
    { url: 'u/9', headSha: 's9', stack: null, lowerLayers: [] },
  ])
})

test('planMerges: merged lower layers are not part of the merge', () => {
  const { pullRequests, members, stacks } = stackOf([1, null], [2, 'merge'], [3, 'merge'])
  Object.assign(members[0], { state: 'closed', merged_at: '2026-12-27T00:00:00Z' })
  assert.deepEqual(planMerges(pullRequests, stacks).map((m) => [m.url, m.lowerLayers.length]), [['u/3', 1]])
})

test('planMerges: ready layers wait while another layer can become ready', () => {
  for (const verdict of ['wait', 'review_codspeed', 'repair', 'error']) {
    const { pullRequests, stacks } = stackOf([1, 'merge'], [2, verdict], [3, 'merge'])
    assert.deepEqual(planMerges(pullRequests, stacks), [])
    assert.deepEqual(verdicts(pullRequests), ['stack_wait', verdict, 'stack_wait'])
  }
  const { pullRequests } = stackOf([1, 'stack_wait'], [2, 'wait'])
  assert.equal(waitDone(pullRequests), false)
})

test('planMerges: merges the layers below a layer that cannot become ready', () => {
  // A draft, and a layer that is not a target or that the agent stopped.
  for (const blocker of ['hold', null]) {
    const { pullRequests, stacks } = stackOf([1, 'merge'], [2, 'merge'], [3, blocker], [4, 'merge'])
    assert.deepEqual(planMerges(pullRequests, stacks).map((m) => [m.url, m.lowerLayers.length]), [['u/2', 1]])
    assert.equal(pullRequests.at(-1).verdict, 'hold')
  }
  // Never merge a lower layer that is not a target.
  const lower = stackOf([1, null], [2, 'merge'])
  assert.deepEqual(planMerges(lower.pullRequests, lower.stacks), [])
  assert.match(lower.pullRequests[0].reasons[0], /#1 of the stack is not a target/)
  // A closed layer that was not merged also blocks.
  const closed = stackOf([1, null], [2, 'merge'])
  closed.members[0].state = 'closed'
  assert.deepEqual(planMerges(closed.pullRequests, closed.stacks), [])
})

test('planMerges: does not merge a stack that changed or cannot be read', () => {
  const moved = stackOf([1, 'merge'], [2, 'merge'])
  moved.members[0].head.sha = 'new'
  assert.deepEqual(planMerges(moved.pullRequests, moved.stacks), [])
  assert.deepEqual(verdicts(moved.pullRequests), ['wait', 'stack_wait'])
  assert.equal(waitModeOf(moved.pullRequests), 'script')
  const { pullRequests } = stackOf([1, 'merge'], [2, 'wait'])
  assert.deepEqual(planMerges(pullRequests, new Map([['o/r#7', { error: 'x' }]])), [])
  assert.deepEqual(verdicts(pullRequests), ['error', 'wait'])
})

test('conflict: needs a computed, mergeable state', () => {
  assert.equal(evaluateConflict('MERGEABLE', 'CLEAN').ok, true)
  assert.equal(evaluateConflict('MERGEABLE', 'UNSTABLE').ok, true)
  assert.equal(evaluateConflict('CONFLICTING', 'DIRTY').ok, false)
  assert.equal(evaluateConflict('UNKNOWN', 'UNKNOWN').ok, false)
  assert.equal(evaluateConflict('UNKNOWN', 'UNKNOWN').pending, true)
  assert.equal(evaluateConflict('CONFLICTING', 'DIRTY').pending, undefined)
})

test('verdictOf', () => {
  const pr = { state: 'OPEN', merged: false, isDraft: false, baseRefName: 'main', defaultBranch: 'main' }
  const ok = { ok: true, detail: '' }
  const all = { codex: ok, codspeed: ok, ci: ok, conflict: ok }
  assert.equal(verdictOf(pr, all).verdict, 'merge')
  assert.equal(verdictOf({ ...pr, merged: true, state: 'MERGED' }, {}).verdict, 'skip')
  assert.equal(verdictOf({ ...pr, state: 'CLOSED' }, {}).verdict, 'skip')
  assert.equal(verdictOf({ ...pr, isDraft: true }, all).verdict, 'hold')
  assert.equal(verdictOf({ ...pr, baseRefName: 'stack/1' }, all).verdict, 'hold')
  // A layer of a GitHub stack is merged into the base branch of the stack.
  assert.equal(verdictOf({ ...pr, baseRefName: 'stack/1', stack: { number: 7, baseRefName: 'main' } }, all).verdict, 'merge')
  assert.equal(verdictOf({ ...pr, baseRefName: 'stack/1', stack: { number: 7, baseRefName: 'dev' } }, all).verdict, 'hold')
  assert.equal(verdictOf(pr, { ...all, ci: { ok: false, detail: 'x' } }).verdict, 'repair')
  const review = { ok: false, detail: 'regressed', review: {} }
  assert.equal(verdictOf(pr, { ...all, codspeed: review }).verdict, 'review_codspeed')
  assert.equal(verdictOf(pr, { ...all, codspeed: review, conflict: { ok: false, detail: 'x' } }).verdict, 'repair')
  assert.equal(verdictOf(pr, { ...all, codspeed: { ok: false, detail: 'failed' } }).verdict, 'repair')
  const wait = { ok: false, pending: true, detail: 'running' }
  assert.equal(verdictOf(pr, { ...all, ci: wait }).verdict, 'wait')
  assert.equal(verdictOf(pr, { ...all, ci: wait, codex: wait }).reasons.length, 2)
  // A failure that is not pending is repaired now.
  const mixed = verdictOf(pr, { ...all, ci: wait, codex: { ok: false, detail: 'findings' } })
  assert.deepEqual(mixed, { verdict: 'repair', reasons: ['codex: findings'] })
  // The CodSpeed review waits for the other conditions.
  assert.equal(verdictOf(pr, { ...all, codspeed: review, ci: wait }).verdict, 'wait')
  // A draft waits for its checks before it is held.
  assert.equal(verdictOf({ ...pr, isDraft: true }, { ...all, ci: wait }).verdict, 'wait')
})

test('verdictOf: auto_merge when only GitHub conditions are pending', () => {
  const pr = { state: 'OPEN', merged: false, isDraft: false, baseRefName: 'main', defaultBranch: 'main', autoMergeAllowed: true, autoMergeRequest: null }
  const ok = { ok: true, detail: '' }
  const all = { codex: ok, codspeed: ok, ci: ok, conflict: ok }
  const wait = { ok: false, pending: true, detail: 'running' }
  assert.equal(verdictOf(pr, { ...all, ci: wait }).verdict, 'auto_merge')
  assert.equal(verdictOf(pr, { ...all, ci: wait, conflict: wait }).verdict, 'auto_merge')
  // GitHub does not wait for Codex or CodSpeed.
  assert.equal(verdictOf(pr, { ...all, ci: wait, codex: wait }).verdict, 'wait')
  assert.equal(verdictOf(pr, { ...all, ci: wait, codspeed: wait }).verdict, 'wait')
  // Already enabled, not allowed, a draft, or an upper stack layer.
  assert.equal(verdictOf({ ...pr, autoMergeRequest: { enabledAt: 'x' } }, { ...all, ci: wait }).verdict, 'wait')
  assert.equal(verdictOf({ ...pr, autoMergeAllowed: false }, { ...all, ci: wait }).verdict, 'wait')
  assert.equal(verdictOf({ ...pr, isDraft: true }, { ...all, ci: wait }).verdict, 'wait')
  assert.equal(verdictOf({ ...pr, baseRefName: 'stack/1' }, { ...all, ci: wait }).verdict, 'wait')
  // GitHub has no auto-merge for a stack, also for its lowest layer.
  assert.equal(verdictOf({ ...pr, stack: { number: 7, baseRefName: 'main' } }, { ...all, ci: wait }).verdict, 'wait')
  // Ready now: merge, not auto-merge.
  assert.equal(verdictOf(pr, all).verdict, 'merge')
})

test('shouldDisableAutoMerge', () => {
  const pr = { state: 'OPEN', merged: false, autoMergeRequest: { enabledAt: 'x' } }
  const ok = { ok: true, detail: '' }
  const wait = { ok: false, pending: true, detail: 'running' }
  const all = { codex: ok, codspeed: ok, ci: wait, conflict: ok }
  assert.equal(shouldDisableAutoMerge(pr, 'wait', all), false)
  // A new commit that Codex did not review yet.
  assert.equal(shouldDisableAutoMerge(pr, 'wait', { ...all, codex: wait }), true)
  assert.equal(shouldDisableAutoMerge(pr, 'repair', { ...all, ci: { ok: false, detail: 'failed' } }), true)
  assert.equal(shouldDisableAutoMerge(pr, 'review_codspeed', all), true)
  assert.equal(shouldDisableAutoMerge({ ...pr, autoMergeRequest: null }, 'wait', { ...all, codex: wait }), false)
  assert.equal(shouldDisableAutoMerge({ ...pr, merged: true }, 'skip', {}), false)
})

test('waitDone', () => {
  const p = (verdict) => ({ verdict })
  assert.equal(waitDone([p('wait'), p('hold')]), false)
  assert.equal(waitDone([p('wait'), p('auto_merge')]), true)
  assert.equal(waitDone([{ verdict: 'wait', disableAutoMerge: true }]), true)
  assert.equal(waitDone([p('wait'), p('repair')]), true)
  assert.equal(waitDone([p('wait'), p('error')]), true)
  assert.equal(waitDone([p('skip'), p('hold')]), true)
})

test('parseArgs', () => {
  const key = 'abcdef0123456789'
  const args = parseArgs(['check', 'https://github.com/o/r/pull/2', '--accept-codspeed', key, 'https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'])
  assert.deepEqual(args.targets.map((t) => t.number), [1, 2])
  assert.deepEqual([...args.accepted], [key])
  assert.throws(() => parseArgs(['merge', 'https://github.com/o/r/pull/1']))
  assert.throws(() => parseArgs(['check']))
  assert.throws(() => parseArgs(['check', '--accept-codspeed', 'xyz', 'https://github.com/o/r/pull/1']))
  assert.throws(() => parseArgs(['check', '12']))
  assert.deepEqual([args.command, args.timeout, args.interval], ['check', 540, 30])
  const wait = parseArgs(['wait', '--timeout', '60', '--interval=10', 'https://github.com/o/r/pull/1'])
  assert.deepEqual([wait.command, wait.timeout, wait.interval], ['wait', 60, 10])
  assert.throws(() => parseArgs(['wait', '--interval', '1', 'https://github.com/o/r/pull/1']))
  assert.throws(() => parseArgs(['wait', '--timeout', 'x', 'https://github.com/o/r/pull/1']))
  // --deadline sets the timeout to the seconds until that time.
  const now = Date.parse('2026-12-19T09:00:00Z')
  assert.equal(parseArgs(['wait', '--deadline', '2026-12-19T09:30:00Z', 'https://github.com/o/r/pull/1'], now).timeout, 1800)
  assert.equal(parseArgs(['wait', '--deadline=2026-12-19T08:00:00Z', 'https://github.com/o/r/pull/1'], now).timeout, 0)
  assert.throws(() => parseArgs(['wait', '--deadline', 'soon', 'https://github.com/o/r/pull/1'], now))
  assert.throws(() => parseArgs(['wait', '--timeout', '60', '--deadline', '2026-12-19T09:30:00Z', 'https://github.com/o/r/pull/1'], now))
  assert.throws(() => parseArgs(['check', '--deadline', '2026-12-19T09:30:00Z', 'https://github.com/o/r/pull/1'], now))
  // check takes no wait options.
  assert.throws(() => parseArgs(['check', '--timeout', '60', 'https://github.com/o/r/pull/1']))
})

test('the CLI rejects wrong arguments with exit code 2', () => {
  const result = spawnSync(process.execPath, [SCRIPT, 'check'], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /usage/)
})

test('wait checks again when a Codex request is due', () => {
  const now = Date.parse('2026-12-30T00:00:00Z')
  const at = (seconds, fields = { due: false }) => ({ codexRequest: { at: new Date(now + seconds * 1000).toISOString(), ...fields } })
  assert.equal(nextDelay([{}, at(100)], 3600_000, 3000_000, now), 100_000)
  assert.equal(nextDelay([at(100)], 30_000, 3000_000, now), 30_000)
  assert.equal(nextDelay([at(100)], 3600_000, 20_000, now), 20_000)
  // No busy loop, also when the request is due but was not sent.
  assert.equal(nextDelay([at(0.1)], 3600_000, 3000_000, now), 5000)
  const unsent = [at(-100, { due: true }), { codexRequest: { blocked: 'x' } }, { codexRequest: { error: 'x' } }]
  assert.equal(nextDelay(unsent, 3600_000, 3000_000, now), 3000_000)
  // The time passed after the evaluation of the pull request, for example while
  // the other pull requests were evaluated. Only a new evaluation can send it.
  assert.equal(nextDelay([at(-1)], 3600_000, 3000_000, now), 5000)
  assert.equal(nextDelay([at(0)], 3600_000, 3000_000, now), 5000)
  assert.equal(nextDelay([at(-1, { requested: true })], 3600_000, 3000_000, now), 5000)
  assert.equal(nextDelay([at(-1)], 3600_000, 2000, now), 2000)
})

test('parseArgs: --request-codex', () => {
  const url = 'https://github.com/o/r/pull/1'
  assert.equal(parseArgs(['check', url]).requestCodex, false)
  assert.equal(parseArgs(['check', '--request-codex', url]).requestCodex, true)
  assert.equal(parseArgs(['wait', '--interval', '60', '--request-codex', url]).requestCodex, true)
})

test('check does not count the Codex requests for a previous head commit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-thread-prs-'))
  try {
    writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
const out = (value) => console.log(JSON.stringify(value))
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString()
const request = (minutes) => ({ user: { login: 'me' }, created_at: ago(minutes), updated_at: ago(minutes), body: '@codex review' })
if (args.includes('viewer')) out({ data: { viewer: { login: 'me' } } })
else if (args.includes('pullRequests(first')) out({ data: { repository: { pullRequests: { nodes: [{ createdAt: ago(60), comments: { nodes: [{ body: 'x', author: { login: 'chatgpt-codex-connector' } }] }, reviews: { nodes: [] } }] } } } })
else if (args.includes('graphql')) out({ data: { repository: { defaultBranchRef: { name: 'main' }, autoMergeAllowed: false, pullRequest: {
  number: 1, title: 't', url: 'https://github.com/o/r/pull/1', state: 'OPEN', isDraft: false, merged: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  headRefOid: '${HEAD}', headRefName: 'fix/a', headRepository: { nameWithOwner: 'fork/r' }, baseRefName: 'main', createdAt: ago(60), timelineItems: { nodes: [] },
  commits: { nodes: [{ commit: { oid: '${HEAD}', committedDate: ago(60), checkSuites: { nodes: [] } } }] },
} } } })
else if (args.includes('repos/fork/r/activity') && args.includes('ref=refs%2Fheads%2Ffix%2Fa')) out([{ after: '${HEAD}', timestamp: ago(10) }])
else if (args.includes('/comments')) out([[request(40), request(30)]])
else if (args.includes('/check-runs')) out([{ check_runs: [] }])
else if (args.includes('/branches/main') && !args.includes('/rules/')) out({})
else if (args.includes('--paginate')) out([[]])
else if (args.includes('/contents/')) out([])
else process.exit(1)
`)
    chmodSync(join(dir, 'gh'), 0o755)
    const env = { ...process.env, PATH: dir + delimiter + process.env.PATH }
    const result = spawnSync(process.execPath, [SCRIPT, 'check', 'https://github.com/o/r/pull/1'], { env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const [pull] = JSON.parse(result.stdout).pullRequests
    assert.deepEqual([pull.verdict, pull.codexRequest.due], ['wait', true])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
