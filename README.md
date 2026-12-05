# agent-workflow

Shared multi-agent workflow (dispatch, cross-vendor review, status, usage, quality, Claude commands and skill) for Daniel's projects. See `docs/PLAN.md` for the extraction plan and phases.

**Status: Phase C (plugin and rules block).**

- `agent-workflow.json` at a project root configures the tools (`tools/config.js` lists every key; an unknown key is an error).
- `bin/agent-workflow.js` runs a tool: `npx --no-install agent-workflow <dispatch|review|status|usage|quality|rules>`.
- `.claude-plugin/` + `commands/` + `skills/` are the Claude Code plugin (`/dispatch`, `/tune`, agent-ops).
- `rules/shared-rules.md` is the shared rules text; `npx --no-install agent-workflow rules sync` writes it between markers in a project's rules file and `rules check` (put it in the project's tests) fails on drift.

Nothing depends on this repo yet; adopting it in the sponsors repo is Phase D and needs the owner's yes. Run the tests: `npm test`.

## Adding a project

From the project's root, pinned to a full commit SHA of this repo (use the same SHA twice):

    npx github:CSGuy57/agent-workflow#SHA init --owner "Name" --ref SHA
    npm install && npm test

`init` creates `agent-workflow.json`, adds the shared rules block to the project's rules file (`AGENTS.md`, or the `agentsFile` an existing config names), and adds the dependency and the `npm run` names to `package.json`. A project with no `test` script gets one that runs `agent-workflow rules check`; a project with its own test command is told to append `&& npm run rules -- check`, since init never replaces a test command. It writes only plain files inside the project (a symlink or junction anywhere on the way stops it before anything is written), never overwrites what exists, and is safe to run again; `--dry-run` shows what it would do. Then edit `agent-workflow.json` for the project (`tools/config.js` lists every key).
