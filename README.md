# agent-workflow

Shared multi-agent workflow (dispatch, cross-vendor review, status, usage, quality, Claude commands and skill) for Daniel's projects. See `docs/PLAN.md` for the extraction plan and phases.

**Status: Phase C (plugin and rules block).**

- `agent-workflow.json` at a project root configures the tools (`tools/config.js` lists every key; an unknown key is an error).
- `bin/agent-workflow.js` runs a tool: `npx --no-install agent-workflow <dispatch|review|status|usage|quality|rules>`.
- `.claude-plugin/` + `commands/` + `skills/` are the Claude Code plugin (`/dispatch`, `/tune`, agent-ops).
- Package managers: npm, pnpm, yarn and bun projects all work. `dispatch` installs a new worktree and runs the tests with the project's own manager (package.json's `packageManager` field, else its lockfile), and headless Claude may run `Bash(pnpm <script>)` entries in `claudeTools`.
- Plan formats: a phase's tier is read from a phase-list line (`**Phase 68.** … **Tier:** standard`), a `**Tier:**` line under its `## Phase 68` heading, or a run-order table row naming it with a tier or the Claude model it runs on (Haiku light, Sonnet standard, Opus high-risk). Lettered phases work too, with their title in the bold and the Tier anywhere in the paragraph (`**W1. Scaffold.** … **Agent:** Claude / Codex. **Tier:** standard.`); the tools then name them `W1`, not `Phase W1`. An entry's `**Agent:** primary / fallback` is shown by `dispatch plan` (routing still follows the kind of work).
- Python and Gradle projects (`tools/project.js`): `dispatch` sets a new worktree up the way the project builds. A Python project (pyproject.toml, setup.py or requirements.txt) gets a `.venv` with the project installed editable plus its development extras (`pythonExtras` in `agent-workflow.json`; default: whichever of `dev`, `test`, `tests` it defines), and that `.venv` is active for the agent and for `collect`'s test run. Gradle robot code (gradlew or build.gradle) is assembled with the wrapper. Headless Claude may also run `python -m pytest` and `python -m ruff check|format` (any arguments) in a Python project, and `./gradlew build|test|check|spotlessApply` in a Gradle one; a project can allow those shapes in `claudeTools` too. Their build output and caches (`.gradle/`, `.venv/`, `__pycache__`, `*.egg-info`, at any depth) are skipped in reviews; the Gradle wrapper (`gradlew`, `gradle/wrapper/`) is reviewed and its change stops for the owner. `npx --no-install agent-workflow gradle <task>` runs the wrapper the same way on Windows and Linux, for a dev-only package.json's test script.
- `baseBranch` (default `main`) names the branch pull requests merge into, for a repo still on `master`: `status`, `dispatch`, `quality` and `review`'s default base all follow it.
- `generatedPaths` entries may be files, folders (`convex/_generated/`) or globs (`**/*.gen.ts`); every package manager's lockfile is always skipped.
- `npx --no-install agent-workflow gate [--pr N] [--merge]` decides whether an agent may merge its own PR (the shared rules block, Merging): light and standard work with green CI and a clear review (`review` records the reviewer's `Verdict:` line for the commit; `--review clear|blocking` passes one by hand) merges; high-risk work, a change to CI, deploys, secrets or settings (a built-in list plus the project's `ownerReviewPaths`) or to the shared rules block stops for the owner. Docs-only PRs and automatic bump PRs (branch `agent-workflow/bump`, rules block unchanged) need no review. Its settings come from the base branch, so a branch cannot loosen its own gate.
- `rules/shared-rules.md` is the shared rules text; `npx --no-install agent-workflow rules sync` writes it between markers in a project's rules file and `rules check` (put it in the project's tests) fails on drift.

Projects that use it are listed in `adopters.json`. Run the tests: `npm test`.

## Adding a project

From the project's root, pinned to a full commit SHA of this repo (use the same SHA twice):

    npx github:CSGuy57/agent-workflow#SHA init --owner "Name" --ref SHA
    npm install && npm test

`init` creates `agent-workflow.json`, adds the shared rules block to the project's rules file (`AGENTS.md`, or the `agentsFile` an existing config names), and adds the dependency and the script names to `package.json`. A project with no `test` script gets one that runs `agent-workflow rules check`; a project with its own test command is told to append the check in its own package manager's words (`&& npm run rules -- check`, `&& pnpm run rules check`, and likewise for yarn and bun), since init never replaces a test command. The install and test commands it names next follow the project's package manager too. A project with no package.json (Python, Gradle robot code, anything else) gets, with `--ref`, a dev-only one: the pin in devDependencies, the script names, and a test script that runs its own tests and then the drift check (`python -m ruff check . && python -m pytest -q`, or `agent-workflow gradle test`). It writes only plain files inside the project (a symlink or junction anywhere on the way stops it before anything is written), never overwrites what exists, and is safe to run again; `--dry-run` shows what it would do. Then edit `agent-workflow.json` for the project (`tools/config.js` lists every key).
Then add the project's `owner/name` to `adopters.json`, so it gets bump pull requests.

## Keeping projects up to date

Projects stay pinned to a full commit SHA, so a change here never reaches a project unreviewed. On every push to `main`, the **Bump adopters** workflow (`.github/workflows/bump-adopters.yml`) opens a pull request in each project in `adopters.json`, or updates the one already open, titled "Bump agent-workflow to SHA". It runs `agent-workflow bump --ref SHA` (`tools/bump.js`) in the project: the pin in `package.json`, the lockfile (the project's own package manager, lockfile only, no install scripts) and the shared rules block, all in one commit on the branch `agent-workflow/bump` against the project's default branch. The project's own checks run on it, and it is merged like any other PR: `gate` lets an agent merge it when the rules block is unchanged, and a rules change waits for the owner. The workflow itself never merges. Each run rebuilds that branch, so never commit to it.

The workflow needs the repository secret `ADOPTERS_TOKEN`: a fine-grained personal access token whose resource owner is the organization holding the projects (MRT3216), limited to those repositories, with **Contents** and **Pull requests** set to Read and write. Without it the workflow only warns. A project can also bump by hand: `npx github:CSGuy57/agent-workflow#SHA bump --ref SHA`.
