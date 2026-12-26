# Link and issue tasks

The rules in [SKILL.md](../SKILL.md) apply to every task.

## Broken external links

`links` requests each external URL in the tracked Markdown, reStructuredText,
and AsciiDoc files. It ignores changelogs, because they are history. Add other
files, for example source files with links in comments, with `--include
'<glob>'`, and ignore fixtures with `--exclude '<glob>'`. It does not check
`#fragments`.

- `broken`: the page or the host does not exist (404, 410, or no DNS entry).
- `uncertain`: the site refused the request, or a network error occurred. This
  is not a proof. Do not change these links without another check.
- `redirected`: the link works. Change it only when the old address will stop,
  for example after a project moved to a new domain.

For each broken link, find the new address of the same content: the new
location in the documentation or repository, or the history of the moved file.
Open the new page, and confirm that it says what the text around the link needs.
A link to a home page is not a correction. If the content exists nowhere else
and still matters, use a snapshot of `web.archive.org`. If it does not matter,
remove the link and keep correct text. If the text itself is out of date, correct
it only when the repository shows the correct fact. Run `links` again after the
change.

## Issue tracker

Close only issues that are **resolved** or **duplicates**, and only with
evidence in a comment. Never close an issue because it is old, quiet, unclear,
hard to reproduce, or unimportant. Report such issues, if at all.

`issues` lists all open issues of people and two kinds of candidates:

- `possiblyResolved`: a merged pull request mentions the issue. `closes: true`
  is a closing reference that did not close it, for example because the pull
  request had another base. `beforeReopen: true` means that somebody opened the
  issue again after that merge, so the fix was probably not complete.
- `similarTitles`: pairs with similar titles. Also compare issues with the same
  error text, function, or trigger. Titles alone find few duplicates.

**Resolved** needs all of these on the current default branch:

1. Every requirement of the issue and its discussion is satisfied. A merged pull
   request alone is not a proof, and a partial fix is not sufficient.
2. For a bug, the reproduction of the issue ran and gives the correct result. A
   reproduction that you cannot run is not a proof.
3. You know the commit or pull request that resolved it. "It does not occur now"
   alone is not sufficient.
4. No later comment says that the problem remains.

**Duplicate** needs the same trigger and the same root cause, not only the same
symptom. The remaining issue must be open and contain all useful facts of the
other one. Keep the issue with the better reproduction and discussion, not
always the older one. If the duplicate has facts that the other issue does not
have, add them there in one comment. If the other issue is closed as completed,
apply **Resolved** instead.

For each issue that you close:

1. Read its state and comments again. Stop if somebody closed it or if new
   information contradicts the proof.
2. Post one short English comment: the reason, the commit, pull request, or
   issue with its link, the revision that you tested, and the command with its
   actual result. Say in which release the fix is, if there is one. Invite the
   reporter to open the issue again if the problem remains. End with
   `<sub>Maintain Repository — Harness: …; Model: …</sub>`, with the values of
   this session. Do not post it again if an earlier run already posted it.
3. After you confirmed that the comment exists, close the issue:
   `gh issue close <url> --reason completed`, or
   `gh issue close <url> --duplicate-of <url>`.
4. Read the issue again, and confirm its state and reason.

If a pull request of this run resolves an issue, do not close the issue by
hand. Put `Closes` in the pull request.

When the instructions of the repository name Linear as the tracker, the survey
does not apply. Use the Linear helper of [$add-issue](../../add-issue/SKILL.md)
to read issues and to close resolved ones with an evidence comment
(`linear-issue.mjs close`). It cannot mark a duplicate: report duplicates.
