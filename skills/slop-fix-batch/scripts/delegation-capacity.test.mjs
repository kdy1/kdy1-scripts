import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initialize, applyEvent, validateLedger } from './batch-ledger.mjs';
import { raiseCapacity } from './delegation-capacity.mjs';
import { readJson, save } from './helper-common.mjs';

const base = 'a'.repeat(40), at = '2026-10-11T00:00:00Z';
const issues = [{ key: 'github.com/o/r/1', number: 1, url: 'https://github.com/o/r/issues/1', canonicalOrder: 0 }];
function ledger({ delegated = true } = {}) {
  const query = 'repo:o/r is:issue is:open';
  let l = initialize({ version: 1, batchId: 'b', coordinator: 'root', query, repository: 'github.com/o/r', baseBranch: 'main', remote: 'origin', authorization: 'Fix', inspectedSha: base, selection: { complete: true, query, issues } });
  l = applyEvent(l, { id: 's', expectedRevision: l.revision, at, type: 'scheduler', value: { version: 1, capacity: 3, tasks: [] } }, 'root');
  if (delegated) l = applyEvent(l, { id: 'd', expectedRevision: l.revision, at, type: 'delegation-enable', capacity: 3, evidence: { operationsClear: true, ownersReconciled: true, summary: 'Idle' } }, 'root');
  return l;
}
function withLedger(l, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'delegation-capacity-')); const path = join(dir, 'ledger.json'); save(path, l);
  try { return fn(path); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('raising the capacity moves the delegation and scheduler capacity together and keeps the ledger valid', () => withLedger(ledger(), path => {
  const result = raiseCapacity({ ledgerPath: path, capacity: 8, coordinator: 'root', reason: 'Human asked for more parallel workers', at: '2026-10-11T01:00:00Z' });
  assert.deepEqual([result.from, result.to], [3, 8]);
  const saved = validateLedger(readJson(path));
  assert.equal(saved.delegation.capacity, 8); assert.equal(saved.scheduler.capacity, 8);
  assert.deepEqual(saved.delegation.capacityHistory, [{ at: '2026-10-11T01:00:00Z', from: 3, to: 8, reason: 'Human asked for more parallel workers' }]);
}));

test('a decrease, an equal value, a missing delegation, a missing reason and a foreign coordinator are rejected', () => {
  withLedger(ledger(), path => {
    assert.throws(() => raiseCapacity({ ledgerPath: path, capacity: 3, coordinator: 'root', reason: 'same' }), /only increase/);
    assert.throws(() => raiseCapacity({ ledgerPath: path, capacity: 2, coordinator: 'root', reason: 'lower' }), /only increase/);
    assert.throws(() => raiseCapacity({ ledgerPath: path, capacity: 5, coordinator: 'root', reason: ' ' }), /reason/);
    assert.throws(() => raiseCapacity({ ledgerPath: path, capacity: 5, coordinator: 'someone-else', reason: 'x' }), /./);
    assert.equal(readJson(path).delegation.capacity, 3);
  });
  withLedger(ledger({ delegated: false }), path => assert.throws(() => raiseCapacity({ ledgerPath: path, capacity: 5, coordinator: 'root', reason: 'x' }), /Delegation is not enabled/));
});

test('a repeated identical request is rejected after it applied, so it never stacks twice', () => withLedger(ledger(), path => {
  raiseCapacity({ ledgerPath: path, capacity: 6, coordinator: 'root', reason: 'more', at: '2026-10-11T01:00:00Z' });
  assert.throws(() => raiseCapacity({ ledgerPath: path, capacity: 6, coordinator: 'root', reason: 'more', at: '2026-10-11T01:00:00Z' }), /only increase/);
  assert.equal(readJson(path).delegation.capacityHistory.length, 1);
}));
