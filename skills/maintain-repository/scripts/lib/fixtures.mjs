// Test data that several test files share.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const at = (second) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

export const run = (id, conclusion = 'success', changes = {}) => ({
  id, conclusion, name: 'CI', path: 'ci.yml', event: 'push', head_sha: 'a', run_attempt: 1,
  status: 'completed', created_at: at(id), html_url: `run/${id}`,
  head_repository: { full_name: 'o/r' }, repository: { full_name: 'o/r' }, ...changes,
});

/** Track files in a temporary repository, and pass its path to check. */
export async function withRepository(files, check) {
  const root = mkdtempSync(join(tmpdir(), 'survey-test-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    await check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
