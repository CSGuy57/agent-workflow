## Multi-agent workflow (shared; do not edit here)

This block is synced from the agent-workflow repo (`npx --no-install agent-workflow rules sync`); a project edit is overwritten and `npm test` fails until the block matches again. Project-specific rules go outside the markers.

- **Own worktree, own branch.** Each agent works in its own worktree on `<agent>/<topic>` (prefixes `claude/`, `codex/`, `antigravity/`); changes reach the main branch only through a pull request. Never write to another agent's worktree. Check `git worktree list` and `git status --short --branch` before editing.
- **The main checkout is for releases only:** on the main branch, clean, no edits.
- **Claim work that outlasts one session with a draft PR.** Run `npx --no-install agent-workflow status` first: work with an open PR or worktree belongs to that agent unless the owner says otherwise. Keep at most three code-writing tasks in flight.
- **Dispatch.** Claude Code hands a ready phase to Codex or Antigravity with `/dispatch`; the dispatched agent follows `.dispatch/brief.md`, never pushes, and stops with `.dispatch/BLOCKED.md` when it needs the owner. Check the backup pool has quota before a backup run.
- **Phase owner.** Each phase in the plan names a primary agent and a fallback; the fallback takes it only when the primary is out of quota or the owner says so.
- **Review across vendors.** Codex reviews Claude's code; Claude (Sonnet, spend-capped) reviews Codex's and Antigravity's; Gemini Flash is the fallback. High-risk code adds `--high-risk`. The PR body names the reviewer that ran.
- **Handoff lives in the PR body:** Goal, Done (commit SHA), User-facing change (one plain sentence or `none`), Verification (results and evidence), Next step (exact task and files), Open questions.
- **Approvals.** Push, merge, tag and deploy only after the owner's yes in chat. Ask one question at a time, as selectable choices, your recommendation first.
- **Secrets.** The Anthropic API key is `MRT_ANTHROPIC_KEY`, never `ANTHROPIC_API_KEY` (Claude Code would bill the API, not the plan). Never copy secrets into a worktree.
- **Tests.** Run the project's tests before every push; a failing test is never skipped or weakened to get green.
- **Talking to the owner.** Plain means clear, not simplified: give real technical depth, but never make the owner decode tooling jargon, flags or file names. Run the tools yourself (`npx --no-install agent-workflow status`, `/dispatch`, reviews); never ask the owner to type a command you can run or find something you can look up. Ask one question at a time, as selectable choices, recommended option first, each saying what happens if picked. Put every approval a batch needs (each push, merge, deploy) into that one question; the yes covers exactly that list.
