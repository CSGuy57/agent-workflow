# agent-workflow

Shared multi-agent workflow (dispatch, cross-vendor review, status, usage, quality, Claude commands and skill) for Daniel's projects. See `docs/PLAN.md` for the extraction plan and phases.

**Status: Phase B (parameterized).** The tools read project settings from `agent-workflow.json` at the project root (`tools/config.js` lists every key and its default; an unknown key is an error). `tests/fixtures/project/` is a sponsors-like config; `tests/fixtures/neutral/` proves a brief carries no sponsors wording. Still to do: the `.claude/` commands and skill and some comments still name sponsors paths (Phase C). Nothing depends on this repo yet.

Run the tests: `npm test`.
