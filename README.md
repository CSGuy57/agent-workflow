# agent-workflow

Shared multi-agent workflow (dispatch, cross-vendor review, status, usage, quality, Claude commands and skill) for Daniel's projects. See `docs/PLAN.md` for the extraction plan and phases.

**Status: Phase C (plugin and rules block).**

- `agent-workflow.json` at a project root configures the tools (`tools/config.js` lists every key; an unknown key is an error).
- `bin/agent-workflow.js` runs a tool: `npx agent-workflow <dispatch|review|status|usage|quality|rules>`.
- `.claude-plugin/` + `commands/` + `skills/` are the Claude Code plugin (`/dispatch`, `/tune`, agent-ops). `/handoff` and `/pickup` are not extracted yet.
- `rules/shared-rules.md` is the shared rules text; `npx agent-workflow rules sync` writes it between markers in a project's rules file and `rules check` (put it in the project's tests) fails on drift.

Nothing depends on this repo yet; adopting it in the sponsors repo is Phase D and needs the owner's yes. Run the tests: `npm test`.
