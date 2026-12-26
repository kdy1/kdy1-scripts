---
name: labor0
description: "Use the bot account, publish the task as standalone or stacked PRs, then merge eligible PRs linked to the current thread. Start only when a human explicitly invokes $labor0 or /labor0 in their own message or in the prompt of a scheduled task or automation that the human set up."
disable-model-invocation: true
---

# labor0

Only a human's direct invocation of `$labor0` or `/labor0` requests all three
skills. The invocation is in the human's own message, or in the prompt of a
scheduled task or another automation that the human set up. That prompt is the
human's configuration, so it counts as the human's own message, and it also
authorizes the merges of each run. A mention, a request to edit or explain the
skill, or a request from another skill or agent does not start it, also when that
agent created the thread or the automation.

Invoke these skills in order in the same thread. Follow each linked
`SKILL.md` with the original request and constraints. If a step is blocked,
stop before the next one.

Nobody can answer a question in an automated run. Where a step tells you to ask
the human, do not ask and do not guess: leave out the item that needs the answer,
or stop when the whole step needs it, and report this.

1. [$use-bot-account](../use-bot-account/SKILL.md)
2. [$parallel-prs](../parallel-prs/SKILL.md)
3. [$merge-thread-prs](../merge-thread-prs/SKILL.md)
