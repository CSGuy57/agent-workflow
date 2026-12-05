---
description: Hand the current work off in the PR body so another agent, tool or session can continue
model: sonnet
---

Speak to the owner in plain words and follow the shared rules block (Talking to the owner).

1. Run the project's tests (`npm test`, or `pnpm test` / `yarn test` where the project uses that package manager). If they fail, say so and fix before handing off; never hand off red work as done.
2. Commit what is finished. Push your own agent branch (no yes needed; never the main branch), and put the new **Done** SHA in the PR body only once it is on the remote. If the work is finished, follow the shared rules block, Merging, instead of handing off.
3. Replace the PR body with: **Goal**, **Done** (commit SHA), **User-facing change** (one plain sentence, or `none`), **Verification** (results; evidence: unit tests / local preview / live check), **Next step** (exact task and files), **Open questions**. Keep any attribution lines already at the top of the body.
4. Tell the owner in one line what to type to continue, and which model is enough (for example: `/clear`, then `/agent-workflow:pickup 11` (or `/pickup 11` if the project has its own copy); Sonnet is enough).
