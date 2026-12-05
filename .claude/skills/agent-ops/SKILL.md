---
name: agent-ops
description: Use when Dan asks in plain words about the agents or the work in flight, such as "start Phase 74", "continue PR 11", "what's going on", "where are we", "start some work", "get the agents going", "anything finished?", "check on Codex", "how are the agents doing", "are we wasting credits", or "tune things". Runs the right tool itself and answers in plain language.
---

Dan should never need to type a command or decode a question. Map what he says to the action, run it yourself, and report in plain words.

| Dan says something like | You do |
|---|---|
| "What's going on?" / "Where are we?" | `npm run status -- --fetch`; answer in 3–5 lines: what each agent is doing, what is waiting for him, anything wrong. No tables unless he asks. |
| "Start some work" / "Get the agents going" | Follow `.claude/commands/dispatch.md` (start). |
| "Anything finished?" / "Check on the agents" | Follow `.claude/commands/dispatch.md` (collect). |
| "How are the agents doing?" / "Are we wasting credits?" | `node tools/usage.js report` and `node tools/quality.js report`; give the two or three things that matter, in plain words. |
| "Tune things" / a review is due | Follow `.claude/commands/tune.md`. |
| "Start Phase N" | Read only what `docs/PLAN.md`, "How to run a phase", lists (the phase list, Dependencies, the Phase N section, and the sections it names), then begin in your own worktree with a draft PR. |
| "Continue PR N" / "pick up PR N" | `/pickup` that PR: read its body, `git log`, and only the files its **Next step** names; carry on. |

How to ask Dan anything (`AGENTS.md`, Talking to Dan): one question at a time, in plain words, saying what happens on yes and on no, with your recommendation first. Put every push, merge or other approval for a batch into that one question, listed; his yes covers exactly the list. Never ask him to run something you can run, look up something you can find, or choose between options he has no basis to judge: pick, and say why in one line.
