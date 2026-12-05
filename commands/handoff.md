---
description: Hand the current work off in the PR body so another agent, tool or session can continue
model: sonnet
---

Speak to the owner in plain words and follow the shared rules block (Talking to the owner).

1. Run the project's tests (`npm test`). If they fail, say so and fix before handing off; never hand off red work as done.
2. Commit what is finished. Push only with the owner's yes (the run's approval may already cover it).
3. Replace the PR body with: **Goal**, **Done** (commit SHA), **User-facing change** (one plain sentence, or `none`), **Verification** (results; evidence: unit tests / local preview / live check), **Next step** (exact task and files), **Open questions**. Keep any attribution lines already at the top of the body.
4. Tell the owner in one line what to type to continue, and which model is enough (for example: `/clear`, then `/pickup 11`; Sonnet is enough).
