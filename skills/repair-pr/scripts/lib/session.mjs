import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { assert, git, run, head, readJSON, saveJSON, outsideSource, canonicalPath, readPR } from './common.mjs';
import { preflight } from './preflight.mjs';

export function loadSession(file) {
  const s = readJSON(outsideSource(file));
  assert(s.version === 1 && s.id && Array.isArray(s.problems) && Array.isArray(s.finalValidation) && s.pr?.url && s.startSha && s.root && s.commonDir, 'Unsupported or corrupt repair session');
  assert(s.root === canonicalPath(git('rev-parse', '--show-toplevel')) && s.commonDir === canonicalPath(git('rev-parse', '--path-format=absolute', '--git-common-dir')), 'Session belongs to another checkout or Git common directory');
  assert(s.threadOutcomes && typeof s.threadOutcomes === 'object' && !Array.isArray(s.threadOutcomes), 'Invalid thread outcomes');
  s.threadOutcomes = Object.assign(Object.create(null), s.threadOutcomes);
  return s;
}
export function saveSession(file, s) { s.updatedAt = new Date().toISOString(); saveJSON(file, s); }
function sha(value) { assert(typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value), 'Expected a full commit SHA'); return git('rev-parse', '--verify', `${value}^{commit}`); }
export function ancestor(a, b, message = `${a} is not an ancestor of ${b}`) {
  // Exit 1 means "not an ancestor", including unrelated histories; other codes are errors.
  const r = run('git', ['merge-base', '--is-ancestor', a, b], true);
  assert(r.status === 0 || r.status === 1, `git merge-base failed: ${r.stderr.trim() || r.status}`);
  assert(r.status === 0, message);
}
export function validations(values, revision = null) {
  assert(Array.isArray(values) && values.length > 0, 'Validation records are required');
  for (const v of values) {
    assert(typeof v.command === 'string' && v.command.trim() && ['passed', 'failed', 'skipped'].includes(v.result), 'Invalid validation record');
    sha(v.revision);
    if (revision) assert(v.revision === revision, 'Validation revision differs from the covered revision');
  }
}
export function initSession(file, pr, stackFile) {
  assert(!existsSync(file), 'Session already exists; reconcile it instead of initializing again');
  const ownership = stackFile ? readJSON(stackFile) : null;
  const check = preflight(pr, ownership);
  assert(check.ready, check.blockers.join('; '));
  assert(check.headSha === check.pr.headSha, 'Initial local head must match the remote PR head; reconcile pre-existing commits');
  let stack = null;
  if (check.stack) {
    assert(ownership?.owner && ownership.token && ownership.snapshotPath, 'Stack initialization requires held owner/token and pre-change snapshotPath');
    assert(check.stack.lock?.owner === ownership.owner && check.stack.lock?.token === ownership.token, 'Acquire or claim the stack token before session initialization');
    const snapshotPath = outsideSource(ownership.snapshotPath);
    const snapshot = readJSON(snapshotPath);
    assert(Array.isArray(snapshot.layers) && snapshot.layers.length === check.stack.layers.length, 'Snapshot must contain every registered stack layer');
    for (let i = 0; i < snapshot.layers.length; i++) {
      const l = snapshot.layers[i], registered = check.stack.layers[i];
      assert(l.pr === registered.pr && l.branch === registered.branch && l.headRepository === registered.headRepository && typeof l.baseBranch === 'string', 'Snapshot identity/order mismatch');
      sha(l.headSha);
      const actual = readPR(l.pr);
      assert(['OPEN', 'MERGED'].includes(actual.state) && actual.headSha === l.headSha && actual.headRepository === l.headRepository && actual.headBranch === l.branch && actual.baseBranch === l.baseBranch, 'Snapshot remote identity/head/base mismatch');
      if (actual.state === 'OPEN' && (i > 0 || l.inheritedBoundary)) { sha(l.inheritedBoundary); ancestor(l.inheritedBoundary, l.headSha); }
      l.state = actual.state; l.mergeSha = actual.mergeSha;
    }
    assert(snapshot.layers.find(l => l.pr === check.pr.url)?.headSha === check.headSha, 'Snapshot target head is stale');
    stack = { id: check.stack.id, root: check.commonDir, owner: ownership.owner, token: ownership.token, snapshotPath, initialLayers: snapshot.layers };
  } else assert(!ownership, 'Stack ownership supplied for an ordinary PR');
  const s = { version: 1, id: randomUUID(), root: check.root, commonDir: check.commonDir, pr: check.pr,
    startSha: check.headSha, branch: check.branch, baseRemote: check.baseRemote, pushRemote: check.pushRemote,
    mode: check.mode, stack, problems: [], finalValidation: [], validationHistory: [], publication: null, threadOutcomes: {}, createdAt: new Date().toISOString() };
  saveSession(file, s); return s;
}
// Replaying the layer changes its commit IDs. Keep the original remote tip
// for the lease and count subsequent repair commits from the replayed tip.
function recordRebase(s, value) {
  assert(!s.rebase && !s.problems.length && !s.stackPublication && !s.finalValidation.length,
    'Record the rebase once, before recording other repairs');
  const old = sha(value.oldBoundary), onto = sha(value.onto), tip = sha(value.headSha);
  assert(head() === tip && tip !== s.startSha && !git('status', '--porcelain'), 'Expected a clean rebased head');
  assert(typeof value.evidence === 'string' && value.evidence.trim(), 'Missing rebase evidence');
  validations(value.validation, tip);
  const baseRef = `refs/remotes/${s.baseRemote}/${s.pr.baseBranch}`;
  assert(git('rev-parse', '--verify', baseRef) === onto, 'Rebase does not use the fetched PR base');
  const layer = s.stack?.initialLayers.find(l => l.pr === s.pr.url);
  const boundary = layer?.inheritedBoundary ?? git('merge-base', '--all', s.startSha, onto);
  assert(old === boundary && old !== onto, 'Rebase boundary differs from the original layer');
  ancestor(old, s.startSha);
  ancestor(onto, tip);
  // Conflict resolutions can change the patch. Preserve author, subject and
  // order, and require a range-diff review before recording the result.
  const series = (base, end) => git('log', '--reverse', '--format=%an%x00%ae%x00%s', `${base}..${end}`);
  const before = series(old, s.startSha);
  assert(before && before === series(onto, tip), 'Rebase dropped, added or changed layer commits');
  s.rebase = value;
}

export function verifySession(s, final = false) {
  assert(Array.isArray(s.problems) && Array.isArray(s.finalValidation) && s.threadOutcomes && ['ordinary', 'stack'].includes(s.mode), 'Invalid session structure');
  sha(s.startSha);
  const branch = git('symbolic-ref', '--short', 'HEAD');
  assert(branch === s.branch, `Current branch ${branch} differs from session branch ${s.branch}; switch to it first`);
  const current = head(), ids = new Set(), commits = new Set(), threads = new Set();
  const repairStart = s.rebase?.headSha ?? s.startSha;
  const replay = s.stackPublication?.repairCommits ?? [];
  assert(Array.isArray(replay), 'Invalid replay mapping');
  assert(new Set(replay.map(x => x.problemId)).size === replay.length, 'Duplicate replay mapping');
  for (const mapping of replay) assert(s.problems.some(p => p.id === mapping.problemId && p.commit), 'Unknown repair in replay mapping');
  for (const p of s.problems) {
    assert(typeof p.id === 'string' && p.id.trim() && !ids.has(p.id), 'Duplicate or missing problem id'); ids.add(p.id);
    assert(['merge', 'review', 'ci', 'codspeed'].includes(p.kind) && typeof p.evidence === 'string' && p.evidence.trim(), 'Problem requires kind and evidence');
    assert(Array.isArray(p.threads), 'Problem threads must be an array');
    if (p.commit) {
      sha(p.commit); assert(!commits.has(p.commit), 'Independent problems cannot share a commit'); commits.add(p.commit);
      validations(p.validation, p.commit);
    } else assert(p.kind === 'review', 'Merge, CI, and CodSpeed repairs require a commit');
    for (const t of p.threads) {
      assert(typeof t.id === 'string' && t.id.trim() && !threads.has(t.id), 'Duplicate or invalid thread id'); threads.add(t.id);
      assert(['fixed', 'incorrect', 'blocked'].includes(t.disposition) && typeof t.evidence === 'string' && t.evidence.trim(), 'Thread requires disposition and evidence');
      if (t.disposition === 'fixed') assert(p.commit, 'Fixed thread requires a repair commit');
      if (t.findingCommentId) assert(typeof t.findingCommentId === 'string' && t.findingCommentId.trim(), 'Invalid finding comment id');
      if (t.replyBodyFile) assert(t.disposition === 'incorrect' && typeof t.replyBodyFile === 'string', 'Only incorrect findings may have optional reply files');
      if (t.reassessment) assert(typeof t.reassessment.evidence === 'string' && t.reassessment.evidence.trim(), 'Reassessment requires evidence');
    }
    if (p.commit) {
      const mapped = replay.find(x => x.problemId === p.id)?.commit ?? p.commit;
      sha(mapped); ancestor(mapped, current);
      if (!s.stackPublication) ancestor(repairStart, mapped, `Repair ${mapped} does not descend from session start ${repairStart}; commit repairs on the original head and record replayed SHAs through stackPublication`);
    }
  }
  if (s.mode === 'ordinary' || !s.stackPublication) {
    ancestor(repairStart, current);
    const actual = git('rev-list', '--first-parent', `${repairStart}..${current}`).split('\n').filter(Boolean);
    assert(actual.length === commits.size && actual.every(c => commits.has(c)), 'Unrecorded or missing repair commits');
  } else {
    // Restacking can replace target history. Compare both versions with the saved
    // layer boundary; the stack workflow supplies the per-problem SHA mapping.
    assert(s.stack && s.stackPublication.complete === true, 'Incomplete stack publication');
    const layer = s.stack.initialLayers.find(l => l.pr === s.pr.url);
    const boundary = sha(s.stackPublication.targetBoundary);
    ancestor(boundary, current);
    const original = s.rebase?.onto ?? layer.inheritedBoundary ?? s.stackPublication.targetBoundary;
    if (s.rebase && boundary === original) ancestor(repairStart, current);
    const ownCount = git('rev-list', '--first-parent', `${original}..${repairStart}`).split('\n').filter(Boolean).length;
    const actual = git('rev-list', '--first-parent', `${boundary}..${current}`).split('\n').filter(Boolean);
    assert(actual.length === ownCount + commits.size, 'Restack dropped or added target commits; reconcile ranges');
    for (const p of s.problems.filter(p => p.commit)) {
      const mapped = replay.find(x => x.problemId === p.id)?.commit ?? p.commit;
      assert(actual.includes(mapped), 'Mapped repair is outside the target layer');
    }
    if (boundary !== original) assert(replay.length === commits.size, 'Restacked target requires a mapping for every repair commit');
    assert(new Set(replay.map(x => x.commit)).size === replay.length, 'Independent repairs share a replayed commit');
  }
  for (const v of s.finalValidation) { validations([v]); assert(v.revision === current, 'Final validation revision differs from current head'); }
  if (final) { assert(!git('status', '--porcelain'), 'Worktree is not clean'); validations(s.finalValidation, current); }
  return { valid: true, headSha: current, problems: ids.size, commits: commits.size, threads: threads.size };
}
export function recordSession(file, input) {
  const s = loadSession(file);
  assert(Object.keys(input).length === 1, 'Record exactly one rebase, problem, validation, stackPublication, or reassessment');
  if (input.reassessment) return recordReassessment(file, s, input.reassessment);
  assert(!s.publication && !Object.keys(s.threadOutcomes).length, 'Reconcile pending publication/thread writes before changing records');
  if (input.rebase) recordRebase(s, input.rebase);
  else if (input.problem) { s.problems.push(input.problem); s.finalValidation = []; }
  else if (input.validation) {
    s.validationHistory ??= []; s.validationHistory.push(input.validation);
    s.finalValidation = s.finalValidation.filter(v => v.command !== input.validation.command);
    s.finalValidation.push(input.validation);
  }
  else if (input.stackPublication) { assert(s.mode === 'stack', 'Stack results require a stack session'); s.stackPublication = input.stackPublication; s.finalValidation = []; }
  else throw new Error('Expected rebase, problem, validation, stackPublication, or reassessment');
  // Recording one problem must not demand that later unrecorded repairs already
  // have entries, but all recorded data is validated before accepting it.
  verifySession(s);
  saveSession(file, s); return s;
}
// A thread can become outdated only after publication, so reassessment is the one
// record accepted afterwards. It never changes commits or validation.
function recordReassessment(file, s, r) {
  const t = s.problems.flatMap(p => p.threads).find(x => x.id === r?.threadId);
  assert(t, 'Reassessment requires a recorded thread');
  assert(!s.threadOutcomes[t.id], `Writes already started for ${t.id}; reconcile them instead`);
  assert(typeof r.evidence === 'string' && r.evidence.trim(), 'Reassessment requires evidence');
  if (r.disposition !== undefined) t.disposition = r.disposition;
  t.reassessment = { evidence: r.evidence, at: new Date().toISOString() };
  verifySession(s);
  saveSession(file, s); return s;
}
