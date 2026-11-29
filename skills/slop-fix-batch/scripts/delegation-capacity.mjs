#!/usr/bin/env node
import { absolute, check, cli, nonempty, readJson } from './helper-common.mjs';
import { updateLedger } from './batch-ledger.mjs';

// Raises the delegation capacity of a running batch ledger when the human asks for it. The `delegation-capacity` event changes
// the delegation capacity and the scheduler capacity together under the ledger lock and records the old value, the new value
// and the reason in `delegation.capacityHistory`. The ledger validator then checks the result, so a coordinator never edits the
// ledger file by hand. Capacity is a ceiling: dispatch stays gated by `device-resources.mjs`.
export function raiseCapacity({ ledgerPath, capacity, reason, coordinator, at = new Date().toISOString() }) {
  absolute(ledgerPath); nonempty(reason, 'reason'); nonempty(coordinator, 'coordinator');
  check(Number.isSafeInteger(capacity) && capacity > 0, 'Capacity must be a positive integer');
  const current = readJson(ledgerPath);
  check(current.delegation, 'Delegation is not enabled in this ledger');
  const event = { id: `delegation-capacity-${current.delegation.capacity}-to-${capacity}`, expectedRevision: current.revision, at, type: 'delegation-capacity', capacity, reason };
  const result = updateLedger(ledgerPath, coordinator, event, true);
  return { version: 1, complete: true, ledgerPath, from: current.delegation.capacity, to: capacity, revision: result.revision };
}

cli(import.meta.url, 'delegation-capacity.mjs <ledger.json> <capacity> <coordinator> <reason...>  raises delegation and scheduler capacity together and records the reason', args => {
  const [ledgerPath, capacity, coordinator, ...reason] = args;
  check(ledgerPath && capacity && coordinator && reason.length, 'Usage: delegation-capacity.mjs <ledger.json> <capacity> <coordinator> <reason...>');
  return raiseCapacity({ ledgerPath, capacity: Number(capacity), coordinator, reason: reason.join(' ') });
});
