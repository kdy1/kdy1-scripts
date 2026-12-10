import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CODEX_LOGIN,
  CODSPEED_APP,
  CODSPEED_LOGIN,
  applyCodspeedIgnore,
  evaluateAuthor,
  evaluateCodex,
  evaluateCodspeed,
  evaluateState,
  parseIgnores,
  regressionKey,
  regressionsIn,
} from './merge-good-prs.mjs'

const HEAD = 'd8773a000f58cf40d5cbd88741873ef0711be90c'
const OLD = '1a60882365c1ff7fb8a32356c5f8d6973bb243af'

function codexState(review, updatedAt = '2026-12-10T01:19:41Z') {
  const state = { code_review: review, security_review: { commit_sha: null, has_any_findings: null, has_unresolved_findings: null, status: null } }
  return {
    user: { login: CODEX_LOGIN },
    updated_at: updatedAt,
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->\n\n<details>`,
  }
}

const clean = { commit_sha: HEAD, has_any_findings: false, has_unresolved_findings: false, status: 'completed' }
const plusOne = [{ content: '+1', user: { login: CODEX_LOGIN } }]

function codspeed(lines, commit = HEAD.slice(0, 7), updatedAt = '2026-12-10T01:21:15Z') {
  return {
    user: { login: CODSPEED_LOGIN },
    updated_at: updatedAt,
    body: [
      '<!-- __CODSPEED_PERFORMANCE_REPORT_COMMENT__ -->',
      ...lines,
      '',
      '---',
      '',
      `<sub>Comparing <code>t3/fix</code> (${commit}) with <code>main</code> (4fe6a98)</sub>`,
    ].join('\n'),
  }
}

test('state: needs an open, ready pull request on the default branch', () => {
  const pr = { state: 'open', draft: false, base: { ref: 'main' } }
  assert.equal(evaluateState(pr, 'main').ok, true)
  assert.equal(evaluateState({ ...pr, draft: true }, 'main').ok, false)
  assert.equal(evaluateState({ ...pr, base: { ref: 'kdy1/stack/1' } }, 'main').ok, false)
})

test('author: needs a user with write access', () => {
  const user = { login: 'alice', type: 'User' }
  const permission = (role, push) => ({ permission: role, role_name: role, user: { permissions: { push } } })
  assert.equal(evaluateAuthor(user, permission('admin', true)).ok, true)
  assert.equal(evaluateAuthor(user, permission('maintain', true)).ok, true)
  assert.equal(evaluateAuthor(user, permission('write', true)).ok, true)
  assert.equal(evaluateAuthor(user, permission('triage', false)).ok, false)
  assert.equal(evaluateAuthor(user, permission('read', false)).ok, false)
  assert.equal(evaluateAuthor(user, null).ok, false)
  assert.equal(evaluateAuthor({ login: 'renovate[bot]', type: 'Bot' }, null).ok, false)
})

test('codex: needs a +1 reaction and a clean review of the head commit', () => {
  assert.equal(evaluateCodex(plusOne, [codexState(clean)], HEAD).ok, true)
  assert.equal(evaluateCodex([], [codexState(clean)], HEAD).ok, false)
  assert.equal(evaluateCodex([{ content: '+1', user: { login: 'kdy1' } }], [codexState(clean)], HEAD).ok, false)
  assert.equal(evaluateCodex(plusOne, [], HEAD).ok, false)
  assert.equal(evaluateCodex(plusOne, [codexState({ ...clean, commit_sha: OLD })], HEAD).ok, false)
  assert.equal(evaluateCodex(plusOne, [codexState({ ...clean, status: 'in_progress' })], HEAD).ok, false)
  assert.equal(evaluateCodex(plusOne, [codexState({ ...clean, has_any_findings: true, has_unresolved_findings: true })], HEAD).ok, false)
})

test('codex: uses the latest review state', () => {
  const older = codexState(clean, '2026-12-10T01:00:00Z')
  const newer = codexState({ ...clean, has_unresolved_findings: true }, '2026-12-10T02:00:00Z')
  assert.equal(evaluateCodex(plusOne, [newer, older], HEAD).ok, false)
  assert.equal(evaluateCodex(plusOne, [older, codexState(clean, '2026-12-10T03:00:00Z')], HEAD).ok, true)
})

test('codspeed comment: accepts reports with no regression', () => {
  const unchanged = codspeed(['## Merging this PR will **not alter performance**', '', '`✅ 38` untouched benchmarks  ', '`🆕 1` new benchmark  '])
  assert.deepEqual(evaluateCodspeed([unchanged], [], HEAD), { ok: true, detail: 'CodSpeed comment: not alter performance' })
  const improved = codspeed(['## Merging this PR will **improve performance by ×2.5**', '', '`⚡ 3` improved benchmarks  ', '| ⚡ | [`a`](x) | 2 ms | 1 ms | ×2 |'])
  assert.equal(evaluateCodspeed([improved], [], HEAD).ok, true)
})

test('codspeed comment: rejects reports with a regression', () => {
  for (const lines of [
    ['## Merging this PR will regress 2 benchmarks'],
    ['## Merging this PR will **degrade performance by 9%**'],
    ['## Merging this PR will **improve performance by 10%**', '', '`⚡ 3` improved benchmarks  ', '`❌ 1` regressed benchmark  '],
    ['## Merging this PR will **improve performance by 10%**', '', '| ❌ | [`a`](x) | 1 ms | 2 ms | -50% |'],
  ]) {
    assert.equal(evaluateCodspeed([codspeed(lines)], [], HEAD).ok, false, lines.join('\n'))
  }
})

test('codspeed comment: needs a known report for the head commit', () => {
  assert.equal(evaluateCodspeed([], [], HEAD).ok, false)
  const unchanged = ['## Merging this PR will **not alter performance**']
  assert.equal(evaluateCodspeed([codspeed(unchanged, OLD.slice(0, 7))], [], HEAD).ok, false)
  assert.equal(evaluateCodspeed([codspeed(['## Merging this PR will be decided later'])], [], HEAD).ok, false)
  const installed = { user: { login: CODSPEED_LOGIN }, body: '<!-- __CODSPEED_PERFORMANCE_REPORT_COMMENT__ -->\n## Congrats! CodSpeed is installed 🎉' }
  assert.equal(evaluateCodspeed([installed], [], HEAD).ok, false)
  const impostor = { ...codspeed(unchanged), user: { login: 'mallory' } }
  assert.equal(evaluateCodspeed([impostor], [], HEAD).ok, false)
})

test('codspeed comment: uses the latest report', () => {
  const older = codspeed(['## Merging this PR will regress 1 benchmark'], HEAD.slice(0, 7), '2026-12-10T01:00:00Z')
  const newer = codspeed(['## Merging this PR will **not alter performance**'], HEAD.slice(0, 7), '2026-12-10T02:00:00Z')
  assert.equal(evaluateCodspeed([older, newer], [], HEAD).ok, true)
  assert.equal(evaluateCodspeed([newer, { ...older, updated_at: '2026-12-10T03:00:00Z' }], [], HEAD).ok, false)
})

function run(name, { status = 'completed', conclusion = 'success', app = 'github-actions', id = 1, title = null, summary = '', sha = HEAD } = {}) {
  return { id, name, status, conclusion, head_sha: sha, app: { slug: app }, output: { title, summary } }
}

function analysis(options) {
  return run('CodSpeed Performance Analysis', { app: CODSPEED_APP, ...options })
}

const passedSummary = '  `✅ 38` untouched benchmarks   `⏩ 313` skipped benchmarks[^skipped]  '
const ci = [run('CI Done'), run('Rust'), run('CodSpeed (anyfiles_audio)')]

test('codspeed check run: accepts a passed analysis without a comment', () => {
  const runs = [...ci, analysis({ title: 'Performance Gate Passed', summary: passedSummary })]
  assert.deepEqual(evaluateCodspeed([], runs, HEAD), { ok: true, detail: 'CodSpeed: Performance Gate Passed' })
})

test('codspeed check run: rejects a regression', () => {
  for (const options of [
    { conclusion: 'neutral', title: 'Performance Regression: -3.88%' },
    { conclusion: 'neutral', title: '1 benchmark regressed' },
    { conclusion: 'failure', title: 'Performance Gate Failed' },
    { title: 'Performance Gate Passed', summary: '`⚡ 3` improved benchmarks   `❌ 2` regressed benchmarks  ' },
    { title: 'Performance Gate Passed', summary: '| ❌ | [`a`](x) | 1 ms | 2 ms | -50% |' },
  ]) {
    assert.equal(evaluateCodspeed([], [...ci, analysis(options)], HEAD).ok, false, JSON.stringify(options))
  }
})

test('codspeed check run: waits for a running analysis', () => {
  const runs = [...ci, analysis({ status: 'in_progress', conclusion: null })]
  assert.equal(evaluateCodspeed([], runs, HEAD).ok, false)
})

test('codspeed check run: uses the latest analysis over a comment', () => {
  const regressed = codspeed(['## Merging this PR will regress 1 benchmark'])
  const runs = [analysis({ id: 1, conclusion: 'neutral', title: '1 benchmark regressed' }), analysis({ id: 2, title: 'Performance Gate Passed' })]
  assert.equal(evaluateCodspeed([regressed], runs, HEAD).ok, true)
  const unchanged = codspeed(['## Merging this PR will **not alter performance**'])
  assert.equal(evaluateCodspeed([unchanged], [analysis({ conclusion: 'neutral', title: '1 benchmark regressed' })], HEAD).ok, false)
})

test('codspeed not run: passes when every check is complete and no CodSpeed job ran', () => {
  const runs = [run('CI Done'), run('Rust'), run('Python (${{ matrix.os }})', { conclusion: 'skipped' })]
  assert.deepEqual(evaluateCodspeed([], runs, HEAD), { ok: true, detail: 'CodSpeed did not run on the head commit' })
  const skipped = [...runs, run('CodSpeed (${{ matrix.crate }})', { conclusion: 'skipped' })]
  assert.equal(evaluateCodspeed([], skipped, HEAD).ok, true)
  const stale = codspeed(['## Merging this PR will regress 1 benchmark'], OLD.slice(0, 7))
  assert.equal(evaluateCodspeed([stale], runs, HEAD).ok, true)
})

test('codspeed not run: fails while a result can still come', () => {
  assert.equal(evaluateCodspeed([], [], HEAD).ok, false)
  assert.equal(evaluateCodspeed([], [run('CI Done'), run('Rust', { status: 'in_progress', conclusion: null })], HEAD).ok, false)
  assert.equal(evaluateCodspeed([], [run('CI Done'), run('CodSpeed (anyfiles_audio)')], HEAD).ok, false)
  assert.equal(evaluateCodspeed([], [run('CI Done'), run('CodSpeed (anyfiles_audio)', { conclusion: 'failure' })], HEAD).ok, false)
})

test('codspeed: ignores check runs of other commits', () => {
  const runs = [run('CI Done'), analysis({ sha: OLD, conclusion: 'neutral', title: '1 benchmark regressed' })]
  assert.equal(evaluateCodspeed([], runs, HEAD).ok, true)
  assert.equal(evaluateCodspeed([], [analysis({ sha: OLD, title: 'Performance Gate Passed' })], HEAD).ok, false)
})

function row(mark, name, file, change) {
  const uri = encodeURIComponent(`${file}::${name.replaceAll('[', '%5B').replaceAll(']', '%5D')}`)
  return `| ${mark} | [\`\` ${name} \`\`](https://app.codspeed.io/o/r/branches/t3%2Ffix?uri=${uri}&runnerMode=Simulation) | 1.5 ms | 1.6 ms | ${change} |`
}

const BENCH = 'crates/anyfiles_image/benches/image.rs'
const regressedSummary = [
  '`⚡ 1` improved benchmark  ',
  '`❌ 2` regressed benchmarks  ',
  '`✅ 112` untouched benchmarks  ',
  '',
  '### Performance Changes',
  '',
  '|     | Benchmark | `BASE` | `HEAD` | Efficiency |',
  '| --- | --------- | ------ | ------ | ---------- |',
  row('❌', 'image/compare_identical[Pixelmatch7]', BENCH, '-9.45%'),
  row('❌', 'image/compare_near_identical[Pixelmatch8]', BENCH, '-8.78%'),
  row('⚡', 'image/compare_identical[Pixelmatch6]', BENCH, '+6.54%'),
].join('\n')

test('regressions: lists the regressed benchmarks of a report', () => {
  const regressed = regressionsIn(regressedSummary)
  assert.equal(regressed.count, 2)
  assert.equal(regressed.complete, true)
  assert.deepEqual(regressed.benchmarks[0], {
    name: 'image/compare_identical[Pixelmatch7]',
    uri: `${BENCH}::image/compare_identical%5BPixelmatch7%5D`,
    file: BENCH,
    base: '1.5 ms',
    head: '1.6 ms',
    change: '-9.45%',
  })
  assert.deepEqual(regressionsIn(passedSummary), { count: 0, benchmarks: [], complete: false })
})

test('regressions: is incomplete when the table does not list every regressed benchmark', () => {
  const missing = regressedSummary.replace('`❌ 2`', '`❌ 3`')
  assert.equal(regressionsIn(missing).complete, false)
  const unparsed = `${regressedSummary}\n| ❌ | something else |`
  assert.equal(regressionsIn(unparsed.replace('`❌ 2`', '`❌ 3`')).complete, false)
  assert.equal(regressionsIn('`❌ 1` regressed benchmark').complete, false)
})

test('codspeed review: a complete regression report can be reviewed', () => {
  const result = evaluateCodspeed([], [...ci, analysis({ conclusion: 'neutral', title: 'Performance Regression: -4%', summary: regressedSummary })], HEAD)
  assert.equal(result.ok, false)
  assert.equal(result.regression.source, 'check_run')
  assert.deepEqual(result.regression.benchmarks.map((b) => b.change), ['-9.45%', '-8.78%'])
  const comment = codspeed(['## Merging this PR will **degrade performance by 4%**', '', ...regressedSummary.split('\n')])
  assert.equal(evaluateCodspeed([comment], [], HEAD).regression.source, 'comment')
  const titleOnly = evaluateCodspeed([], [analysis({ conclusion: 'neutral', title: 'Performance Regression: -3.88%' })], HEAD)
  assert.equal(titleOnly.regression, undefined)
  assert.match(titleOnly.detail, /lists no regressed benchmark/)
})

test('codspeed review: the key changes with the head commit and the regressed benchmarks', () => {
  const { benchmarks } = regressionsIn(regressedSummary)
  const key = regressionKey(HEAD, benchmarks)
  assert.match(key, /^[0-9a-f]{16}$/)
  assert.equal(regressionKey(HEAD, [...benchmarks].reverse()), key)
  assert.notEqual(regressionKey(OLD, benchmarks), key)
  assert.notEqual(regressionKey(HEAD, benchmarks.slice(1)), key)
})

test('codspeed review: ignores a reviewed regression only with the matching key', () => {
  const codspeed = evaluateCodspeed([], [analysis({ conclusion: 'neutral', title: 'Performance Regression: -4%', summary: regressedSummary })], HEAD)
  const key = regressionKey(HEAD, codspeed.regression.benchmarks)
  assert.deepEqual(applyCodspeedIgnore(codspeed, key, undefined), { codspeed, applied: null })
  const ignored = applyCodspeedIgnore(codspeed, key, key)
  assert.equal(ignored.codspeed.ok, true)
  assert.equal(ignored.codspeed.ignored, true)
  assert.equal(ignored.applied.ok, true)
  const stale = applyCodspeedIgnore(codspeed, key, '0123456789abcdef')
  assert.equal(stale.codspeed.ok, false)
  assert.equal(stale.applied.ok, false)
  const titleOnly = evaluateCodspeed([], [analysis({ conclusion: 'neutral', title: '1 benchmark regressed' })], HEAD)
  assert.equal(applyCodspeedIgnore(titleOnly, null, key).codspeed.ok, false)
  const passed = evaluateCodspeed([], [analysis({ title: 'Performance Gate Passed' })], HEAD)
  assert.equal(applyCodspeedIgnore(passed, null, key).applied.ok, false)
})

test('arguments: parses --ignore-codspeed', () => {
  assert.deepEqual(parseIgnores([]), new Map())
  const ignores = parseIgnores(['--ignore-codspeed', '312=0123456789abcdef', '--ignore-codspeed=324=fedcba9876543210'])
  assert.deepEqual([...ignores], [[312, '0123456789abcdef'], [324, 'fedcba9876543210']])
  for (const args of [['--ignore-codspeed'], ['--ignore-codspeed', '312'], ['--ignore-codspeed', '312=XYZ'], ['--admin'], ['--ignore-codspeed', '1=0123456789abcdef', '--ignore-codspeed', '1=fedcba9876543210']]) {
    assert.throws(() => parseIgnores(args), undefined, args.join(' '))
  }
})

test('CLI runs when invoked through a symlinked skill directory', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-good-prs-link-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const link = join(dir, 'scripts')
  symlinkSync(fileURLToPath(new URL('.', import.meta.url)), link, 'dir')
  const cli = spawnSync(process.execPath, [join(link, 'merge-good-prs.mjs')], { encoding: 'utf8' })
  assert.equal(cli.status, 2, cli.stderr)
  assert.match(cli.stderr, /usage: merge-good-prs\.mjs/)
})
