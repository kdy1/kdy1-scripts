# Test tasks

The rules in [SKILL.md](../SKILL.md) apply to every task.

## Meaningless tests

Remove a test **only when you proved one of these four reasons**. A test that
is slow, flaky, old, ugly, or failing is not meaningless for that reason. If
the proof is not complete, keep the test.

| Reason | Proof |
| --- | --- |
| **It cannot fail.** It passes when the code that it tests is broken, and it is not worth a repair. | Break the behavior that the test names in at least two different ways. The test runs, and every mutation has the outcome `survived`. Also say why a corrected test has no value. If a corrected test has value, correct it and do not remove it. |
| **It is a duplicate.** Another test checks the same behavior at the same level. | Name the other test. It has the same level (unit, integration, or end-to-end), and covers the same inputs and assertions. Each mutation that this test kills is also killed by the other test. |
| **It checks only a mock or a constant.** | Follow each assertion to its value. The value comes from the mock or a constant in the test, and no production code computes or selects it. An assertion about how the production code calls the mock is not in this group. |
| **Its feature is gone.** | Name the commit that removed the feature, and show that no production code for it remains. A test that a removed option is rejected, or that old data still loads, checks behavior that exists. |

Use the helper for the mutations. Write each mutation as a small patch of
production code that compiles, in a file outside tracked source. Run the helper
from the root of a clean worktree:

```sh
node <SKILL_DIR>/scripts/mutate.mjs --patch <1.patch> --patch <2.patch> \
  --log-dir <dir> -- <command that runs only this test>
```

It runs the command on the unchanged code, then one time for each patch, and
restores the code after each run. The outcome is `survived` (the command
passed), `killed` (it failed), or `timeout`. Do not edit the worktree while it
runs. If it reports that it could not restore the worktree, repair that first.

The outcome alone is not a proof. Read the logs: the command must run the test
in question (not zero tests, and not a cached result) and must build the
changed code, and `killed` must come from the assertion, not from a compile
error.

Remove the helpers, fixtures, and snapshots that only the removed test used.
Put a table in the pull request with one line for each removed test: the
reason, and the proof.

## Missing regression tests

`fixes` lists the merged pull requests of the last `--days` days (default 60)
that look like bug fixes, without dependency updates. It examines the newest
`--limit` fixes (default 300). If `truncated` is true, it examined only the
fixes since `since`: say this in the report. `withoutTests` has the fixes that
changed source files and no test. For each one:

1. Read the pull request, its issue, and its diff. Skip a fix that has no
   behavior to test, for example a build, dependency, or typing change.
2. Check whether another test already covers it. Make a patch that reverts only
   the production part of the fix, and run the related tests with `mutate.mjs`
   as [above](#meaningless-tests):

   ```sh
   git diff <mergeCommit> <mergeCommit>^ -- <source files> > <revert.patch>
   ```

   If the patch does not apply to the current code, write a patch that brings
   the old defect back. If the outcome is `killed` by an assertion, a test
   exists. Nothing is missing.
3. Otherwise write one test for the reported case, in the place, style, and
   level that the repository uses for similar behavior. Use the input of the
   issue, reduced to what triggers the defect. Assert the correct behavior, not
   the implementation.
4. Commit the test, and run `mutate.mjs` with the same patch and only this
   test. It must pass on the current code and have the outcome `killed`. A new
   test without this proof is not a regression test.

Do not change production code in this unit. If the new test fails on the
current code, the bug still exists: fix it as its own unit when the fix is
clear, otherwise report it. Put related tests of one area in one pull request,
and name the original fix for each test.
