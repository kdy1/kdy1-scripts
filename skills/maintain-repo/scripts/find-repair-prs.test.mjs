import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { evaluateRepairNeed, groupStacks, renderBrief } from './find-repair-prs.mjs'

const REPO = 'owner/repo'

function status({ mergeStateStatus = 'CLEAN', threads = [], failing = [], complete = true, error = null } = {}) {
  return {
    pullRequest: { number: 1, mergeStateStatus },
    reviewAuthors: ['chatgpt-codex-connector[bot]', 'cubic-dev-ai[bot]', 'me'],
    unresolvedReviewThreads: threads,
    checks: { error, complete, failing, total: failing.length + 3 },
  }
}

function thread(...authors) {
  return { id: 'PRRT_x', comments: authors.map((author) => ({ author })) }
}

test('a clean pull request is not a target', () => {
  assert.deepEqual(evaluateRepairNeed(status()), { target: false, reasons: [], unknown: [] })
})

test('a merge conflict is a target', () => {
  const result = evaluateRepairNeed(status({ mergeStateStatus: 'DIRTY' }))
  assert.equal(result.target, true)
  assert.deepEqual(result.reasons, ['merge conflict with the base branch'])
})

test('unresolved review threads are a target and name only eligible authors', () => {
  const result = evaluateRepairNeed(status({ threads: [thread('chatgpt-codex-connector', 'someone'), thread('me')] }))
  assert.equal(result.target, true)
  assert.deepEqual(result.reasons, ['2 unresolved review threads (chatgpt-codex-connector, me)'])
})

test('maintainer threads are a target and an unverified maintainer is unknown', () => {
  const result = evaluateRepairNeed({
    ...status({ threads: [thread('bob', 'someone')] }),
    reviewAuthors: ['chatgpt-codex-connector[bot]', 'cubic-dev-ai[bot]', 'me', 'bob'],
    maintainers: { logins: ['bob'], unverified: [{ login: 'dave', error: 'HTTP 403' }] },
  })
  assert.equal(result.target, true)
  assert.deepEqual(result.reasons, ['1 unresolved review thread (bob)'])
  assert.deepEqual(result.unknown, ['could not check whether dave is a maintainer: HTTP 403'])
})

test('failing checks are a target', () => {
  const result = evaluateRepairNeed(status({ failing: [{ name: 'test' }] }))
  assert.equal(result.target, true)
  assert.deepEqual(result.reasons, ['1 failing check: test'])
})

test('a blocked or behind pull request without other problems is not a target', () => {
  for (const mergeStateStatus of ['BLOCKED', 'BEHIND', 'UNSTABLE', 'HAS_HOOKS']) {
    assert.equal(evaluateRepairNeed(status({ mergeStateStatus })).target, false, mergeStateStatus)
  }
})

test('incomplete data without a reason is uncertain, not a target', () => {
  const unknownMerge = evaluateRepairNeed(status({ mergeStateStatus: 'UNKNOWN' }))
  assert.equal(unknownMerge.target, false)
  assert.deepEqual(unknownMerge.unknown, ['GitHub did not compute the merge state yet'])

  const incomplete = evaluateRepairNeed(status({ complete: false }))
  assert.deepEqual(incomplete.unknown, ['the check list is incomplete'])

  const failed = evaluateRepairNeed(status({ complete: false, error: 'HTTP 502' }))
  assert.deepEqual(failed.unknown, ['the checks could not be read: HTTP 502'])
})

test('incomplete data does not hide a known reason', () => {
  const result = evaluateRepairNeed(status({ mergeStateStatus: 'UNKNOWN', threads: [thread('me')] }))
  assert.equal(result.target, true)
  assert.equal(result.unknown.length, 1)
})

function pr(number, headRefName, baseRefName, headRepository = REPO) {
  return { number, headRefName, baseRefName, headRepository }
}

test('independent pull requests are separate groups', () => {
  const groups = groupStacks([pr(3, 'c', 'main'), pr(1, 'a', 'main')], REPO)
  assert.deepEqual(groups.map((g) => g.map((p) => p.number)), [[1], [3]])
})

test('the layers of a stack are one group, from the lowest layer', () => {
  const groups = groupStacks([pr(7, 'top', 'mid'), pr(2, 'other', 'main'), pr(9, 'mid', 'base'), pr(5, 'base', 'main')], REPO)
  assert.deepEqual(groups.map((g) => g.map((p) => p.number)), [[2], [5, 9, 7]])
})

test('a branch with the same name in a fork does not join a stack', () => {
  const groups = groupStacks([pr(1, 'feature', 'main', 'fork/repo'), pr(2, 'next', 'feature')], REPO)
  assert.deepEqual(groups.map((g) => g.map((p) => p.number)), [[1], [2]])
})

test('a base cycle does not loop forever', () => {
  const groups = groupStacks([pr(1, 'a', 'b'), pr(2, 'b', 'a')], REPO)
  assert.equal(groups.flat().length, 2)
})

test('the brief names the skill, the pull requests, and the limits', () => {
  const targets = [
    { number: 5, url: 'https://github.com/owner/repo/pull/5', title: 'Base', reasons: ['merge conflict with the base branch'] },
    { number: 9, url: 'https://github.com/owner/repo/pull/9', title: 'Top', reasons: ['1 failing check: test'] },
  ]
  const brief = renderBrief({ repo: REPO, repairPrSkill: '/skills/repair-pr/SKILL.md', targets, stack: true })
  assert.match(brief, /\/skills\/repair-pr\/SKILL\.md/)
  assert.match(brief, /1\. https:\/\/github\.com\/owner\/repo\/pull\/5[\s\S]*2\. https:\/\/github\.com\/owner\/repo\/pull\/9/)
  assert.match(brief, /from the lowest layer up/)
  assert.match(brief, /Do not merge/)
  assert.match(brief, /Do not start subagents/)

  const single = renderBrief({ repo: REPO, repairPrSkill: '/skills/repair-pr/SKILL.md', targets: targets.slice(0, 1), stack: false })
  assert.doesNotMatch(single, /lowest layer/)
})

test('the script runs through a symlinked skill directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'find-repair-prs-'))
  try {
    const skill = fileURLToPath(new URL('..', import.meta.url))
    symlinkSync(skill, join(dir, 'maintain-repo'))
    const result = spawnSync(process.execPath, [join(dir, 'maintain-repo', 'scripts', 'find-repair-prs.mjs'), '--bad'], { encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /usage: find-repair-prs\.mjs/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
