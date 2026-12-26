import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditWorkflow, yamlLines } from './workflows.mjs';

const SHA = 'a'.repeat(40);

test('gives the path of nested keys, list items, and block scalars', () => {
  const paths = yamlLines(`jobs:
  a: # comment
    steps:
    - name: x
      env:
        KEY: 1
    - run: |
        permissions: write-all

        echo
      shell: bash
  b:
    needs: a
`).map((line) => [line.line, line.path.join('.'), line.key]);
  assert.deepEqual(paths, [
    [1, 'jobs', 'jobs'], [2, 'jobs.a', 'a'], [3, 'jobs.a.steps', 'steps'],
    [4, 'jobs.a.steps.name', 'name'], [5, 'jobs.a.steps.env', 'env'], [6, 'jobs.a.steps.env.KEY', 'KEY'],
    [7, 'jobs.a.steps.run', 'run'], [8, 'jobs.a.steps.run', null], [10, 'jobs.a.steps.run', null],
    [11, 'jobs.a.steps.shell', 'shell'], [12, 'jobs.b', 'b'], [13, 'jobs.b.needs', 'needs'],
  ]);
});

test('reports broad permissions, unpinned actions, and secrets with their scope', () => {
  const audit = auditWorkflow('.github/workflows/ci.yml', `on: [push, pull_request_target]
permissions:
  contents: write
  issues: read
env:
  TOKEN: \${{ secrets.WIDE }}
jobs:
  build:
    permissions: { packages: write, contents: read }
    env:
      A: \${{ secrets.JOB }}
    steps:
      - uses: actions/checkout@v4 # old
      - uses: actions/cache@${SHA} # v4
      - uses: ./.github/actions/local
      - uses: docker://alpine:3
      - env:
          B: \${{ secrets.STEP }}
          C: \${{ secrets.GITHUB_TOKEN }}
        run: |
          curl -H "\${{ secrets.INLINE }}"
  call:
    uses: o/r/.github/workflows/x.yml@main
    secrets: inherit
`);
  assert.deepEqual(audit.permissions, { contents: 'write', issues: 'read' });
  assert.deepEqual(audit.workflowWrites, ['contents']);
  assert.deepEqual(audit.jobWrites, [{ job: 'build', scopes: ['packages'] }]);
  assert.deepEqual(audit.jobsWithoutPermissions, []);
  assert.deepEqual(audit.triggersWithSecrets, ['pull_request_target']);
  assert.deepEqual(audit.inheritsSecrets, [{ line: 24, job: 'call' }]);
  assert.deepEqual(audit.unpinned.map((entry) => entry.uses),
    ['actions/checkout@v4', 'docker://alpine:3', 'o/r/.github/workflows/x.yml@main']);
  assert.deepEqual(audit.secrets.map(({ secret, scope }) => [secret, scope]),
    [['WIDE', 'workflow-env'], ['JOB', 'job-env'], ['STEP', 'step'], ['INLINE', 'step']]);
});

test('an empty block gives no permission, and a missing block gives the default', () => {
  const jobs = 'jobs:\n  a:\n    permissions: write-all\n  b:\n    runs-on: x\n';
  const empty = auditWorkflow('ci.yml', `permissions: {}\n${jobs}`);
  assert.deepEqual([empty.permissions, empty.jobsWithoutPermissions], [{}, []]);
  const missing = auditWorkflow('ci.yml', jobs);
  assert.deepEqual([missing.permissions, missing.jobsWithoutPermissions], [null, ['b']]);
  assert.deepEqual(missing.jobWrites, [{ job: 'a', scopes: ['all'] }]);
});
