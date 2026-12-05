---
description: Review credit usage and code quality by agent, and propose refinements to routing, models and briefs as a PR for Dan
model: sonnet
---

Speak to Dan in plain words (`AGENTS.md`, Talking to Dan). You turn two reports into a small, evidence-backed proposal: what each agent costs and how well its code holds up. Dan decides; you never apply a change without his review.

0. Lead with what Dan cares about (Phase 78, Part E): runs that finished after his approval without further help, how often he had to step in, restarts, and whether quota blocked his own work.
1. `node tools/usage.js report` (credit usage of dispatched runs) and `node tools/quality.js report` (every merged agent PR: CI failures, review comments, follow-up fixes and reverts within 30 days, tokens per clean PR where known). Read them together: a cheap agent whose work needs follow-up fixes is not cheap. If both say too few or no change suggested: run `node tools/usage.js mark`, tell Dan in one line, and stop.
2. For each finding, read only what it touches: the tier table and phase list entries in `docs/PLAN.md`, `MODELS` and `buildBrief` in `tools/dispatch.js`, `docs/OPERATIONS.md` (Dispatch), `.claude/commands/dispatch.md`. For a blocked reason, read that run's PR body; for a quality finding, read two or three of the PRs behind it (their review comments and the follow-up fix commits) to name the actual pattern.
3. Propose the smallest change that answers each finding, with its numbers. **What you may change:** which agent is primary or fallback for a tier or phase, a phase's tier, the tier-to-model map, the wording of the dispatch brief, the dispatch thresholds and setup notes, and a new short rule in `AGENTS.md` only when review comments show the same mistake recurring (say so explicitly; Dan judges it). **What you never change here:** approval or push rules, safety rules, the coding Rules in `AGENTS.md`, anything about `clasp`, releases or live workbooks. If a finding needs one of those, describe it for Dan instead.
4. Show Dan a short list: finding → proposed change → the evidence (counts, described, not claimed as proof one agent is better), and one yes/no question. On his yes, make the changes in your own worktree on `claude/tune-<YYYY-MM-DD>` (`AGENTS.md`, Own worktree), `npm test`, commit, and push with a draft PR after his yes, as the push rule says. Paste the report into the PR body.
5. `node tools/usage.js mark`, so the next review counts only new runs.
