# kdy1-scripts

A collection of standalone [T3 Chat skills](./skills) for GitHub, product planning, writing, and UI-design workflows. Each directory under [`skills/`](./skills) is a complete skill: its `SKILL.md` contains the workflow instructions and it may include scripts, references, or UI metadata.

## Included skills

| Skill | Purpose |
| --- | --- |
| `add-issue` | Investigate locally by default, inspect logs, repair confirmed regenerable state, and create evidence-backed GitHub or Linear issues for confirmed work. The Linear API key is stored once in the macOS Keychain, or on Linux in the Secret Service keyring (a mode-600 file when no keyring runs). |
| `review-pr` | Review a PR together with a human: the agent runs every check it can, by default also runs `review-once` and checks its findings, reports results with evidence, and lists only what needs the human's judgment, access, or decision. Its leaning follows the same priority policy as a posted review, and a posted review uses the leaning as its event. When the human asks to post the review, it posts one PR review through `post-text`, after approval. By default, the event follows the priorities: `REQUEST_CHANGES` for any P0 or P1, and for P2 from an external contributor (GitHub author association); otherwise `APPROVE` (approve with changes, or approve). The human's judgment takes precedence: when the human names an event (request changes, approve, or comment), the review uses it, and the finding priorities stay as reported. Otherwise the request to post is the request for the policy event, and the review is `COMMENT` only when GitHub does not allow the event. P3 findings are posted as non-blocking, unless the human requests changes and no finding is P0–P2. The posted review does not explain what the PR does; it has the verdict, an optional summary, and the findings. |
| `collect-review` | Collect unresolved review-bot bug candidates from merged PRs, hand them to `add-issue`, resolve handled threads, and summarize verified issue links. |
| `create-human-reviewed-pr` | Explicitly publish human-reviewed changes as a non-draft PR with AI-use disclosure, a reviewer mention, and known harness, model, and reasoning-effort details. |
| `create-pr` | Publish changes through a shared PR workflow with verified Closes references for resolved issues and Refs for partial or related work. |
| `activity-update` | On explicit human invocation, ask for repositories and produce a copyable English update from the authenticated user's PR activity in a requested period (one day or any date range, default today), plus counts of reviews, merges, and closes on other authors' PRs, with optional extra text. |
| `autofix` | On explicit invocation, fix one GitHub or Linear issue from its URL, run `iterate-with-review` on the local fix until a clean round, and only then publish a non-draft PR through `create-pr` with an AI attribution footer. |
| `fix-all` | On explicit invocation, fix every problem that the invocation or the current conversation identified, merge related fixes and split unrelated ones into PR units, and publish each unit through `create-pr`: independent units as separate PRs on the base, dependent units as a `gh stack` stack. |
| `iterate-with-review` | Repeat `review-once` on a PR or local change, apply and commit valid findings that have a realistic trigger, reject defensive changes for states that cannot occur, and stop only when a round finds no problem. |
| `improve-agent-instructions` | On explicit invocation, audit a repository's `AGENTS.md` files and skills against the repository, its CI, and the agents' loading rules, and fix stale, missing, or misleading guidance in separate verified commits. |
| `improve-skill-efficiency` | Use local T3 Chat session history and current API prices to make evidence-backed skill improvements while preserving quality and model settings. |
| `list-good-prs` | List clean or unstable pull requests that were approved by the review bot. |
| `main-qa` | Explicitly run parallel functional and usability QA with low-cost subagents (Sonnet on Claude, GPT-6 Luna `xhigh` on Codex, or a requested model) and report discovered problems through `$add-issue` on GitHub or Linear. |
| `manage-stacked-prs` | Modify existing stacked PRs, fix necessary lower-layer causes, and restack and verify only affected upper layers. |
| `maintain-device` | On explicit invocation, without questions: free disk space until half of the volume is free by removing regenerable build output, caches, old unused Docker images, and, as a last resort, old agent worktrees; remove the Cargo build directories of deleted or idle workspaces from a shared build-dir root such as a RAM disk; archive T3 Code automation threads idle for 48 hours and other threads settled one week ago; then settle the thread. |
| `maintain-repo` | On explicit invocation, run one-time maintenance tasks on the GitHub repository in which it is invoked, and on no other repository. Its task `merge-good-prs` squash-merges every open PR on the default branch that a user with write access opened, that Codex approved with a +1 reaction for the head commit, and on whose head commit CodSpeed found no regression (by its check run or comment), did not run while every check completed, or regressed only benchmarks that the agent finds unrelated to the changed code; the agent reviews the diff and the code that each regressed benchmark runs, and the script ignores the regressions only for the reviewed head commit and benchmarks. Its task `repair-my-prs` finds the open PRs of the authenticated user that have a merge conflict, unresolved review threads from Codex, cubic, or the user, or failing checks, and runs `repair-pr` on each one in a `claudeAgent/claude-sonnet-5-5` subagent with its own worktree; the layers of one stack go to one subagent, from the lowest layer. The skill does not wait for CI, use admin bypass, or enable auto-merge. |
| `merge-pr` | Squash merge authorized GitHub PRs without overriding the commit subject, retry transient failures and switch between auto-merge and an immediate merge until GitHub confirms a merged or pending result, then verify the result. |
| `parallel-prs` | On explicit invocation, split changes or multi-part work into reviewable PR units, verify ancestry, conflicts, and source coverage, and publish each unit through `create-pr`: independent units as standalone PRs on the base, dependent units as `gh stack` chains. |
| `post-text` | When a human asks to post a text, draft a Markdown text with a GitHub info panel that names the harness and AI agents on top, and post it only after the human approves the exact text and destination. Post a pull request review as one review, with each finding that refers to diff lines as an inline comment, and with the event the human asks for: `COMMENT` (default), `REQUEST_CHANGES`, or `APPROVE`. |
| `design-ui` | Design and preview new or changed UI, including plans, specifications, and issues; obtain approval and implement in the same conversation when authorized, without a mode switch. |
| `repair-pr` | Repair merge conflicts, actionable bot feedback, failing CI, and, when the PR causes them and a fix is possible, CodSpeed performance regressions on a pull request. |
| `research-comment` | Investigate a question and post English GitHub findings after human approval, with AI-use disclosure, a reviewer mention, and the research harness and model. |
| `review-once` | Run one independent pass each with GPT-6.2 Astra, GPT-6.2 Sol, Claude Opus 5.5, and Claude Sonnet 5.5 to review the diff of a PR, or of local changes before a PR, and report the verified findings in chat. |
| `auto-post-text` | Post a text or a PR review that AI wrote and posts without human review, with a GitHub info panel that discloses AI use, says that the post was fully automatic, and names the workflow, harness, and AI agents. Starts only on an explicit `$auto-post-text` invocation or from a fully automatic skill such as `auto-review-pr`. |
| `auto-review-pr` | On explicit invocation with a PR URL, find issues with `review-once`, keep only the findings that the coordinator confirms, classify each as request changes (the PR introduces it) or optional follow-up, and post one review with every inline-capable finding inline, through `auto-post-text`. |
| `auto-review-pr-strict` | For automation: on explicit invocation with a PR URL, or in a thread that `auto-review-pr-query` launched, run `review-once` and post a review only for P0 and P1 problems that the PR introduces and that the same command proves on the base and the head. Posts nothing otherwise, skips heads already reviewed, and dismisses its own older change requests on a new head. |
| `auto-review-pr-query` | The entry point for review automation: on explicit invocation or from a human-configured scheduled task with a GitHub search query, select the matching PRs that need a review now (newest update first, at most `--max`, default 3) and launch one T3 Code thread per PR. Each thread runs `auto-review-pr-strict` on its PR and settles itself when the review is complete; the query thread reports the launched threads and settles. It sets up no automation itself. |
| `auto-settle-t3-thread` | Settle the current T3 Code thread when nothing remains for the human to check. It starts on an explicit human invocation, alone or with a task, or at the end of a calling skill's standalone run. |
| `automation-mode` | On explicit `$automation-mode` invocation, snooze the current T3 Code thread as long as possible (until 9999-12-31) before any work, do the task, and archive the thread at the end when nothing remains for the human to check. Otherwise unsnooze the thread so that the human sees it. |
| `slop-fix-batch` | Fix a fixed batch of GitHub or Linear issues, publish dependency-based PR stacks, and directly maintain and conditionally merge verified stacks. |
| `slop-fix-issue` | Handle one GitHub or Linear issue: close it with evidence if already resolved; otherwise implement and verify it, publish a non-draft PR or a stack for a large issue, and stop. |
| `static-analysis` | Analyze all code in the requested scope with parallel read-only subagents on `gpt-6-luna` with `xhigh` reasoning effort on Codex (or a requested model with `high` reasoning effort) until every unit is covered, start another pass on each repeated invocation, and hand each confirmed bug to `add-issue` immediately. |
| `update-pr-description` | On explicit invocation, rewrite an existing PR's title and body to match its actual change, while keeping issue references, images, templates, and disclosures; applies directly only for the user's own open PR with a clean check. |
| `write-blog-post` | Develop a blog-post draft from material supplied by the user. |
| `write-marketing-copy` | Rephrase source material into LinkedIn, X, and Threads posts. |
| `write-prd` | Capture product decisions and create an implementation-ready GitHub issue. |
| `write-ste` | Automatically apply practical ASD-STE100 clarity principles to technical text while preserving its language and meaning. |

## Tools

| Tool | Purpose |
| --- | --- |
| [`gh-bot-auth`](./tools/gh-bot-auth) | Make `gh` and `git` act as a GitHub App bot in registered agent threads, with installation tokens for each repository owner. `static-analysis` and `slop-fix-batch` register their threads when it is installed. |

## Install for T3 Chat

T3 Chat exposes the skills discovered by the selected provider. Install each skill as a directory containing `SKILL.md` in a location that provider scans. The examples below use `.agents/skills` for project skills and `~/.agents/skills` for user-wide skills; use `.claude/skills` or `~/.claude/skills` for Claude Code.

After installing or updating a skill, check that it appears in T3 Chat for the selected provider. Restart the session if it does not appear.

### Install with `npx skills`

The [`skills` CLI](https://www.skills.sh/docs/cli) recognizes the skills in this repository. Run it from the repository where you want project-scoped skills installed:

```sh
# Install one skill for T3 Chat in the current project.
npx skills add kdy1/kdy1-scripts --skill write-prd

# Install every skill for T3 Chat in the current project.
npx skills add kdy1/kdy1-scripts --skill '*'
```

Add `--global` to install for the current user instead of the current project:

```sh
npx skills add kdy1/kdy1-scripts --global --skill '*'
```

The CLI can list the available skills before installing anything:

```sh
npx skills add kdy1/kdy1-scripts --list
```

Select the agent used by your T3 Chat session when prompted. It also prompts for the installation method when necessary. Add `--copy` to use independent copies instead of symlinks.

When installing selected skills, include their skill dependencies. `create-pr` requires `write-ste`. `post-text` uses `write-ste` for technical text when it is installed. `review-pr` requires `review-once` for its default multi-model pass, and `post-text` for its posting helper and its approval and posting steps; it uses `write-ste` when it is installed. `review-once` uses `post-text` to post a result. `auto-post-text` requires `post-text` for its helper. `auto-review-pr` and `auto-review-pr-strict` require `review-once`, and `auto-post-text` with `post-text`; they use `write-ste` when it is installed. `auto-review-pr-query` requires `auto-review-pr-strict` with those dependencies. In a thread that `auto-review-pr-query` launched, `auto-review-pr-strict` uses the `auto-review-pr-query` helper to verify and finish its dispatch. `maintain-repo` requires `repair-pr` for its `repair-my-prs` task, and `manage-stacked-prs` for stacks. `create-human-reviewed-pr`, `slop-fix-issue`, and `slop-fix-batch` require both `create-pr` and its `write-ste` dependency. `autofix` requires `iterate-with-review` with its `review-once` dependency, and `create-pr` with `write-ste`; it uses `add-issue`'s Linear helper for Linear issues. `fix-all` and `parallel-prs` require `create-pr` with `write-ste`, and the `github/gh-stack` extension when they publish a stack; they use the `gh-stack` skill when it is installed. `main-qa` requires `add-issue`, and uses its Linear helper when the run records to Linear. `slop-fix-batch` also uses `add-issue`'s Linear helper for Linear batches. `slop-fix-issue` uses the `slop-fix-batch` Linear helper, and through it `add-issue`'s, for Linear issues. `add-issue`, `static-analysis`, `maintain-device`, `update-pr-description`, `auto-review-pr`, `auto-review-pr-strict`, and `auto-review-pr-query` require `auto-settle-t3-thread`. `update-pr-description` also requires `write-ste`. Installing every skill includes these dependencies. The same rule applies when copying individual skill directories manually.

`slop-fix-batch` directly manages its published PRs and requires `repair-pr`, `manage-stacked-prs`, and `merge-pr` for repairs, alignment, and conditional merging. `repair-pr` uses `manage-stacked-prs` for stacked repairs; stack-edit workflows use the shared coordination helper bundled with `repair-pr`. Include both skills when installing either for stack work.

`slop-fix-batch` also requires subagent controls, isolated Git worktrees, authenticated `gh` access, and the [`github/gh-stack` extension](https://github.com/github/gh-stack). Install the extension separately with `gh extension install github/gh-stack`; the skill checks installed command support and does not silently install or upgrade tools. It uses subagents in the current coordinator conversation and does not create scheduled jobs or repair sidebar chats. T3 Chat uses the role settings returned by `worker-settings.mjs`; Claude Code uses Sonnet with role-specific effort.

`manage-stacked-prs` uses authenticated `gh` access and prefers the same `github/gh-stack` extension for existing-stack inspection and scoped restacking. It checks installed command behavior and uses scoped Git replay when the extension cannot preserve the required range or commit boundaries. It does not silently install or upgrade tools.

### Manual option: Copy one skill into a repository

Use this option to share a selected, versioned skill with everyone working in one repository. Clone this repository, then copy the selected skill into the target project:

```sh
git clone https://github.com/kdy1/kdy1-scripts.git "$HOME/src/kdy1-scripts"
cd /path/to/target-repository
mkdir -p .agents/skills
cp -R "$HOME/src/kdy1-scripts/skills/write-prd" .agents/skills/
git add .agents/skills/write-prd
```

Replace `write-prd` with any directory listed in [`skills/`](./skills), then commit the copied directory in the target repository. This preserves the exact skill version used by the project; copy it again when you intentionally want to update it.

### Manual option: Install all skills for one user with symlinks

Use this option to make the skills available from every local repository while keeping them connected to this checkout. Pulling updates in the checkout updates the installed skills as well.

```sh
git clone https://github.com/kdy1/kdy1-scripts.git "$HOME/src/kdy1-scripts"
mkdir -p "$HOME/.agents/skills"
ln -s "$HOME/src/kdy1-scripts/skills"/* "$HOME/.agents/skills/"
```

To update the installed skills later:

```sh
git -C "$HOME/src/kdy1-scripts" pull --ff-only
```

### Manual option: Copy a skill instead of linking it

Copying is useful when symlinks are unavailable or when you need an independent, pinned version. This example installs `repair-pr` for the current user:

```sh
git clone https://github.com/kdy1/kdy1-scripts.git "$HOME/src/kdy1-scripts"
mkdir -p "$HOME/.agents/skills"
cp -R "$HOME/src/kdy1-scripts/skills/repair-pr" "$HOME/.agents/skills/repair-pr"
```

A copied skill is not updated by `git pull`; copy it again when you want a newer version. To scope a copied skill to one project instead, copy it to `.agents/skills/` in that project.

## Use Slop Fix Batch in Claude Code

`slop-fix-batch` supports current Claude Code alongside T3 Chat. Use the latest Claude Code with per-invocation subagent `effort`, resumable Agent/SendMessage controls, background execution and TaskStop. Older Claude Code fallbacks are not provided. See the [runtime requirements](skills/slop-fix-batch/references/runtimes.md).

Copy these six sibling skill directories from this checkout into `.claude/skills/` in the target repository, or into `~/.claude/skills/` for personal use:

```sh
# Run from the kdy1-scripts checkout; choose the intended destination.
skill_destination=/path/to/target-repository/.claude/skills
python3 skills/slop-fix-batch/scripts/prepare-claude-skills.py "$skill_destination"
```

The helper copies `slop-fix-batch`, `create-pr`, `write-ste`, `repair-pr`, `manage-stacked-prs`, `merge-pr`, and `add-issue` (for Linear batches), including their scripts and references. It refuses to overwrite any existing destination skill. It does not change Claude settings or install Node.js, authenticated `gh`, or the required `github/gh-stack` extension. Install those prerequisites separately. Claude's [skill locations](https://code.claude.com/docs/en/skills#choose-where-skills-load) support both project and personal scopes.

In Claude Code, explicitly invoke:

```text
/slop-fix-batch Fix all open issues labeled bug in the current repository.
```

The skill starts only on explicit invocation with selection conditions. It stays in the current conversation and uses Sonnet workers: `high` effort for investigation, implementation and repair; `medium` for preparation, stack execution, maintenance and publication; `low` for inventory. The coordinator's model is unchanged. Claude reports verified PR URLs and records T3 Chat PR linking as not applicable. All GitHub verification and conditional merge gates remain required.

## Verify and invoke a skill

In T3 Chat, select a skill from the composer or explicitly invoke it by name. For providers that use `$` invocation:

```text
$write-prd
```

Several skills in this repository require explicit invocation. Select or name the skill in T3 Chat to start its workflow; Claude Code uses `/skill-name` syntax.

`create-pr` applies automatically when an authorized task includes PR creation, and can also be invoked as `$create-pr`. Other skills must invoke it for their PR publishing step. `slop-fix-issue` passes its resolved issue and validation results; `create-human-reviewed-pr` passes its human-review disclosure and source-preservation constraint. The shared skill owns publishing, reuse, verification, and attachment. PR titles and bodies follow an explicit user language request first, then an explicit repository language requirement, and otherwise default to English. Conversation language and existing PR language do not change that default. Required fixed template text and unrelated existing PR content are preserved. It explicitly invokes `write-ste` with the selected language while preserving templates, disclosures, issue references, and validation status. It writes and verifies Conventional Commits PR titles that summarize the full change set, with optional scope and a `!` marker for breaking changes, and verifies the selected language for new or revised title and body prose. It requires standalone `Closes` lines in the PR body for fully resolved issues and `Refs` lines for partial or related work.

`create-pr` includes existing relevant actual screenshots from the task or handoff in the PR body, using GitHub CLI `--attach` when supported or an available authenticated browser's native GitHub attachment flow. It reuses verified attachment URLs, avoids duplicate images, and verifies the published attachments. It does not capture new screenshots, launch the app, or run validation solely to publish a PR, and generated design previews are not actual screenshots. Missing screenshots or failed uploads do not block publication; it preserves successful attachments and reports omitted images and their reasons.

`design-ui` applies when the authorized task requires new or changed product UI, including direct UI changes and preparing issues, feature specifications, or implementation plans. Apply it alongside explicitly invoked skills such as `$add-issue`. Proposal and implementation phases run in the current conversation without requiring Plan Mode or a mode switch. Complete the preview and obtain approval of both the specific preview and its text specification before implementation or finalizing a plan, specification, or issue. Read-only UI inspection, screenshots without a change request, and editing this skill do not start the workflow.

The skill grounds the proposal in requirements, available UI, and the design system, then generates an inline `$imagegen` preview. Existing screens are optional for a new UI. When the final UI language is known, use it for visible preview text and actual UI copy in the specification. Each final preview shows only the area being changed; wider screenshots remain context references. Keep approved previews in image-generation default storage and retain their actual paths, descriptions, and final prompts in the conversation. After design approval, continue authorized implementation and verification in the same conversation without another invocation. Proposal-only requests finish with the approved design record. Issue-only requests pass that record to the already authorized issue workflow for finalization, recording, and attachments; design approval does not authorize product implementation or GitHub writes.

`write-ste` allows automatic selection when drafting or revising PRs, issues, reviews, technical documentation, and code explanations, including technical chat replies. It applies practical ASD-STE100 clarity principles while preserving the text's language, meaning, templates, and technical literals. For Korean and other languages, it uses natural local grammar. Ordinary conversation and marketing copy are excluded. It does not check the official approved vocabulary or certify full standard compliance. Automatic selection does not guarantee invocation for every eligible task; invoke `$write-ste` explicitly when needed.

`add-issue` defaults to local investigation unless the human or an authorized handoff specifies another environment or revision. A direct invocation permits relevant log inspection and confirmed regenerable-state repair outside Plan Mode, while preserving project code and user data. Local investigation forbids temporary code instrumentation, including in isolated copies. Repair and verify state problems before finalizing the affected candidate; state-only resolution creates no issue and keeps the chat open. MainQA, Static Analysis, and Collect Review handoffs retain their existing scope and restrictions and do not authorize a new repair run. Features and Tasks require runtime evidence only when relevant.

When using `$add-issue` in Plan Mode, return a concrete `repair pending` plan for candidates that need local repair; do not finalize their recording payload until the repair is verified outside Plan Mode. For ready candidates, finish investigation and finalize the exact issue title, complete body or duplicate comment, metadata, attachments, and recording action in the final plan. After approval and leaving Plan Mode, it resumes directly at recording with that payload; it does not repeat investigation, classification, reproduction, or drafting. It performs only bounded pre-write checks and verifies the result. A new matching duplicate or changed required condition stops that candidate and is reported without automatically changing the target or content. A missing finalized payload is reported rather than reconstructed. Draft-only restrictions continue after a mode change, and the issue's proposed work is never implemented in the same invocation. A fresh invocation outside Plan Mode retains the full investigation workflow.

To review a pull request together with the agent, invoke:

```text
$review-pr <PR URL>. Do what you can yourself, and tell me what I need to check.
```

A message with a PR URL that asks for a review, for example `<PR URL> 리뷰하자`, also starts this skill without `$review-pr`.

The agent pins the PR in a private temporary checkout (in `.t3-tmp/` when it runs in a T3 Code worktree) and does every check it can do itself: it reads the diff and context, builds and runs tests, runs the motivating case on the base and the head, triages failing CI and unresolved review threads, and tries short fixes. By default it also starts `review-once` on the same PR before its own checks, then checks the four reviewers' findings against the code and merges them into its results. Say so in your message (for example `review-once 없이`) to skip that pass. It then reports its findings with evidence and a short checklist of items that need human judgment, access, context, or a decision. The review continues as a conversation. Reports are in the language you write in, or in English when your request has only a PR URL; an explicit language request takes precedence. It never posts to GitHub unless you ask, and then it posts through `post-text`.

To make an existing pull request's title and body match its actual change, invoke:

```text
$update-pr-description <PR URL>
```

The agent saves a snapshot of the PR, reads the diff, commits, linked issues, and repository rules, and edits only what is wrong, stale, missing, or unclear. It keeps issue reference lines, images, HTML comments, template headings, stack navigation, and disclosures. Its helper checks the draft for dropped content before any write and refuses to apply when the PR text changed on GitHub after the snapshot. For your own open PR with a clean check, it applies the edit directly; otherwise it shows the diff and waits for your approval. It changes only the title and body.

To get four independent code reviews of a pull request, invoke:

```text
$review-once <PR URL>을 독립적인 model:codex/gpt-6.2-astra model:codex/gpt-6.2-sol model:claudeAgent/claude-opus-5-5 model:claudeAgent/claude-sonnet-5-5 서브에이전트들로 각각 PR의 diff를 리뷰해줘
```

Omit the PR URL to review local changes before a PR exists: the current branch's commits since the default base branch, plus uncommitted and untracked files. Name another base branch, or describe what the change is for, to give the reviewers more context.

For a PR, `review-once` fetches the PR into a private temporary directory. For local changes, it snapshots the working tree through a temporary index, so the index, working tree, branches, and stash stay unchanged. Each reviewer gets its own detached checkout at the pinned head, runs one pass through T3 `delegate_task`, and returns findings with `path:line` evidence and a verdict (`approve`, `approve-with-changes`, `request-changes`, or `cannot-judge`). The coordinator checks the findings against the code and reports in chat. It never posts to GitHub and never substitutes a missing model. All four reviewers use `high` effort unless the request specifies other settings.

To review a pull request and post the review without a human approval step, invoke:

```text
$auto-review-pr <PR URL>
```

`auto-review-pr` runs `review-once` on the PR and collects every finding. The coordinator checks each finding against the pinned head and keeps only the confirmed ones; behavior claims need a run on the base and on the head. Each confirmed finding is either **request changes** (the PR introduces it) or **optional follow-up** (the base has it too, or it is outside the change). The skill posts one GitHub pull request review, not a PR comment. Every finding on a line of the diff is an inline comment, and the body has the summary and only the findings that cannot be inline. The event is `REQUEST_CHANGES` when a request-changes finding exists, otherwise `COMMENT`; it never approves. The review goes through `auto-post-text`, so its info panel says that AI wrote and posted it fully automatically, and names the workflow, harness, and models. If the PR head moves after the review starts, nothing is posted. After a verified post with all four reviewers complete, it settles the T3 Code thread through `auto-settle-t3-thread`.

To review pull requests from an automation, for example a T3 Code scheduled task, put `auto-review-pr-query` in the task prompt with a GitHub search query:

```text
/auto-review-pr-query repo:<owner>/<repo> is:open -is:draft
```

Use `/auto-review-pr-query` with Claude Code and `$auto-review-pr-query` with Codex. The skill sets `disable-model-invocation`, so the prompt must invoke it by name. Add `--max N` to change how many PRs one run reviews (default 3). Each run searches newest update first, skips closed and draft PRs, heads that were already reviewed, and PRs whose review thread has not finished, and launches one T3 Code thread for each of the rest. Each thread verifies its dispatch in a local ledger (`~/.local/state/auto-review-pr-query/dispatches.jsonl`), runs `auto-review-pr-strict` on its PR, and settles itself when the review is complete. A thread that cannot complete stays open, and the PR is not dispatched again for 24 hours (`--redispatch-after-hours`). The query thread does not wait for the launched threads; it reports their links and settles. The run needs T3 Code. An automation prompt cannot start `auto-review-pr-strict` directly; a human can invoke it with one PR URL.

`auto-review-pr-strict` leaves on the PR only what is clearly correct to leave. It runs the same `review-once` pass, but it posts a finding only when it passes every gate: the same command gives the correct result on the base and a wrong result on the head (two runs on each side), the PR introduces it, it is `P0` or `P1`, the PR does not say that the new behavior is intended, it does not depend on the network or credentials, and nothing on the PR reports it yet. Missing tests, documentation, style, design opinions, and follow-ups never go to GitHub; the chat report lists them with the gate they failed. Each posted comment carries its command and the base and head results. The event is `REQUEST_CHANGES` (`COMMENT` on the account's own PR). When nothing passes, it posts nothing. It skips closed and draft PRs and heads that it already reviewed, from a local ledger (`~/.local/state/auto-review-pr-strict/ledger.jsonl`) and from its own reviews on GitHub. On a new head, it runs the evidence of its earlier change requests again and then dismisses those reviews, so a fixed PR is not blocked; a problem that still reproduces is in the new review.

To keep reviewing and fixing until the reviewers find nothing, invoke:

```text
$iterate-with-review <PR URL>
```

Omit the PR URL to iterate on the current branch's local changes. Each round runs `review-once` on the committed `HEAD`, judges every finding, and commits each valid fix separately. The loop stops only after a clean round: all four reviewers completed and every finding was rejected with code evidence. Valid findings are never rejected because they are minor. Findings that need a product or design decision are asked to the user, and the answer is recorded for later rounds. A ledger under `~/.cache/iterate-with-review` records every round so that an interrupted run can resume. `iterate-with-review` commits locally and pushes a PR branch only when asked. Install `review-once` alongside it.

To fix an issue and publish the fix only after it survives repeated review, invoke:

```text
$autofix <issue URL>
```

The URL can be a GitHub or Linear issue. `autofix` reads the issue and its comments, fixes it on a branch from the fresh default branch, and commits the fix with its tests. It then runs `iterate-with-review` on the local change, with the issue text as the reviewers' intent. A PR is created only after the `gate` helper confirms that the ledger finished with a clean round at the exact `HEAD` that is published. Any commit after the clean round needs another round. `create-pr` publishes the non-draft PR with a `Closes` line for the issue. The last line of the body is a small-text footer in the `static-analysis` format, with the harness, model, and reasoning effort that wrote the fix, the number of review rounds, and the reviewer models. The skill does not comment on or close the issue, merge the PR, or maintain it after publication.

To fix every problem that the current conversation found and publish the fixes as reviewable PRs, invoke:

```text
$fix-all Merge and split the fixes as appropriate, and create a PR for each with $create-pr. Make stacked PRs when there are dependencies.
```

The invocation can also name the problems, findings, or issue URLs to fix. `fix-all` confirms each item, then groups the items into PR units: it merges fixes with the same root cause and splits unrelated fixes. A unit depends on another only when it cannot build, pass its tests, or make sense without it, or when both change the same lines. The `layout` helper validates the plan and prints the publication groups: each independent unit is one PR on the base, and each set of dependent units is one stack in dependency order. Each unit is fixed, validated, and committed on its own branch, then published through `create-pr`; stacks are registered with `gh stack init` and connected with `gh stack link` after all their layers are published. The skill does not merge the PRs or maintain them after publication.

To split changes or multi-part work into standalone PRs and stacked PR chains, invoke:

```text
$parallel-prs Split the PRs appropriately. Group dependent changes into stacked PRs, and split independent changes into standalone PRs.
```

The invocation can name tasks, a plan, files, a branch, a commit range, or a PR URL, or run without arguments to split local changes and agreed conversation work. `parallel-prs` inspects the repository state, plans coherent PR units, separates independent concerns onto standalone branches from the base, and chains dependent units into linear stacks. Before publishing, its `verify` helper checks branch ancestry, clean worktrees, non-empty diffs, pairwise merge conflicts between independent groups, and source-file coverage when splitting an existing branch or checkout. Each unit is published through `create-pr`, with stacks registered via `gh stack init` and linked via `gh stack link`. The skill leaves original branches and PRs untouched and does not merge or maintain PRs after publication.

To run MainQA against an existing app server, explicitly invoke:

```text
$main-qa
URL: http://localhost:3000
```

If the development server needs to be started, supply its startup method and directory instead:

```text
$main-qa
Start: pnpm dev
Directory: /path/to/app
```

Without a checklist, MainQA discovers and tests the whole app; it does not ask for a checklist. Supply a checklist to restrict the run to only those items. Independent screens and workflows are divided among subagents. They use the model, provider, or reasoning level that you specify for subagents in the invocation, for example `$main-qa http://localhost:3000, subagents on gpt-6-luna xhigh`; otherwise a Claude session runs `claude-sonnet-5-5` subagents and a Codex session runs `gpt-6-luna` subagents with `xhigh` reasoning. The session model itself, such as Opus, is not inherited. Sessions on other providers need a subagent model in the invocation. Up to ten subagents may run simultaneously across QA and nested issue investigation/recording, further limited by actual runtime capacity. Install `add-issue` alongside `main-qa`: reporting subagents explicitly invoke it for in-scope candidates as candidates are discovered and centrally reconciled, while independent QA continues. It applies its classification-specific evidence requirements, including confirmed root causes at the identified commit for bugs, before recording; a browser observation does not automatically become an issue. Issues go to GitHub by default. To record them in Linear, name Linear or a Linear workspace or team in the invocation, for example `$main-qa http://localhost:3000, record issues in Linear ENG team`, or name Linear as the issue tracker in the app repository's `AGENTS.md`. The root checks the `add-issue` Linear API key once at setup and asks for it only when none is stored or Linear rejects it. Local investigation defaults to the current HEAD unless another revision is specified, including a non-default branch or detached HEAD, without fetching or comparing the default branch. Reported runtime behavior still requires identifying its actual revision.

Coverage includes usability problems even when actions succeed: ambiguous controls or instructions, hard-to-find existing actions, unclear results, missing next steps or recovery guidance, and inconsistent interactions that make an existing flow hard to use. Usability candidates require a reproducible obstacle, exact screen/state and viewport, sanitized screenshot, and concrete user impact. Cosmetic polish without usability impact, new features, and broad redesigns are excluded. `$add-issue` distinguishes existing behavior defects (`Bug`) from bounded UI clarification or cleanup that preserves product behavior (`Task`); an unresolved bug cannot be relabeled as a task to bypass investigation.

MainQA uses T3 app-owned delegated tasks. It validates the selected model and options against the live provider catalog with `scripts/select-target.py`, retains task IDs, and uses asynchronous completion notifications. Workers are delegated tasks, not top-level conversations or scheduled jobs. See the [T3 runtime contract](skills/main-qa/references/t3-runtime.md) for delegation, capacity accounting, and recovery.

MainQA honors a user-specified browser or tab. Otherwise it uses T3's collaborative browser, checking `preview_status` and opening a preview when needed. Each worker opens its own allocated tab and retains its `tabId`; human-controlled tabs are read through snapshots only. Browser fallback requires the conditions and recorded evidence in the runtime contract. This policy also applies to browser reproduction during issue investigation.

Request draft-only reporting to receive the issue handoff payloads in chat without writing to GitHub.

`repair-pr` includes read-only preflight, versioned repair sessions, current-head Actions log collection, one-shot ordinary-PR publication, and post-publication thread handling. Sessions record separate repair commits, validation revisions, and external-write outcomes outside tracked source. Interrupted writes are reconciled against GitHub before another operation; uncertain requests are not blindly retried. Stack replay/publication remains owned by `manage-stacked-prs`, using the existing shared token and pre-change boundaries. See [repair session commands](skills/repair-pr/references/repair-session.md) for CLI arguments, record formats, and recovery.

`repair-pr` reports routine repair progress and results in T3 Chat conversations without posting PR comments or reviews by default. Other comments require an explicit human request, preserved with its scope in the repair session or authorized coordinator record. Objectively incorrect bot findings are the exception: a concise English explanation with concrete evidence may be posted in the original inline thread. After a successful final push, or when no push is needed, those threads must be resolved even if the optional reply is omitted or fails. Uncertain findings remain unresolved, and reply or resolution failures are reported in chat. This policy applies to PR repairs; issue-comment workflows retain their own policies.

To fix matching issues through grouped stacked PRs, explicitly invoke:

```text
$slop-fix-batch
Conditions: label:bug
Concurrency: 6
```

Natural-language conditions and an explicit request for all open issues are also accepted. A bare invocation asks for selection conditions. To fix Linear issues, name Linear or a Linear workspace, team, project, or label in the conditions, for example `Conditions: Linear ENG team, label Bug`. The skill selects them with a Linear filter, references them as `Closes ENG-123` or `Ref ENG-123` in the PR bodies, and uses the `add-issue` Linear API key from the macOS Keychain. See [Linear issue batches](skills/slop-fix-batch/references/linear.md). The skill collects a complete fixed list once, investigates it with subagents, and groups issues that share a root cause or need one inseparable implementation. Independent groups run in separate worktrees; dependent groups start from integrated prerequisite fixes. T3 Chat workers use GPT-6.2 Sol for investigation, preparation, implementation, stack execution, and maintenance, and GPT-6 Luna for inventory and repair. The settings helper supplies role-specific effort: standard investigation and implementation use `high`, preparation, stack execution, and maintenance use `medium`, inventory uses `low`, and repair uses `high`. Simple investigation and implementation use `medium`. There is no default concurrency cap: investigation, preparation, implementation, nested workers, and maintenance repairs share explicit user limits and runtime capacity. The coordinator refills free slots as results arrive, continuing independent investigation and implementation while dependencies or CI/reviews are pending.

The coordinator closes already-resolved issues only after confirming target-branch evidence and posting a verified evidence comment. Existing fixing PRs are reported without duplicate implementation. Blocked groups and their dependents remain available while independent verified groups continue to publication. Each completed group becomes one non-draft PR through `create-pr` after its implementation-worker checks and any checks needed for integration changes pass. Unchanged integration reuses worker coverage at its original SHA; there is no cumulative-tip or final-tip validation stage. `gh stack` connects each verified published prefix while preserving construction commits and ancestry. The bottom PR targets the selected base, and later PRs target the preceding layer. Closing references on upper layers do not guarantee automatic issue closure.

`slop-fix-batch` owns construction, PR maintenance, and conditional merging in the same coordinator. A fully verified stack enters its internal maintenance procedure immediately, without waiting for unrelated stacks or implementation to end. The coordinator continues that procedure directly for the exact recorded PR set, including upper layers, without a heartbeat or background polling process. It uses the adaptive one/five-minute refresh cadence unless an explicit interval is supplied. Implementation ends after publication or accurately reported blockers; maintenance continues until implementation has ended, all recorded PRs are closed/merged, and no active, uncertain, or protected work remains.

Shared stack ownership lives outside tracked source under the repository’s Git common directory. A construction token protects every registered layer until all assigned groups complete implementation, worker checks and necessary integration-change checks, publication, attachment, and remote verification. Building/held prefixes permit status accounting only. A completed standalone PR may enable auto-merge after fresh review gates; complete multi-PR stacks require fresh whole-stack review/CI gates and prefer native whole-stack squash merging. Sequential squash merging is allowed only when native capability is verified unsupported, with descendant alignment and fresh gates after each merge. Ready stacks repair in parallel using the runtime-specific repair settings from `worker-settings.mjs`, with one reserved/running repair per stack and the same total worker budget as construction. A catalog token serializes gh-stack mutations. Direct `repair-pr` and `manage-stacked-prs` honor the same protection. The cooperative helper does not intercept arbitrary Git commands or synchronize separate clones/hosts. Interrupted ownership requires evidence-backed reconciliation; tokens never expire automatically. See [`stack-coordination.md`](skills/repair-pr/references/stack-coordination.md) and the internal [`batch-maintenance.md`](skills/slop-fix-batch/references/batch-maintenance.md). Editing these skills starts no batch or repair.

`manage-stacked-prs` applies automatically to edits and alignment repairs in existing stacks, and can also be invoked as `$manage-stacked-prs <PR_URL>`. Completion includes restacking and verifying affected upper PRs. Unrelated lower PRs remain unchanged; a confirmed lower-layer cause that blocks the task is fixed minimally in its own PR, then propagated upward. Explicit local-only or narrower scope instructions take precedence. It records original boundaries and remote SHAs, pushes only changed branches, and reports partial failures without claiming alignment is complete. Stack creation and merging remain separate workflows.

`collect-review` starts only on direct human invocation or an explicit request to run Collect Review. It defaults to all merged PRs in the target repository, excludes open or unmerged PRs, and skips findings already resolved at the recorded current head. It immediately hands candidates to `add-issue`, resolves handled threads after verified issue tracking, and creates or updates one summary comment per PR with verified issue links. Draft-only restrictions remain in force.

`static-analysis` analyzes all code in the requested scope, or the whole repository when scope is omitted. A direct invocation or explicit request to run Static Analysis authorizes immediate `add-issue` handoffs for confirmed bugs; ordinary code-review requests do not authorize GitHub recording. Install `add-issue` alongside both analysis skills. Subagents use the model or reasoning level that you specify for subagents in the invocation, for example `$static-analysis src/, subagents on claude-opus-5-5`; a specified model runs with `high` reasoning unless you also specify a level. Otherwise subagents run `gpt-6-luna` on the Codex provider with `xhigh` reasoning, also in a Claude session. The session model is not inherited.

`improve-agent-instructions` starts only on a human's explicit invocation. Its `audit.mjs` helper reads the repository and reports candidates: a `CLAUDE.md` that hides `AGENTS.md` files from Claude Code, explicit-only skills that an agent can still select, CI commands that no instruction mentions, interactive commands, package filters that match nothing, and broken paths. The agent confirms each candidate against the repository and the current official agent documentation, runs each command it documents, and commits each fix separately. It does not edit product source, CI workflows, or imported skills, and it does not push or open a PR; use `create-pr` for that.

`improve-skill-efficiency` analyzes the selected skill's local T3 Chat session history with its bundled helper and prices supported usage using current official API rates. It applies evidence-backed improvements while preserving functionality, quality, validation, models, reasoning settings, and authorization boundaries. Reports distinguish measured historical costs, estimated effects, and any measured savings, with explicit coverage limits.

## Notes

- `main-qa` starts only on a human's direct `$main-qa` invocation or explicit request to run MainQA. Generic QA requests, URLs alone, and skill editing do not start a run. It requires browser tools, subagent controls, and the requested or default subagent model; unavailable settings are reported without substitution. Missing server details are requested when needed. A human MainQA invocation authorizes only its scoped `$add-issue` handoffs, which retain the original request and delegation context; other skill handoffs do not gain this exception. All investigation and recording descendants share the concurrency limit and the selected subagent target. In Plan Mode it prepares a plan only. It reports blocked or incomplete coverage honestly, cleans up only its own server/test resources, and never fixes code, deploys, or starts a monitor.
- `create-pr` is the shared publishing dependency for PR-creating skills. Install `write-ste` alongside it for required PR title and body drafting. Automatic selection requires an already authorized PR-creation task; ordinary code changes or skill editing do not start publication. It defaults to non-draft, honors requested draft state, and verifies `Closes` for fully resolved issues and `Refs` for partial or related work. Existing references are preserved in later body edits, and changes without an associated issue get no invented reference. It publishes only intended changes and stops on blocking checks without rewriting source. Existing matching PRs are reused and uncertain writes are reconciled before retries.
- `auto-settle-t3-thread` is the shared thread-settlement dependency of `add-issue`, `static-analysis`, `maintain-device`, `update-pr-description`, `auto-review-pr`, `auto-review-pr-strict`, and `auto-review-pr-query`. Each calling skill states its own standalone task and completion conditions; `auto-settle-t3-thread` owns the common rules: trusted-context scope, human keep-open instructions, no pending decisions or uncertain writes, coordinator-only settlement, the `t3_thread_organize` call, and deferred-settlement reporting. A human can also invoke `$auto-settle-t3-thread` directly. Alone, it settles the thread if nothing in the thread remains for the human to check. With a task in the same message, it settles the thread after that task if nothing remains. Loading, editing, or testing it settles no thread.
- `create-human-reviewed-pr` starts only when the human directly invokes `$create-human-reviewed-pr`; invoking it declares that the current changes have been human-reviewed. It resolves the reviewer from an explicit username or the target GitHub host's authenticated account and includes execution details only when known. Install `create-pr` alongside it; it prepares the disclosure, then invokes `create-pr` for verified non-draft publication while preserving reviewed source. Missing publication dependencies are reported without a direct-publishing fallback.
- `slop-fix-issue` starts on a human's explicit invocation or an authorized issue handoff from another explicitly invoked skill. Authorized coordinators can assign an issue with only `$slop-fix-issue <issue_url>`; delegation history stays in the coordinator record. It generates AI slop to implement one issue while retaining required verification. It closes already-resolved issues as completed after posting and confirming an evidence comment, then stops without selecting another issue or creating a PR or automation. Otherwise it invokes `create-pr` to publish, verify, and link a non-draft PR, or a dependency-ordered `gh stack` for a large issue. Partial layers use `Refs`; the final layer uses `Closes` only when the full issue is resolved. It verifies every layer and remote stack membership before stopping. A Linear issue URL is also accepted: the skill reads and closes the issue with the `slop-fix-batch` Linear helper and the `add-issue` Linear API key, references it as `Closes ENG-123` or `Ref ENG-123`, and keeps the identifier out of the title and branch of `Ref` layers. Install `create-pr` alongside it; unavailable publication dependencies block implementation of unresolved issues, but are not needed for evidence-backed closure. It uses authenticated `gh` and T3 Chat PR-linking tools; large issues also require installed `gh stack` support. PR-maintenance skills and heartbeat tools are not dependencies. Existing PRs are reconciled and reported without replacement or maintenance, and no CI, review, or merge loop follows publication.
- Do not place the repository itself directly inside `~/.agents/skills`: Each immediate child must be a skill directory containing `SKILL.md`. Clone the repository elsewhere and link or copy its individual directories from `skills/`.
- Avoid installing two different directories with the same skill `name`. Duplicate names may appear in the skill selector; do not rely on them being merged.
- Review a skill's `SKILL.md` and any included scripts before installing it, especially when it can run commands or access external services.

## License

This repository is licensed under the [Apache License 2.0](./LICENSE).
