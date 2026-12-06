---
name: agent-ops
description: Use when the owner asks in plain words about the agents or the work in flight, such as "start Phase 74", "continue PR 11", "what's going on", "where are we", "start some work", "get the agents going", "anything finished?", "check on Codex", "how are the agents doing", "are we wasting credits", or "tune things". Runs the right tool itself and answers in plain language.
---

The owner should never need to type a command or decode a question. Map what they say to the action, run it yourself, and report in plain words.

| The owner says something like | You do |
|---|---|
| "What's going on?" / "Where are we?" | `npx --no-install agent-workflow status -- --fetch`; then for each open PR that is not a draft (the automatic agent-workflow bump PRs among them), `npx --no-install agent-workflow gate --pr <N> --merge` (it merges only what the shared rules block, Merging, allows). Answer in 3–5 short lines: what merged, what each agent is doing, what is waiting for them, anything wrong. No tables unless he asks. |
| "Start some work" / "Get the agents going" | Follow the `/dispatch` command (start). |
| "Anything finished?" / "Check on the agents" | Follow the `/dispatch` command (collect). |
| "How are the agents doing?" / "Are we wasting credits?" | `npx --no-install agent-workflow usage report` and `npx --no-install agent-workflow quality report`; give the two or three things that matter, in plain words. |
| "Tune things" / a review is due | Follow the `/tune` command. |
| "Start Phase N" | Read only what the plan file (`planFile` in `agent-workflow.json`), the part on how to run a phase, lists (the phase list, Dependencies, the Phase N section, and the sections it names), then begin in your own worktree with a draft PR. |
| "Continue PR N" / "pick up PR N" | `/pickup` that PR: read its body, `git log`, and only the files its **Next step** names; carry on. |

How to ask the owner anything (the shared rules block, Talking to the owner): one question at a time, in plain words, saying what happens on yes and on no, with your recommendation first. Put every approval a batch needs (an owner-reviewed merge, a tag, a deploy) into that one question, listed; their yes covers exactly the list. Never ask them to run something you can run, look up something you can find, or choose between options they have no basis to judge: pick, and say why in one line.
