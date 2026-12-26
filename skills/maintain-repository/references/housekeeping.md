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
