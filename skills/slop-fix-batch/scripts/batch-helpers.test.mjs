import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { request, control } from './github-request.mjs';
import { canonicalIssues, collectIssues } from './collect-issues.mjs';
import { initialize, validateLedger, applyEvent, updateLedger, schedulingSnapshot, resumeSummary } from './batch-ledger.mjs';
import { stepCommands, verifyIntegrationPrerequisites, runCommand } from './batch-stack.mjs';
import { verifyPublication } from './verify-publication.mjs';
import { checkpoint, emptyCheckpoints, checkpointPlan } from './batch-checkpoints.mjs';
import { renderHandoff, renderReport } from './render-handoff.mjs';
import { workerSettings } from './worker-settings.mjs';
import { plan } from './batch-scheduler.mjs';
import { save } from './helper-common.mjs';
const sha = 'a'.repeat(40), head = 'b'.repeat(40);
const issue = { key: 'github.com/o/r/1', number: 1, url: 'https://github.com/o/r/issues/1', canonicalOrder: 0 };
const selection = { version: 1, complete: true, query: 'repo:o/r is:issue is:open', issues: [issue] };
const init = () => initialize({ version: 1, batchId: 'batch', coordinator: 'root', query: selection.query, repository: 'github.com/o/r', baseBranch: 'main', remote: 'origin', authorization: 'Fix selected issues', inspectedSha: sha, selection });
const group = { id: 'g', issues: [issue.key], requires: [], confirmed: true, acceptance: 'Fix behavior', dependencyEvidence: 'Independent inspected function' };
const stack = { id: 's', phase: 'building', groups: ['g'], layers: [], baseSha: sha, worktree: '/tmp/stack', fetchedAt: '2026-10-11T00:00:00Z', revalidationEvidence: 'Fetched base and inspected function' };
const layer = { groupId: 'g', requirementsSatisfied: true, headSha: head, workerSha: sha, checks: [{ command: 'node --test', status: 'passed', sha }], integrationChanged: false, realWorldValidation: { status: 'passed', sha, environment: 'local dev server', evidence: 'Reproduced the failure and confirmed the fix' } };
function event(ledger, type, fields = {}) { return { id: `e${ledger.revision}`, expectedRevision: ledger.revision, at: '2026-10-11T00:00:00Z', type, ...fields }; }
function apply(ledger, type, fields) { return applyEvent(ledger, event(ledger, type, fields), 'root'); }
function building(runtime = 'codex') { const initial = init(); initial.context.runtime = runtime; let l = apply(initial, 'groups', { groups: [group] }); return apply(l, 'stack', { value: stack }); }
function publication() {
  const l = { groupId: 'g', url: 'https://github.com/o/r/pull/2', headRepository: 'github.com/o/r', headBranch: 'kdy1/fix', baseBranch: 'main', headSha: head, baseSha: sha, title: 'Fix behavior', body: `Fix behavior\n\nCloses ${issue.url}`, closes: [issue.url] };
  return { version: 1, expected: { stackId: 's', baseBranch: 'main', layers: [l] }, observed: { complete: true, attachmentComplete: true, stackId: 's', layers: [{ ...l, state: 'OPEN', isDraft: false }], attachments: [l.url] } };
}
function ready() {
  let l = apply(building(), 'layer', { stackId: 's', value: layer });
  l = apply(l, 'publication', { stackId: 's', verification: publication() });
  l = apply(l, 'coordination', { stackId: 's', value: { phase: 'ready', evidence: 'Verified registry ready after detach' } });
  return apply(l, 'ready', { stackId: 's', detachedSha: head, evidence: 'Clean detached checkout' });
}
function scratch(fn) { const dir = mkdtempSync(join(tmpdir(), 'batch-helpers-')); return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true })); }
const auth = { token: 'test-secret', namespace: 'identity-a' };
const response = (data, headers = {}, status = 200) => ({ status, headers, text: JSON.stringify(data) });
const input = dir => ({ version: 1, statePath: join(dir, 'request.json'), host: 'github.com', endpoint: '/repos/o/r/issues' });

test('conditional revalidation retains exact pages and authentication/API-version partition', () => scratch(async dir => {
  let calls = 0;
  const transport = async (_, options) => {
    calls++;
    if (calls === 2) { assert.equal(options.headers['If-None-Match'], 'tag'); return { status: 304, headers: {}, text: '' }; }
    assert.equal(options.headers['If-None-Match'], undefined); return response([{ number: calls }], { ETag: 'tag' });
  };
  const a = await request(input(dir), { auth, transport });
  const b = await request(input(dir), { auth, transport });
  assert.deepEqual(b.pages[0].data, a.pages[0].data); assert.equal(b.pages[0].revalidated, true);
  await request(input(dir), { auth: { ...auth, namespace: 'identity-b' }, transport });
  await request({ ...input(dir), apiVersion: 'different' }, { auth: { ...auth, namespace: 'identity-b' }, transport });
  assert.equal(readFileSync(input(dir).statePath, 'utf8').includes('test-secret'), false);
}));
test('304 without stored representation fails closed and locks are released', () => scratch(async dir => {
  await assert.rejects(request(input(dir), { auth, transport: async () => ({ status: 304, headers: {}, text: '' }) }), /304/);
  assert.equal((await request(input(dir), { auth, transport: async () => response([]) })).complete, true);
}));
test('all pages are collected; page failure retains incomplete status', () => scratch(async dir => {
  const url = 'https://api.github.com/repos/o/r/issues?page=2';
  let calls = 0;
  const transport = async () => ++calls === 1 ? response([1], { link: `<${url}>; rel="next"` }) : response([2]);
  const a = await request({ ...input(dir), paginate: true }, { auth, transport }); assert.equal(a.pages.length, 2);
  calls = 0;
  const b = await request({ ...input(dir), paginate: true }, { auth, transport: async (...args) => ++calls === 1 ? response([1], { link: `<${url}>; rel="next"` }) : Promise.reject(new Error('offline')) });
  assert.equal(b.complete, false); assert.equal(b.pages.length, 1);
}));
test('unsafe next links never send authentication outside the endpoint', () => scratch(async dir => {
  let calls = 0;
  await assert.rejects(request({ ...input(dir), paginate: true }, { auth, transport: async () => { calls++; return response([], { link: '<https://evil.test/page>; rel="next"' }); } }), /Unsafe/);
  assert.equal(calls, 1);
}));
test('primary cooldown applies to resource and secondary cooldown to the whole queue', () => scratch(async dir => {
  const now = () => 1000; let calls = 0;
  const transport = async () => { calls++; return response([], { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '100', 'x-ratelimit-resource': 'core' }); };
  await request(input(dir), { auth, now, transport });
  assert.equal((await request(input(dir), { auth, now, transport })).status, 'cooldown'); assert.equal(calls, 1);
  const limited = await request({ ...input(dir), resource: 'search' }, { auth, now, transport: async () => response({ message: 'secondary rate limit' }, { 'Retry-After': '90' }, 429) });
  assert.equal(limited.retryAt, 91000);
  assert.equal((await request({ ...input(dir), resource: 'graphql' }, { auth, now, transport })).status, 'cooldown');
}));
test('busy queue produces incomplete result without waiting or transport', () => scratch(async dir => {
  mkdirSync(`${input(dir).statePath}.lock`);
  assert.equal((await request(input(dir), { transport: () => assert.fail('must not call transport') })).status, 'busy');
}));
test('write interruption invalidates cache and blocks repeat attempts until reconciliation', () => scratch(async dir => {
  await request(input(dir), { auth, transport: async () => response([], { etag: 'a' }) });
  const write = { ...input(dir), method: 'PATCH', attempt: 'w1', body: { title: 'fixed' } };
  const failed = await request(write, { auth, transport: async () => { const state = JSON.parse(readFileSync(write.statePath)); assert.deepEqual(state.cache, {}); assert.equal(state.writes.w1.status, 'uncertain'); throw new Error('lost response'); } });
  assert.equal(failed.status, 'uncertain');
  assert.equal((await request(write, { auth })).status, 'blocked');
  assert.equal((await request({ ...write, attempt: 'w2' }, { auth })).status, 'uncertain');
  control({ version: 1, action: 'reconcile-write', statePath: write.statePath, attempt: 'w1', evidence: 'Fresh state confirmed failure' });
  assert.equal((await request({ ...write, attempt: 'w2' }, { auth, transport: async () => response({}) })).mutationResponseOnly, true);
}));
test('CLI limit observations preserve missing request counts and pause all resources', () => scratch(async dir => {
  control({ version: 1, statePath: input(dir).statePath, action: 'observe-cli', entryPoint: 'gh stack submit', limited: true });
  const state = JSON.parse(readFileSync(input(dir).statePath)); assert.equal(state.observations[0].exactRequestCount, null);
  assert.equal((await request(input(dir), { auth })).status, 'cooldown');
}));
const searchInput = { version: 1, query: selection.query, host: 'github.com', repository: 'o/r' };
const item = { number: 1, html_url: issue.url };
const observation = (items, total = items.length, incomplete = false) => ({ version: 1, complete: true, pages: [{ data: { total_count: total, incomplete_results: incomplete, items } }] });
test('selection preserves order, deduplicates and excludes PRs', () => {
  const result = canonicalIssues(searchInput, observation([item, item, { pull_request: {} }]));
  assert.equal(result.complete, true); assert.deepEqual(result.issues, [issue]);
});
test('selection rejects incomplete, capped, partial, changed-total and wrong-repository reads', () => {
  for (const read of [observation([item], 2), observation([], 1001), observation([], 0, true), { version: 1, complete: false, pages: [] }, observation([{ ...item, html_url: 'https://github.com/other/repo/issues/1' }])]) assert.equal(canonicalIssues(searchInput, read).complete, false);
  assert.equal(canonicalIssues(searchInput, observation([])).complete, true);
});
test('ledger preserves fixed list and idempotent events, rejecting conflicting ids/revisions/owners', () => {
  const l = init(), e = event(l, 'groups', { groups: [group] }), next = applyEvent(l, e, 'root');
  assert.deepEqual(applyEvent(next, e, 'root'), next);
  assert.throws(() => applyEvent(next, { ...e, groups: [] }, 'root'), /Conflicting/);
  assert.throws(() => applyEvent(next, { ...e, id: 'new' }, 'root'), /revision/);
  assert.throws(() => applyEvent(l, e, 'worker'), /coordinator/);
  assert.throws(() => apply(l, 'groups', { groups: [{ ...group, issues: ['other'] }] }), /fixed list/);
  assert.throws(() => apply(l, 'fixed-list', {}), /Unknown/);
});
test('ledger rejects cycles, cross-stack dependencies and missing original worker coverage', () => {
  assert.throws(() => apply(init(), 'groups', { groups: [{ ...group, requires: ['g'] }] }), /cycle/);
  assert.throws(() => apply(building(), 'layer', { stackId: 's', value: { ...layer, checks: [{ command: 'test', status: 'passed', sha: head }] } }), /original SHA/);
  assert.throws(() => apply(building(), 'layer', { stackId: 's', value: { ...layer, integrationChanged: true } }), /integration-change/);
});
test('layers require real-world validation; legacy not-performed records cannot be published', () => {
  const withRw = realWorldValidation => ({ ...layer, realWorldValidation });
  assert.throws(() => apply(building(), 'layer', { stackId: 's', value: withRw('not-performed') }), /legacy only/);
  assert.throws(() => apply(building(), 'layer', { stackId: 's', value: withRw(undefined) }), /Missing real-world/);
  assert.throws(() => apply(building(), 'layer', { stackId: 's', value: withRw({ status: 'blocked', reason: 'No device' }) }), /pass or be not applicable/);
  assert.throws(() => apply(building(), 'layer', { stackId: 's', value: withRw({ ...layer.realWorldValidation, sha: head }) }), /worker or changed integration SHA/);
  assert.throws(() => apply(building(), 'layer', { stackId: 's', value: withRw({ ...layer.realWorldValidation, evidence: '' }) }), /evidence/);
  assert.throws(() => apply(building(), 'layer', { stackId: 's', value: withRw({ status: 'not-applicable' }) }), /not applicable/);
  const integration = { ...layer, integrationChanged: true, integrationChecks: [{ command: 'node --test', status: 'passed', sha: head }], realWorldValidation: { ...layer.realWorldValidation, sha: head } };
  assert.equal(apply(building(), 'layer', { stackId: 's', value: integration }).stacks.s.layers[0].realWorldValidation.sha, head);
  const docs = apply(building(), 'layer', { stackId: 's', value: withRw({ status: 'not-applicable', reason: 'Documentation only' }) });
  assert.match(renderReport(docs), /real-world validation not applicable: Documentation only/);
  const legacy = structuredClone(building()); legacy.stacks.s.layers.push(withRw('not-performed'));
  validateLedger(legacy);
  assert.throws(() => apply(legacy, 'publication', { stackId: 's', verification: publication() }), /legacy only/);
  const published = structuredClone(ready()); published.stacks.s.layers[0].realWorldValidation = 'not-performed';
  validateLedger(published); assert.match(renderReport(published), /real-world validation not performed/);
  assert.match(renderReport(ready()), /real-world validation passed at a{40} in local dev server/);
});
test('ready requires complete publication, registry proof and detached exact tip', () => {
  assert.throws(() => apply(building(), 'ready', { stackId: 's', detachedSha: head, evidence: 'clean' }), /ready handoff/);
  assert.equal(ready().stacks.s.phase, 'ready');
  assert.throws(() => apply(ready(), 'layer', { stackId: 's', value: layer }), /protected/);
});
test('published layers and unknown publication attempts remain protected', () => {
  let l = apply(building(), 'layer', { stackId: 's', value: layer });
  l = apply(l, 'publication-attempt', { stackId: 's', value: { id: 'p1', status: 'uncertain' } });
  assert.throws(() => apply(l, 'layer', { stackId: 's', value: layer }), /publication blocks/);
  l = apply(l, 'publication', { stackId: 's', verification: publication() });
  assert.throws(() => apply(l, 'layer', { stackId: 's', value: layer }), /cannot change/);
});
test('uncertain workers retain slots and need reconciliation before completion', () => {
  let l = apply(init(), 'assignment', { value: { id: 'a', taskId: 't', lane: 'implementation', status: 'reserved', slots: 2 } });
  l = apply(l, 'assignment', { value: { ...l.assignments.a, status: 'uncertain' } });
  assert.throws(() => apply(l, 'assignment', { value: { ...l.assignments.a, status: 'finished', slots: 0, outcome: 'succeeded', evidence: 'stopped' } }), /reconciliation/);
  l = apply(l, 'scheduler', { value: { version: 1, capacity: 3, tasks: [] } });
  assert.equal(plan(schedulingSnapshot(l)).accounting.used, 2);
  l = apply(l, 'assignment', { value: { ...l.assignments.a, status: 'finished', slots: 0, outcome: 'succeeded', evidence: 'stopped and no writes' }, reconciled: true, evidence: 'Verified terminal agent and remote effects' });
  assert.equal(l.assignments.a.slots, 0);
});
test('atomic ledger updates never steal interrupted locks or overwrite conflicts', () => scratch(dir => {
  const path = join(dir, 'ledger.json'), l = init(); save(path, l);
  updateLedger(path, 'root', event(l, 'groups', { groups: [group] }));
  mkdirSync(`${path}.lock`);
  assert.throws(() => updateLedger(path, 'root', event(l, 'groups', { groups: [] })), /busy or interrupted/);
  assert.equal(JSON.parse(readFileSync(path)).revision, 1);
}));
test('publication detects identity, SHA, draft, body, closes, attachment and prefix errors', () => {
  assert.equal(verifyPublication(publication()).complete, true);
  for (const change of [p => p.observed.layers[0].headSha = sha, p => p.observed.layers[0].isDraft = true, p => p.observed.layers[0].body = 'Refs issue', p => p.observed.attachments = [], p => p.observed.layers.push(p.observed.layers[0]), p => p.observed.complete = false, p => p.observed.layers[0].baseSha = head]) {
    const p = publication(); change(p); assert.equal(verifyPublication(p).complete, false);
  }
});
test('checkpoint pass captures events and PRs; arrivals remain pending and due immediately', () => {
  let c = checkpoint(emptyCheckpoints(), { type: 'enqueue', id: 'e1', stackId: 's' });
  c = checkpoint(c, { type: 'start', passId: 'p', at: 1000, prs: ['pr1'] });
  assert.throws(() => checkpoint(c, { type: 'start', passId: 'another', at: 1001, prs: [] }), /active/);
  c = checkpoint(c, { type: 'enqueue', id: 'e2', stackId: 's' });
  c = checkpoint(c, { type: 'finish', passId: 'p', at: 2000, full: true, nextFullAt: 5000, refresh: { s: 9000 }, inventory: { complete: true, prs: [{ url: 'pr1', readComplete: true, state: 'OPEN', headSha: head, baseSha: sha, readAt: 1500 }] } });
  assert.deepEqual(c.pending.map(e => e.id), ['e2']); assert.equal(c.refresh.s, 0); assert.equal(c.nextFullAt, 5000);
});
test('partial pass cannot claim full inventory or terminate; changed heads invalidate candidates', () => {
  let c = checkpoint(emptyCheckpoints(), { type: 'start', passId: 'p', at: 1000, prs: ['pr1', 'pr2'] });
  c = checkpoint(c, { type: 'finish', passId: 'p', at: 2000, inventory: { complete: true, prs: [{ url: 'pr1', readComplete: true, state: 'OPEN', headSha: head, baseSha: sha, readAt: 1500 }] } });
  assert.equal(c.inventory.complete, false);
  c = checkpoint(c, { type: 'candidate', queue: 'merge', stackId: 's', prs: ['pr1'], evidence: 'inventory at time' });
  c = checkpoint(c, { type: 'invalidate', stackId: 's' }); assert.equal(c.candidates.merge[0].stale, true);
  assert.equal(checkpointPlan({ ...ready(), checkpoints: c, implementationEnded: true }, 1000).stop, false);
});
test('termination requires exact current terminal PR set and no protected or unknown work', () => {
  const l = ready(); l.implementationEnded = true; l.checkpoints.pending = [];
  l.checkpoints.inventory = { complete: true, prs: [{ url: l.stacks.s.layers[0].url, state: 'MERGED', readComplete: true, headSha: head, baseSha: sha, readAt: 1500 }] };
  assert.equal(checkpointPlan(l, 1000).stop, true);
  l.stacks.s.outstandingEffects = true; assert.equal(checkpointPlan(l, 1000).stop, false);
});
function assignment() { return { scope: 'selected issue', repositoryInstructions: 'AGENTS.md', concurrency: 'one slot; no nested allocation', estimateEvidence: 'inspected function', requestHelper: '/skill/github-request.mjs', requestState: '/batch/api.json', schedulerHelper: '/skill/batch-scheduler.mjs', timingState: '/batch/timing.json', ledgerPath: '/batch/ledger.json', checkout: '/tmp/worker', inspectedSha: sha, issueKeys: [issue.key] }; }
test('handoff distinguishes Plan Mode, preparation and recorded START; rejects placeholders', () => {
  const i = { version: 1, mode: 'plan', role: 'investigation', phase: 'prepare', ledger: init(), assignment: assignment() };
  assert.match(renderHandoff(i), /Read-only preparation only/);
  const renderedSettings = JSON.parse(renderHandoff(i).match(/```json\n([\s\S]*?)\n```/)[1]);
  assert.deepEqual(renderedSettings, workerSettings(i.role));
  assert.throws(() => renderHandoff({ ...i, role: 'stack-execution' }), /Plan Mode/);
  assert.throws(() => renderHandoff({ ...i, assignment: { ...assignment(), scope: '<scope>' } }), /placeholder/);
  assert.throws(() => renderHandoff({ ...i, mode: 'execution', phase: 'start' }), /persisted assignment/);
  assert.throws(() => renderHandoff({ ...i, assignment: { ...assignment(), inspectedSha: 'main' } }), /SHA/);
});
test('handoff asks each worker to register its gh-bot-auth thread only in a bot batch', () => {
  const i = { version: 1, mode: 'plan', role: 'investigation', phase: 'prepare', ledger: init(), assignment: assignment() };
  assert.doesNotMatch(renderHandoff(i), /gh-bot-auth/);
  const withContext = context => ({ ...i, ledger: { ...i.ledger, context: { ...i.ledger.context, ...context } } });
  const text = renderHandoff(withContext({ githubAccount: 'gh-bot-auth', humanLogin: 'human' }));
  assert.match(text, /## GitHub account\n\nThis batch uses the gh-bot-auth bot\. Run `gh-bot-auth activate --repo [\w.-]+\/[\w.-]+` as your first command/);
  assert.match(text, /use the human login `human` instead of `@me`/);
  assert.match(text, /Unless it reports `active: true`, stop/);
  assert.match(text, /git var GIT_AUTHOR_IDENT.*git var GIT_COMMITTER_IDENT.*stop and report/);
  const normal = renderHandoff(withContext({ githubAccount: 'normal' }));
  assert.doesNotMatch(normal, /gh-bot-auth/);
  for (const message of [renderHandoff(i), normal, text]) {
    assert.match(message, /Never change `user.name`, `user.email`.*any Git config file/);
    assert.match(message, /even temporarily.*nested workers, including repairs/);
  }
  assert.throws(() => renderHandoff(withContext({ githubAccount: 'other' })), /Unknown GitHub account mode/);
  assert.throws(() => renderHandoff(withContext({ githubAccount: 'gh-bot-auth', humanLogin: 'a b' })), /Invalid human login/);
});
test('report distinguishes publication from closure and original worker SHA from publication head', () => {
  let l = ready(); let report = renderReport(l);
  assert.match(report, /closure unverified/); assert.ok(report.includes(sha)); assert.ok(report.includes(head));
  l = apply(l, 'closure', { issueKey: issue.key, value: { targetSha: head, state: 'CLOSED', stateReason: 'COMPLETED', commentUrl: `${issue.url}#issuecomment-1`, evidence: 'All target requirements verified' } });
  report = renderReport(l); assert.match(report, /verified closure/);
});
test('fixture connects collection, ledger, scheduler, publication, checkpoints and report', () => scratch(async dir => {
  const collected = await collectIssues({ ...searchInput, statePath: join(dir, 'api.json') }, { auth, transport: async () => response(observation([item]).pages[0].data) });
  assert.equal(collected.complete, true);
  let l = initialize({ ...init(), selection: collected });
  l = apply(l, 'groups', { groups: [group] }); l = apply(l, 'stack', { value: stack });
  l = apply(l, 'scheduler', { value: { version: 1, capacity: 1, tasks: [{ id: 'implement', stack: 's', lane: 'implementation', status: 'pending', eligible: true, requires: [] }] } });
  assert.equal(plan(schedulingSnapshot(l)).allocations[0].id, 'implement');
  l = apply(l, 'layer', { stackId: 's', value: layer }); l = apply(l, 'publication', { stackId: 's', verification: publication() });
  assert.equal(l.checkpoints.pending.length, 1); assert.match(renderReport(l), /implemented and published/);
}));
test('every helper CLI provides help without remote access', () => {
  for (const name of ['github-request', 'collect-issues', 'batch-ledger', 'verify-publication', 'batch-checkpoints', 'render-handoff']) {
    const result = spawnSync(process.execPath, [new URL(`./${name}.mjs`, import.meta.url).pathname, '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /\.mjs/);
  }
});

test('GraphQL read queries are uncached, errors remain incomplete and mutations cannot bypass write rules', () => scratch(async dir => {
  const gql = { ...input(dir), endpoint: '/graphql', method: 'POST', operation: 'graphql-read', body: { query: 'query { viewer { login } }' } };
  assert.equal((await request(gql, { auth, transport: async () => response({ data: { viewer: { login: 'user' } } }) })).complete, true);
  assert.deepEqual(JSON.parse(readFileSync(gql.statePath)).writes, {});
  assert.deepEqual(JSON.parse(readFileSync(gql.statePath)).cache, {});
  assert.equal((await request(gql, { auth, transport: async () => response({ data: {}, errors: [{ message: 'incomplete' }] }) })).complete, false);
  await assert.rejects(request({ ...gql, body: { query: 'mutation { closeIssue { clientMutationId } }' } }, { auth }), /explicit query/);
}));
test('enterprise request uses enterprise API paths and malformed pagination is blocked', () => scratch(async dir => {
  await request({ ...input(dir), host: 'github.enterprise.test' }, { auth, transport: async url => { assert.equal(url, 'https://github.enterprise.test/api/v3/repos/o/r/issues'); return response([]); } });
  await request({ ...input(dir), host: 'github.enterprise.test', endpoint: '/graphql', method: 'POST', operation: 'graphql-read', body: { query: '{ viewer { login } }' } }, { auth, transport: async url => { assert.equal(url, 'https://github.enterprise.test/api/graphql'); return response({ data: {} }); } });
  await assert.rejects(request({ ...input(dir), paginate: true }, { auth, transport: async () => response([], { link: 'broken; rel="next"' }) }), /Malformed/);
}));
test('5xx and invalid write responses are uncertain, while HTTP rejection is never automatically retried', () => scratch(async dir => {
  const w = { ...input(dir), method: 'PUT', attempt: 'w1' }; let calls = 0;
  const result = await request(w, { auth, transport: async () => { calls++; return response({}, {}, 503); } });
  assert.equal(result.status, 'uncertain'); assert.equal(calls, 1);
  control({ version: 1, action: 'reconcile-write', statePath: w.statePath, attempt: 'w1', evidence: 'Remote confirmed no effects' });
  assert.equal((await request({ ...w, attempt: 'w2' }, { auth, transport: async () => ({ status: 200, headers: {}, text: 'invalid' }) })).status, 'uncertain');
  assert.equal(JSON.parse(readFileSync(w.statePath)).writes.w2.status, 'uncertain');
}));
test('legacy import blocks missing evidence without creating a new ledger', () => scratch(dir => {
  const source = join(dir, 'old.json'), dest = join(dir, 'ledger.json'); save(source, { version: 1 });
  const result = spawnSync(process.execPath, [new URL('./batch-ledger.mjs', import.meta.url).pathname, 'import', dest, source], { encoding: 'utf8' });
  assert.equal(result.status, 2); assert.match(result.stdout, /explicit recovery/); assert.throws(() => readFileSync(dest), /ENOENT/);
}));
test('new independent groups can be confirmed while another stack is building', () => {
  const i2 = { ...issue, key: 'github.com/o/r/3', number: 3, url: 'https://github.com/o/r/issues/3', canonicalOrder: 1 };
  let l = initialize({ ...init(), selection: { ...selection, issues: [issue, i2] } });
  l = apply(l, 'groups', { groups: [group] }); l = apply(l, 'stack', { value: stack });
  l = apply(l, 'group', { value: { ...group, id: 'g2', issues: [i2.key] } }); assert.ok(l.groups.g2);
  assert.throws(() => apply(l, 'group', { value: group }), /Constructed group/);
});
test('pass invalidation during network reads cannot be erased by finishing the captured pass', () => {
  let c = checkpoint(emptyCheckpoints(), { type: 'start', passId: 'p', at: 1000, prs: ['pr'] });
  c = checkpoint(c, { type: 'invalidate', stackId: 's' });
  c = checkpoint(c, { type: 'finish', passId: 'p', at: 2000, refresh: { s: 9999 }, inventory: { complete: true, prs: [{ url: 'pr', state: 'OPEN', headSha: head, baseSha: sha, readAt: 1500, readComplete: true }] } });
  assert.equal(c.inventory.complete, false); assert.equal(c.refresh.s, 0);
});
test('stale or missing head/base inventory cannot qualify as current full coverage', () => {
  const c = checkpoint(emptyCheckpoints(), { type: 'start', passId: 'p', at: 1000, prs: ['pr'] });
  for (const pr of [{ url: 'pr', readComplete: true }, { url: 'pr', state: 'MERGED', headSha: head, baseSha: sha, readAt: 500, readComplete: true }]) {
    assert.equal(checkpoint(c, { type: 'finish', passId: 'p', at: 2000, inventory: { complete: true, prs: [pr] } }).inventory.complete, false);
  }
});
test('implementation START validates actual worker, separate checkout and SHA coverage', () => {
  let l = building();
  const recorded = { id: 'a', taskId: 'implement', lane: 'implementation', stackId: 's', status: 'reserved', slots: 1, worker: 'child', worktree: '/tmp/worker', startSha: sha };
  l = apply(l, 'assignment', { value: recorded });
  const a = { ...assignment(), assignmentId: 'a', worker: 'child', stackId: 's', groupId: 'g', acceptance: 'Fix behavior', integrationWorktree: '/tmp/stack', dependencyEvidence: 'No prerequisites', startSha: sha, branch: 'kdy1/worker', prerequisiteChecks: 'Independent base revalidated', checkCommands: ['node --test'], repositoryCheckCommands: [], requiredExecutionTimes: 'none' };
  assert.match(renderHandoff({ version: 1, mode: 'execution', role: 'implementation', phase: 'start', ledger: l, assignment: a }), /START only/);
  assert.throws(() => renderHandoff({ version: 1, mode: 'execution', role: 'implementation', phase: 'start', ledger: l, assignment: { ...a, worker: 'wrong' } }), /worker identity/);
  assert.throws(() => renderHandoff({ version: 1, mode: 'execution', role: 'implementation', phase: 'start', ledger: l, assignment: { ...a, startSha: head } }), /SHA differs/);

});
test('coordinator maintenance handoff consumes no child slot and preserves conditional gates', () => {
  const l = apply(ready(), 'maintenance', { value: { mode: 'batch', management: 'direct', state: 'active' } }); const a = { ...assignment(), worker: 'root', batchSkill: '/skills/slop-fix-batch/SKILL.md', batchReference: '/skills/slop-fix-batch/references/batch-maintenance.md', coordinationRoot: '/repo/.git/coordination', capacityAccounting: 'one free slot' };
  assert.match(renderHandoff({ version: 1, mode: 'execution', role: 'maintenance', phase: 'start', ledger: l, assignment: a }), /fresh review\/CI\/membership gates/);
  assert.deepEqual(l.assignments, {});
  assert.throws(() => renderHandoff({ version: 1, mode: 'plan', role: 'maintenance', phase: 'start', ledger: l, assignment: a }), /Plan Mode permits read-only assignments only/);
  assert.throws(() => renderHandoff({ version: 1, mode: 'execution', role: 'maintenance', phase: 'start', ledger: building(), assignment: a }), /coordinator identity and ready handoff/);
  assert.throws(() => renderHandoff({ version: 1, mode: 'execution', role: 'maintenance', phase: 'start', ledger: l, assignment: { ...a, worker: 'child' } }), /coordinator identity and ready handoff/);
  assert.throws(() => renderHandoff({ version: 1, mode: 'execution', role: 'maintenance', phase: 'start', ledger: l, assignment: { ...a, batchSkill: undefined } }), /absolute path/);
});

test('direct maintenance needs no automation identity and preserves checkpoint completion gates', () => {
  let l = apply(ready(), 'maintenance', { value: { mode: 'batch', management: 'direct', state: 'active', authorization: 'Fix selected issues' } });
  assert.equal(l.maintenance.automationId, undefined);
  assert.equal(validateLedger(l).maintenance.management, 'direct');
  l = apply(l, 'implementation-ended');
  assert.equal(checkpointPlan(l, 1000).stop, false);
  const url = l.stacks.s.layers[0].url;
  l = apply(l, 'checkpoint', { value: { type: 'start', passId: 'terminal', at: 1000, prs: [url] } });
  l = apply(l, 'checkpoint', { value: { type: 'finish', passId: 'terminal', at: 2000,
    inventory: { complete: true, prs: [{ url, readComplete: true, state: 'MERGED', headSha: head, baseSha: sha, readAt: 1500 }] } } });
  assert.equal(checkpointPlan(l, 2000).stop, true);
  l = apply(l, 'maintenance', { value: { ...l.maintenance, state: 'completed' } });
  assert.equal(l.maintenance.state, 'completed');
  assert.equal(l.maintenance.automationId, undefined);
});

test('finished ledger assignments cannot leave stale active slots in scheduler snapshots', () => {
  let l = apply(init(), 'assignment', { value: { id: 'a', taskId: 'implement', lane: 'implementation', status: 'reserved', slots: 1 } });
  l = apply(l, 'scheduler', { value: { version: 1, capacity: 1, tasks: [{ id: 'implement', stack: 's', lane: 'implementation', status: 'active', eligible: false, slots: 1, requires: [] }] } });
  l = apply(l, 'assignment', { value: { ...l.assignments.a, status: 'finished', slots: 0, outcome: 'succeeded', evidence: 'Worker verified complete' } });
  const s = schedulingSnapshot(l); assert.equal(s.tasks[0].status, 'done'); assert.equal(plan(s).accounting.used, 0);
});
test('concurrent shared requests return busy immediately instead of duplicating transport', () => scratch(async dir => {
  let finish; let started;
  const entered = new Promise(resolve => started = resolve);
  const waiting = new Promise(resolve => finish = resolve);
  const a = request(input(dir), { auth, transport: async () => { started(); await waiting; return response([]); } });
  await entered;
  try { assert.equal((await request(input(dir), { auth, transport: () => assert.fail('duplicate transport') })).status, 'busy'); }
  finally { finish(); }
  assert.equal((await a).complete, true);
}));

function claudePublication() {
  const p = publication();
  p.runtime = 'claude-code';
  p.observed.attachmentStatus = 'not-applicable';
  p.observed.attachments = [];
  delete p.observed.attachmentComplete;
  return p;
}
test('runtime is recorded on initialization and old ledgers resume as Codex', () => {
  const l = init();
  assert.equal(l.context.runtime, 'codex');
  delete l.context.runtime;
  assert.equal(resumeSummary(l).runtime, 'codex');
  for (const runtime of [null, '', 'unknown', {}]) {
    l.context.runtime = runtime;
    assert.throws(() => validateLedger(l), /runtime/);
  }
  assert.equal(resumeSummary(building('claude-code')).runtime, 'claude-code');
});
test('Claude publication records attachment as not applicable while preserving remote gates', () => {
  const p = claudePublication();
  assert.equal(verifyPublication(p).complete, true);
  for (const change of [
    p => delete p.observed.attachmentStatus,
    p => p.observed.attachmentComplete = true,
    p => p.observed.attachments = [p.expected.layers[0].url],
    p => p.observed.complete = false,
    p => p.observed.layers[0].headSha = sha,
    p => p.observed.layers[0].baseSha = head,
    p => p.observed.layers[0].body = 'Wrong content',
    p => p.observed.layers.push(p.observed.layers[0]),
  ]) {
    const bad = claudePublication(); change(bad);
    assert.equal(verifyPublication(bad).complete, false);
  }
  let l = apply(building('claude-code'), 'layer', { stackId: 's', value: layer });
  l = apply(l, 'publication', { stackId: 's', verification: p });
  assert.equal(l.stacks.s.layers[0].publication.runtime, 'claude-code');
  assert.equal(l.stacks.s.layers[0].publication.attachmentStatus, 'not-applicable');
  assert.match(renderReport(l), /PR chat attachment: not-applicable/);
});
test('publication and staged submission cannot bypass the ledger runtime', () => {
  for (const runtime of ['codex', 'claude-code']) {
    const l = apply(building(runtime), 'layer', { stackId: 's', value: layer });
    const wrong = runtime === 'codex' ? claudePublication() : publication();
    assert.throws(() => apply(l, 'publication', { stackId: 's', verification: wrong }), /Runtime differs/);
    assert.throws(() => apply(l, 'publication-attempt', { stackId: 's', value: { id: 'p', preparedPrefix: wrong } }), /Runtime differs/);
    const staged = { ...l.stacks.s, publicationAttempt: { preparedPrefix: wrong } };
    assert.throws(() => stepCommands('submit', { remote: 'origin' }, staged, runtime), /Runtime differs/);
    const correct = runtime === 'codex' ? publication() : claudePublication();
    staged.publicationAttempt.preparedPrefix = correct;
    assert.deepEqual(stepCommands('submit', { remote: 'origin' }, staged, runtime), [['gh', ['stack', 'submit', '--auto', '--open', '--remote', 'origin']]]);
    const published = apply(l, 'publication', { stackId: 's', verification: correct });
    published.context.runtime = runtime === 'codex' ? 'claude-code' : 'codex';
    assert.throws(() => validateLedger(published), /Runtime differs/);
  }
});
test('Claude prepare and START retain the same worker, checkout and SHA checks', () => {
  let l = building('claude-code');
  const recorded = { id: 'a', taskId: 'implement', lane: 'implementation', stackId: 's', status: 'reserved', slots: 1, worker: 'claude-child', worktree: '/tmp/worker', startSha: sha };
  l = apply(l, 'assignment', { value: recorded });
  const a = { ...assignment(), assignmentId: 'a', worker: 'claude-child', stackId: 's', groupId: 'g', acceptance: 'Fix behavior', integrationWorktree: '/tmp/stack', dependencyEvidence: 'No prerequisites', startSha: sha, branch: 'kdy1/worker', prerequisiteChecks: 'Independent base revalidated', checkCommands: ['node --test'], repositoryCheckCommands: [], requiredExecutionTimes: 'none' };
  const i = { version: 1, mode: 'execution', role: 'implementation', phase: 'prepare', ledger: l, assignment: a };
  const prepared = renderHandoff(i);
  assert.match(prepared, /Pass these fields to Agent/);
  assert.match(prepared, /Never change `user.name`, `user.email`/);
  assert.match(renderHandoff({ ...i, phase: 'start' }), /Never change `user.name`, `user.email`/);
  assert.doesNotMatch(prepared, /collaboration\.spawn_agent|fork_turns|reasoning_effort/);
  assert.deepEqual(JSON.parse(prepared.match(/```json\n([\s\S]*?)\n```/)[1]), workerSettings('implementation', 'claude-code'));
  assert.match(renderHandoff({ ...i, phase: 'start' }), /START only/);
  assert.throws(() => renderHandoff({ ...i, runtime: 'codex' }), /Runtime differs/);
  assert.throws(() => renderHandoff({ ...i, runtime: 'unknown' }), /runtime/);
  for (const change of [{ worker: 'wrong' }, { checkout: '/tmp/wrong' }, { startSha: head }]) {
    assert.throws(() => renderHandoff({ ...i, phase: 'start', assignment: { ...a, ...change } }), /identity|checkout|SHA differs/);
  }
  assert.throws(() => renderHandoff({ ...i, mode: 'plan' }), /Plan Mode/);
});

function repairablePrefix() {
  const issues = [1, 2, 3].map((n, i) => ({ key: `github.com/o/r/${n}`, number: n, url: `https://github.com/o/r/issues/${n}`, canonicalOrder: i }));
  let l = initialize({ version: 1, batchId: 'batch', coordinator: 'root', query: selection.query, repository: 'github.com/o/r',
    baseBranch: 'main', remote: 'origin', authorization: 'Fix selected issues', inspectedSha: sha, selection: { ...selection, issues } });
  const groups = issues.map((x, i) => ({ ...group, id: `g${i}`, issues: [x.key], requires: i ? [`g${i - 1}`] : [] }));
  l = apply(l, 'groups', { groups }); l = apply(l, 'stack', { value: { ...stack, groups: groups.map(g => g.id) } });
  const entries = issues.map((x, i) => ({ ...publication().expected.layers[0], groupId: `g${i}`, url: `https://github.com/o/r/pull/${i + 4}`,
    headBranch: `fix-${i}`, baseBranch: i ? `fix-${i - 1}` : 'main', headSha: String(i + 1).repeat(40), baseSha: i ? String(i).repeat(40) : sha,
    body: `Fix behavior\n\nCloses ${x.url}`, closes: [x.url] }));
  const proof = entries => ({ version: 1, expected: { stackId: 's', baseBranch: 'main', layers: entries },
    observed: { complete: true, attachmentComplete: true, stackId: 's', layers: entries.map(e => ({ ...e, state: 'OPEN', isDraft: false })), attachments: entries.map(e => e.url) } });
  for (let i = 0; i < 2; i++) {
    l = apply(l, 'layer', { stackId: 's', value: { ...layer, groupId: `g${i}`, headSha: entries[i].headSha } });
    l = apply(l, 'publication', { stackId: 's', verification: proof(entries.slice(0, i + 1)) });
  }
  const assignment = { id: 'r', taskId: 'repair-task', lane: 'repair', stackId: 's', status: 'reserved', slots: 1, worker: 'child', worktree: '/tmp/repair', startSha: entries[0].headSha };
  l = apply(l, 'assignment', { value: assignment });
  const start = { stackId: 's', assignmentId: 'r', pr: entries[0].url, buildOwner: 'builder', evidence: 'Idle detached published prefix and known effects',
    coordination: { phase: 'building', mode: 'reserved', owner: 'reservation', token: 'reserved-token', evidence: 'Verified suspend-build result' } };
  return { l, entries, proof, assignment, start };
}
test('lower repair and upper replay update prefix evidence before construction resumes', () => {
  const f = repairablePrefix(); let l = apply(f.l, 'build-repair-start', f.start);
  assert.throws(() => apply(l, 'layer', { stackId: 's', value: { ...layer, groupId: 'g2' } }), /repair blocks integration/);
  assert.throws(() => apply(l, 'publication', { stackId: 's', verification: f.proof(f.entries.slice(0, 2)) }), /idle construction/);
  assert.throws(() => apply(l, 'ready', { stackId: 's', detachedSha: l.stacks.s.layers[1].headSha, evidence: 'detached' }), /repair remains/);
  assert.throws(() => apply(l, 'assignment', { value: { id: 'next', taskId: 'next', lane: 'implementation', stackId: 's', status: 'reserved', slots: 1 } }), /Construction cannot start/);
  l = apply(l, 'assignment', { value: { ...f.assignment, status: 'finished', slots: 0, outcome: 'succeeded', evidence: 'Remote heads, alignment and threads verified' } });
  const updated = f.entries.slice(0, 2).map((e, i) => ({ ...e, headSha: String(i + 7).repeat(40), baseSha: i ? '7'.repeat(40) : sha }));
  const result = { stackId: 's', reconciled: true, evidence: 'Verified target repair and upper replay; parent diffs retained', verification: f.proof(updated),
    coordination: { phase: 'building', mode: 'build', owner: 'builder', token: 'new-build-token', evidence: 'resume-build verified' },
    coverage: updated.map((e, i) => ({ groupId: e.groupId, oldParentSha: f.entries[i].baseSha, newParentSha: e.baseSha, checks: [{ command: 'node --test relevant', sha: e.headSha, status: 'passed' }] })) };
  assert.throws(() => apply(l, 'build-repair-result', { ...result, coverage: [] }), /Missing repair\/replay coverage/);
  const withBody = structuredClone(result);
  for (const entry of withBody.verification.expected.layers) entry.body += '\n\nRepair validation passed at ' + entry.headSha;
  withBody.verification.observed.layers = withBody.verification.expected.layers.map(e => ({ ...e, state: 'OPEN', isDraft: false }));
  const acceptedBody = apply(l, 'build-repair-result', withBody);
  assert.equal(acceptedBody.stacks.s.layers[0].publication.layer.body, withBody.verification.expected.layers[0].body);
  assert.equal(acceptedBody.stacks.s.repairHistory[0].layers[0].publication.layer.body, f.entries[0].body);
  const mismatchedBody = structuredClone(withBody);
  mismatchedBody.verification.observed.layers[0].body += '\nUnverified text';
  assert.throws(() => apply(l, 'build-repair-result', mismatchedBody));
  for (const field of ['title', 'headBranch']) {
    const changedIdentity = structuredClone(withBody);
    changedIdentity.verification.expected.layers[0][field] += '-changed';
    changedIdentity.verification.observed.layers[0][field] += '-changed';
    if (field === 'headBranch') {
      for (const side of ['expected', 'observed']) changedIdentity.verification[side].layers[1].baseBranch = changedIdentity.verification[side].layers[0].headBranch;
    }
    assert.throws(() => apply(l, 'build-repair-result', changedIdentity), /Repair cannot replace/);
  }
  const changedScope = structuredClone(withBody);
  for (const side of ['expected', 'observed']) changedScope.verification[side].layers[0].body += '\nCloses https://github.com/o/r/issues/999';
  assert.throws(() => apply(l, 'build-repair-result', changedScope));

  const changed = structuredClone(result); changed.verification.expected.layers[0].url = 'https://github.com/o/r/pull/999';
  assert.throws(() => apply(l, 'build-repair-result', changed));
  const unknown = apply(l, 'operation', { stackId: 's', value: { id: 'uncertain-push', kind: 'repair-push', owner: 'child', headSha: updated[0].headSha, status: 'uncertain' } });
  assert.throws(() => apply(unknown, 'build-repair-result', result), /Repair effects remain/);
  l = apply(l, 'build-repair-result', result);
  assert.equal(l.stacks.s.phase, 'building'); assert.equal(l.stacks.s.buildRepair, undefined);
  assert.equal(l.stacks.s.layers[0].workerSha, sha); assert.deepEqual(l.stacks.s.layers[0].checks, layer.checks);
  assert.equal(l.stacks.s.repairHistory[0].layers[0].headSha, f.entries[0].headSha);
  assert.equal(l.stacks.s.layers[1].publication.layer.baseSha, updated[0].headSha);
  assert.equal(l.checkpoints.refresh.s, 0);
  const last = { ...f.entries[2], baseSha: updated[1].headSha };
  l = apply(l, 'layer', { stackId: 's', value: { ...layer, groupId: 'g2', headSha: last.headSha } });
  l = apply(l, 'publication', { stackId: 's', verification: f.proof([...updated, last]) });
  l = apply(l, 'coordination', { stackId: 's', value: { phase: 'ready', evidence: 'Final full membership verified and detached' } });
  l = apply(l, 'ready', { stackId: 's', detachedSha: last.headSha, evidence: 'clean final tip' });
  assert.equal(l.stacks.s.phase, 'ready');
});
test('building repair handoff requires idle work and published target; START checks reservation', () => {
  const f = repairablePrefix();
  assert.throws(() => apply(f.l, 'build-repair-start', { ...f.start, pr: f.entries[2].url }), /published member/);
  const busy = apply(f.l, 'assignment', { value: { id: 'busy', taskId: 'busy', lane: 'publication', stackId: 's', status: 'reserved', slots: 1 } });
  assert.throws(() => apply(busy, 'build-repair-start', f.start), /Construction must be idle/);
  const handoff = { ...assignment(), issueKeys: [f.l.fixedIssues[0].key], worker: 'child', assignmentId: 'r', checkout: '/tmp/repair', stackId: 's', startSha: f.entries[0].headSha,
    prUrl: f.entries[0].url, repairSkill: '/skills/repair-pr/SKILL.md', coordinationHelper: '/skills/stack-coordination.mjs', reservationOwner: 'reservation', reservationToken: 'reserved-token' };
  const input = { version: 1, mode: 'execution', role: 'repair', phase: 'start', ledger: f.l, assignment: handoff };
  assert.throws(() => renderHandoff(input), /recorded published-member handoff/);
  const paused = apply(f.l, 'build-repair-start', f.start);
  assert.match(renderHandoff({ ...input, ledger: paused }), /Never merge/);
  const botRepair = renderHandoff({ ...input, ledger: { ...paused, context: { ...paused.context, githubAccount: 'gh-bot-auth' } } });
  assert.match(botRepair, /Never change `user.name`, `user.email`.*detached worktrees/);
  assert.match(botRepair, /git var GIT_AUTHOR_IDENT.*git var GIT_COMMITTER_IDENT.*stop and report/);
  assert.throws(() => renderHandoff({ ...input, ledger: paused, assignment: { ...handoff, reservationToken: 'wrong' } }), /recorded published-member handoff/);
});


test('completed worker result is revalidated after parent repair and rewritten ancestry', () => scratch(dir => {
  const git = (...args) => runCommand('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], dir);
  git('init', '-b', 'main');
  save(join(dir, 'base.json'), { value: 'base' }); git('add', '.'); git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-c', 'parent'); save(join(dir, 'parent.json'), { value: 'old' }); git('add', '.'); git('commit', '-m', 'parent');
  const oldParent = git('rev-parse', 'HEAD');
  git('switch', '-c', 'worker'); save(join(dir, 'child.json'), { value: 'child' }); git('add', '.'); git('commit', '-m', 'worker');
  const worker = git('rev-parse', 'HEAD');
  git('switch', 'parent'); save(join(dir, 'parent.json'), { value: 'fixed' }); git('add', '.'); git('commit', '-m', 'repair');
  const appended = git('rev-parse', 'HEAD');
  const a = { workerStartSha: oldParent, worktree: dir }, s = { repairHistory: [{ evidence: 'parent fixed' }] }, g = { requires: ['parent'] };
  assert.throws(() => verifyIntegrationPrerequisites(a, s, g, appended), /Stale prerequisite/);
  a.prerequisiteRevalidation = { oldStartSha: oldParent, newStartSha: appended, integrationChanged: true, evidence: 'Compared contracts and child acceptance against fixed parent' };
  verifyIntegrationPrerequisites(a, s, g, appended);
  git('switch', '-c', 'replayed-parent', base); save(join(dir, 'parent.json'), { value: 'fixed' }); git('add', '.'); git('commit', '-m', 'replayed fixed parent');
  const rewritten = git('rev-parse', 'HEAD');
  assert.throws(() => verifyIntegrationPrerequisites(a, s, g, rewritten), /Stale prerequisite/);
  a.prerequisiteRevalidation.newStartSha = rewritten;
  verifyIntegrationPrerequisites(a, s, g, rewritten);
  git('cherry-pick', worker);
  assert.equal(JSON.parse(readFileSync(join(dir, 'child.json'))).value, 'child');
  assert.equal(JSON.parse(readFileSync(join(dir, 'parent.json'))).value, 'fixed');
}));
