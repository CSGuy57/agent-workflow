# agent-workflow: extraction plan

One private repo holds the multi-agent workflow that Daniel's projects share, so it is maintained in one place and projects cannot drift. Source: `tools/` and `.claude/` in MRT3216/missoula-robotics-sponsors (about 2,800 lines of tools, two slash commands, one skill).

## Parts

1. **Tools package** (`@csguy57/agent-workflow`, installed from GitHub, pinned by tag): dispatch, review picker, status, usage, quality, quota check. Each project adds an `agent-workflow.json` for what is project-specific (plan file and phase pattern, test command, allowed npm scripts, protected files, reviewer caps, pool/account names). Projects run `npx agent-workflow <tool>` or keep the `npm run` names as thin wrappers.
2. **Claude Code plugin** (`/dispatch`, `/handoff`, `/pickup`, `/tune`, the agent-ops skill): installed once per account and updated from this repo, so every project gets the same commands.
3. **Shared rules**: a marked block (`<!-- agent-workflow:begin vX.Y --> ... <!-- end -->`) synced into each project's AGENTS.md by `agent-workflow sync-rules`; `agent-workflow check-rules` runs in each project's `npm test` and fails on drift.
4. **Future home** of the API-credit reviewer (Phase 78 step 8, key `MRT_ANTHROPIC_KEY`).

## Phases

- **A. Seed (no sponsors changes).** Copy the tools and tests into this repo unchanged, get their tests green with stand-in fixtures, tag `v0.1.0`. Sponsors keeps its own copies, so nothing breaks.
- **B. Parameterize.** Replace hard-coded sponsors paths and wording (`docs/PLAN.md`, `HANDOFF.md`, clasp-specific allowed commands, Dan's name) with `agent-workflow.json`. Add a second fixture project to the tests so the tools are proven not to depend on sponsors. Tag `v0.2.0`.
- **C. Plugin and rules block.** Package the commands and skill; write the shared rules block (only the project-neutral rules: worktrees, draft-PR claim, cross-vendor review, quota preflight, handoff in PR body) plus the sync and drift check. Tag `v0.3.0`.
- **D. Adopt in sponsors (needs Daniel's yes before any push or PR there).** One PR: add the dependency, `agent-workflow.json`, replace `tools/` copies with wrappers, add the rules block and drift test. Must wait until no dispatched run is mid-flight on the laptop, since dispatch state lives in `tools/`. Daniel releases it as usual.
- **E. Onboard project 2..N.** One command (`agent-workflow init`) writes `agent-workflow.json`, the rules block and the drift test.
- **F. API reviewer** (moves here from the sponsors repo's Phase 78 step 8). A single-call reviewer using the Anthropic API, not `claude -p`.
  - Credit facts: the Max API credits cover the API, Agent SDK and Playground but **not Claude Code** (`claude -p`). So the key serves this reviewer only, never a headless-Claude backup for Codex.
  - Not claimable until about 2026-12-10 (7-day wait). The Console org "Daniel's Individual Org" exists on the free plan, with no card and no key yet.
  - Setup once claimed (Daniel's steps in the Console): workspace `mrt-sponsors`, $90 monthly limit, auto-reload off, key stored as `MRT_ANTHROPIC_KEY` (never `ANTHROPIC_API_KEY`, which Claude Code would bill to the API).
  - Build the reviewer code here first against a stub; wire in the key after the credit is claimed.

## Rules for this repo

- Projects pin a full commit SHA and upgrade through the bump pull request the Bump adopters workflow opens on every push to main (README, "Keeping projects up to date"); none merges by itself.
- A tool change that would break a project's `agent-workflow.json` is a major version.
- No secrets in the repo; keys stay in each machine's environment.

## Open questions

- Package name and `npx` vs. wrapper scripts (recommendation: wrappers, so existing `npm run` habits and docs keep working).
- Whether the plugin is distributed through a plugin marketplace entry in this repo or copied by `init` (recommendation: marketplace, so updates are one pull).
