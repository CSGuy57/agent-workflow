---
description: Continue another session's or agent's work from its PR body
argument-hint: "<PR number or branch>"
model: sonnet
---

Speak to the owner in plain words and follow the shared rules block (Talking to the owner).

1. Open the work's worktree: reuse it if `npx --no-install agent-workflow status` lists it, otherwise `git worktree add ../wt-<topic> <branch>` (never write to another agent's worktree). In a cloud thread, follow up in the same thread instead.
2. Read the PR body, `git log` for the branch, and only the files its **Next step** names.
3. Continue from **Next step**. When you stop, run `/agent-workflow:handoff`.
