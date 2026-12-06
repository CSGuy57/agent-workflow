// Hands a ready phase to an agent running headless in its own worktree, and collects the result.
// Claude Code runs this through /dispatch (.claude/commands/dispatch.md); see docs/OPERATIONS.md, Dispatch.
//
//   node tools/dispatch.js start --agent codex|antigravity|claude --phase 68 [--topic phase68] [--tier standard|high-risk]
//                                [--model <id> (default: MODELS below, by tier)] [--minutes N (default: LIMITS)]
//                                [--read "file,file"] [--note "<extra instruction>"] [--dry-run]
//   node tools/dispatch.js list
//   node tools/dispatch.js collect --topic phase68 [--publish]
//   node tools/dispatch.js watch --dir <worktree>     (started by start; not run by hand)
//
// start: makes or reuses ../wt-<topic> on <agent>/<topic>, claims it (an empty "Claim" commit, pushed, draft PR),
// writes .dispatch/brief.md and launches a watchdog in the background, which runs the agent; its output goes to
// .dispatch/log.txt and its exit code to .dispatch/exit.txt. The watchdog kills the agent's whole process tree at the
// tier's time limit (.dispatch/timedout.txt). One run at a time. The agent never pushes. collect: reports a finished
// run and runs npm test; --publish then pushes the branch and makes .dispatch/RESULT.md (or BLOCKED.md) the PR body.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { parseWorktrees, parseRemote } = require('./status');
const usage = require('./usage');
const { config } = require('./config');
const { packageManager, command } = require('./pm');
const { phaseEntry, phaseLabel, PHASE_ID } = require('./plan');
const { setupSteps, withVenv, projectKinds, VENV } = require('./project');

const AGENTS = ['codex', 'antigravity', 'claude'];
const TIERS = ['light', 'standard', 'high-risk'];
const PROMPT = 'Read .dispatch/brief.md and follow it exactly.';
// The model each agent runs at each tier (docs/PLAN.md, tier table), as its CLI names it. null = not confirmed yet:
// a dispatch at that tier stops and asks for --model, so nothing runs on a model nobody chose. From
// `codex exec --help` and its model list, and `agy models` (2026-12-04; docs/OPERATIONS.md, Dispatch). agy's slugs
// are named without their effort suffix, so --effort can set it (a suffixed slug refuses another --effort).
const MODELS = {
  claude: { light: 'sonnet', standard: 'sonnet', 'high-risk': 'opus' },
  codex: { light: 'gpt-6-luna', standard: 'gpt-6.2-sol', 'high-risk': 'gpt-6.2-astra' },
  antigravity: { light: 'gemini-4-hydrogen', standard: 'gemini-pro-orchestrator', 'high-risk': 'claude-opus-5-5' }
};
// How each CLI takes a model; null = unknown, so the run uses the model saved in that tool's own settings.
const MODEL_FLAG = { claude: '--model', codex: '-m', antigravity: '--model' };
// How each CLI takes a reasoning effort (Phase 78, 4; from --help, 2026-12-04): Codex's config key (low, medium, high,
// per its model list), Claude Code's and agy's --effort (low, medium, high, xhigh, max; agy's Orchestrator takes
// none, so its roles name no effort).
const EFFORT_ARGS = { codex: e => ['-c', `model_reasoning_effort=${e}`], claude: e => ['--effort', e], antigravity: e => ['--effort', e] };
// What a dispatched agy run is allowed (Phase 78, 5; passed with --settings, never saved): commands run in its
// terminal sandbox without asking (no network, no writes outside the worktree, no git); anything needing approval is
// denied, which ends the run. No web or MCP tools (allow rules shared with the app cannot override a deny), and no
// paid AI credits once a quota is spent. Command deny rules did not hold on Windows, so none are relied on.
const AGY_SETTINGS = { toolPermission: 'proceed-in-sandbox', enableTerminalSandbox: true, useG1Credits: false,
  permissions: { deny: ['mcp(*)', 'read_url(*)', 'execute_url(*)'] } };

// Roles, not a waterfall (Phase 78, 4; Gemini review): each kind of work has one tool, model and effort, and one
// backup, never a chain; when the backup fails too, the phase goes to Dan. The kind comes from the phase's entry in
// docs/PLAN.md's phase list (phaseRole). Models come from MODELS by tier; effort is per tier here. interactive: not
// dispatched; personal Claude does it in a chat with Dan (design, high-risk work and the orchestration itself).
// ui is Antigravity's, on its Gemini pool; its backup is the same tool on the Claude / GPT pool (a separate quota).
// A backup may name its own models by tier.
const ROLES = {
  mechanical: { what: 'written steps: features, reports, CRUD, tests, docs', agent: 'codex', effort: { light: 'low', standard: 'medium' },
    backup: { agent: 'claude', account: 'teachers', effort: { light: 'low', standard: 'medium' } } },
  ui: { what: 'page-only work: screens, styles, layout', agent: 'antigravity', effort: { light: 'low', standard: null },
    backup: { agent: 'antigravity', models: { light: 'claude-sonnet-5-5', standard: 'claude-sonnet-5-5' }, effort: { light: 'low', standard: 'medium' } } },
  design: { what: 'a design pass, or a phase marked run interactively', interactive: true, agent: 'claude', account: 'personal', model: 'sonnet', effort: 'high' },
  'high-risk': { what: 'locking, ledger or money math, migrations, concurrency, auth', interactive: true, agent: 'claude', account: 'personal', model: 'opus', effort: 'high' }
};
// Each Claude account's settings folder (CLAUDE_CONFIG_DIR); null = the default ~/.claude, signed in to the personal
// account. The Teachers account has its own folder, signed in once by Dan (docs/OPERATIONS.md, Dispatch).
const ACCOUNTS = { personal: null, teachers: path.join(os.homedir(), '.claude-teachers') };
const WINDOWS = process.platform === 'win32';
// Per tier: the time limit (minutes, every agent; the watchdog kills the run's process tree) and the spend cap
// (US dollars, Claude only: --max-budget-usd; Codex has no such option, so its time limit is its cap). Phase 78, 3.
const LIMITS = { light: { minutes: 45, usd: 3 }, standard: { minutes: 90, usd: 8 }, 'high-risk': { minutes: 150, usd: 20 } };
// A run with no exit code this long past its deadline lost its watchdog (a reboot, a killed node): it no longer
// counts as running, so it cannot block the next run forever.
const STALE_MINUTES = 15;
// Git settings for the agent's own git commands only: no automatic gc or maintenance during a run (it could rewrite
// objects another worktree is reading). Not GIT_CONFIG_KEY_n: Codex drops variables whose names contain KEY.
const GIT_QUIET = "'gc.auto'='0' 'maintenance.auto'='false'";
// What headless Claude Code may run without asking (it has no one to ask): edits in its worktree, tests, local git.
// Edit and Write are limited to the worktree (./** is relative to where it starts): a bare Write let it write anywhere
// the user can (Phase 78 Part A, 1, 2026-12-04). node and npm run only named scripts (Phase 78, 3): a bare node or
// npm run let it run any script, `npm run clasp` included. (A script it edits itself still runs: that is what tests
// and review are for.)
// Its test command is the project's package manager's (pm: npm, pnpm, yarn or bun).
const CLAUDE_TOOLS = ['Edit(./**)', 'Write(./**)', 'Read', 'Glob', 'Grep', 'Bash(npm test)', 'Bash(git status:*)', 'Bash(git diff:*)',
  'Bash(git log:*)', 'Bash(git add:*)', 'Bash(git commit:*)'];
// The project adds its own named scripts in agent-workflow.json (`claudeTools`), never a bare `node` or `npm run`.
// A Python or Gradle project (tools/project.js) also lets it run its test and lint tools directly: pytest and ruff
// through the worktree's own python (its .venv is first on PATH), and named Gradle wrapper tasks with no arguments.
// No new power: it can already edit and run the project's tests (tools/config.js, SAFE_TOOL).
const KIND_TOOLS = {
  python: ['Bash(python -m pytest)', 'Bash(python -m pytest:*)', 'Bash(python -m ruff check:*)', 'Bash(python -m ruff format:*)'],
  gradle: ['Bash(./gradlew build)', 'Bash(./gradlew test)', 'Bash(./gradlew check)', 'Bash(./gradlew spotlessApply)']
};
const claudeTools = (pm = 'npm', kinds = []) => [...CLAUDE_TOOLS.map(t => t === 'Bash(npm test)' ? `Bash(${pm} test)` : t),
  ...kinds.flatMap(k => KIND_TOOLS[k] || []), ...config().claudeTools];


function checkInputs({ agent, phase, topic, tier }) {
  if (!AGENTS.includes(agent)) throw new Error(`--agent must be one of ${AGENTS.join(', ')}.`);
  if (!PHASE_ID.test(phase || '')) throw new Error('--phase must be a phase such as 68, 74b or W1.');
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(topic || '')) throw new Error('--topic must be lower-case letters, digits and hyphens.');
  if (!TIERS.includes(tier)) throw new Error(`--tier must be one of ${TIERS.join(', ')}.`);
}

// The model to pass, or { error } when the map has none and the CLI needs one named.
function pickModel(agent, tier, override) {
  const model = override || MODELS[agent][tier];
  if (!MODEL_FLAG[agent]) {
    return override ? { error: `The ${agent} CLI's model option is not confirmed yet: set MODEL_FLAG in the agent-workflow package's tools/dispatch.js first.` }
      : { model: null, note: `${agent} runs on the model saved in its own settings; check it is the ${tier} model.` };
  }
  return model ? { model } : { error: `No ${agent} model for tier ${tier} yet: fill MODELS in the agent-workflow package's tools/dispatch.js or pass --model.` };
}

// A phase's tier and kind of work, from its entry in the plan (tools/plan.js: a phase-list line with **Tier:**, a
// heading with a Tier line, or a run-order table row). high-risk tier → high-risk; "needs a design pass" or "run
// interactively" → design; "page only" → ui; else mechanical.
function phaseRole(planText, phase) {
  const entry = phaseEntry(planText, phase);
  if (!entry) return { error: `${phaseLabel(phase)} has no tier in ${config().planFile} (a phase-list line with **Tier:**, a Tier line under its heading, or a table row with a tier or Claude model): pass --agent and --tier.` };
  const { tier, text: line } = entry;
  const kind = tier === 'high-risk' ? 'high-risk'
    : /needs a design pass|run interactively/i.test(line) ? 'design'
      : /\bpage only\b/i.test(line) ? 'ui' : 'mechanical';
  return { kind, tier };
}

// The whole run for a kind and tier: agent, account, model, effort and limits, plus its backup; or { interactive }.
// backup: the backup's run instead (it has no backup of its own: next is Dan).
function proposeRun(kind, tier, backup = false) {
  const role = ROLES[kind];
  if (!role) throw new Error(`No role for kind ${kind}.`);
  if (role.interactive) return { kind, tier, interactive: true, agent: role.agent, account: role.account, model: role.model, effort: role.effort };
  const who = backup ? role.backup : role;
  const modelOf = x => (x.models || MODELS[x.agent])[tier] || null;
  return { kind, tier, agent: who.agent, account: who.account || null, model: modelOf(who), effort: who.effort[tier] || null,
    minutes: LIMITS[tier].minutes, usd: who.agent === 'claude' ? LIMITS[tier].usd : null,
    backup: backup ? null : { agent: role.backup.agent, account: role.backup.account || null } };
}

// `claude auth status` for an account's settings folder (null: the default), as JSON, or null when it cannot tell.
function claudeAuth(configDir) {
  const env = { ...process.env };
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir; else delete env.CLAUDE_CONFIG_DIR;
  const r = spawnSync(WINDOWS ? 'cmd.exe' : 'claude', WINDOWS ? ['/d', '/c', 'claude auth status'] : ['auth', 'status'],
    { env, encoding: 'utf8', windowsHide: true });
  try { return JSON.parse(r.stdout); } catch { return null; }
}

// Whether a Claude run will bill the account it names. The Teachers folder must be signed in, and to another
// organization than the personal one (both log in with the same Gmail; only the organization ID tells them apart).
// auth: for tests.
function checkAccount(account, auth = claudeAuth) {
  if (!account || account === 'personal') return { ok: true };
  const dir = ACCOUNTS[account];
  if (!dir) return { error: `No Claude account ${account}.` };
  const them = auth(dir);
  if (!them || !them.loggedIn) return { error: `The ${account} Claude account is not signed in on this laptop (${dir}): ${config().owner} signs in once.` };
  const mine = auth(null);
  if (!mine || !mine.orgId) return { error: 'Cannot read the personal Claude account\'s organization, so cannot tell the two apart.' };
  if (!them.orgId) return { error: `Cannot read the ${account} account's organization (${dir}), so cannot tell it from the personal one.` };
  if (them.orgId === mine.orgId) return { error: `The ${account} folder (${dir}) is signed in to the personal organization: sign it in to ${account} instead.` };
  return { ok: true, orgName: them.orgName || null };
}

// Whether the agent commits its own work. agy cannot either: in its sandbox git does not work in a worktree at all
// (Phase 78, 5). Codex cannot: its Windows sandbox follows the worktree's .git file and puts
// explicit deny entries on that worktree's git folder, which beat any writable root we pass (second real dispatch,
// #40, 2026-12-04; reproduced with `codex sandbox`). Weakening the sandbox is not an option, so the dispatcher
// commits their work at collect, outside the sandbox.
const AGENT_COMMITS = { codex: false, claude: true, antigravity: false };

// read: the files the phase works on, named by the dispatcher, so the agent does not scan the repo to find them.
// What /dispatch shows Dan for a phase: one line with the whole run and its backup.
function describeRun(phase, p) {
  const acct = x => x.account ? ` on the ${x.account} account` : '';
  if (p.interactive) return `${phaseLabel(phase)}: ${p.kind} (${p.tier}). Run interactively: ${p.agent}${acct(p)}, ${p.model}, effort ${p.effort}; not dispatched.`;
  const b = p.backup && proposeRun(p.kind, p.tier, true);
  return `${phaseLabel(phase)}: ${p.kind} (${p.tier}). ${p.agent}${acct(p)}, ${p.model || 'its own default model'}, effort ${p.effort || 'its own default'}, ` +
    `stopped after ${p.minutes} minutes${p.usd ? ` or $${p.usd}` : ''}. ` +
    (b ? `Backup if it fails or runs out of quota: ${b.agent}${acct(b)}, ${b.model}, effort ${b.effort}; then ${config().owner}.` : `No backup: then ${config().owner}.`);
}

// The backup's notes from the first run (s: its runState; read: a file in its .dispatch folder, or null): its
// RESULT.md, else the end of its log.
function takeoverNotes(s, read) {
  const result = read('RESULT.md');
  const head = `# Notes from the first run (${s.agent}, ${s.model || 'its default model'}, ${s.reason || s.state})\n\n`;
  if (result) return `${head}Its RESULT.md:\n\n${result}`;
  const tail = (read('log.txt') || '(empty)').split('\n').slice(-60).join('\n').slice(-12000);
  return `${head}It wrote no RESULT.md. The end of its log:\n\n\`\`\`\n${tail}\n\`\`\`\n`;
}

// takeover: { agent, reason } when this run is the backup for a first run that stopped; its notes are in
// .dispatch/notes.md.
// pm: the project's package manager, whose `<pm> test` the agent runs.
function buildBrief({ agent, phase, tier, branch, pr, note, minutes, read, takeover, pm = 'npm' }) {
  const files = (read || []).map(f => `\`${f}\``).join(', ');
  const commits = AGENT_COMMITS[agent];
  const cfg = config();
  const never = ['push', 'merge', 'tag', ...cfg.forbiddenActions, `edit \`${cfg.handoffFile}\` or \`${cfg.agentsFile}\``, 'or change files outside this worktree'].join(', ');
  const sopText = cfg.sopDocs.length ? `, and update the ${cfg.sopDocs.map(d => `\`${d}\``).join(' or ')} section the phase names, if any` : '';
  const refDocs = cfg.referenceDocs.map(d => `\`${d}\``).join(' or ');
  return `# Dispatched task: ${phaseLabel(phase)} (${agent}, tier ${tier})

You run headless: nobody can answer a question until you finish. Work only in this worktree, on branch \`${branch}\`${pr ? `; draft PR #${pr} already claims it` : ''}.${minutes ? ` The run is stopped after ${minutes} minutes${commits ? ', uncommitted work lost: commit each finished task, and' : ': finish one task at a time, and'} write \`.dispatch/RESULT.md\` (step 5) before then.` : ''}${takeover ? `

You are the backup: a first run by ${takeover.agent} stopped (${takeover.reason}). This worktree starts from its last commit; its unfinished, uncommitted changes are not here. Its notes (its result, or the end of its log) are in \`.dispatch/notes.md\`: read them first, keep what its commits did, and continue the phase from where they end. Do not redo committed work.` : ''}

${agent === 'antigravity' ? `
Your commands run in a sandbox (PowerShell): no network, no writes outside this worktree, and git does not work there at all (not even \`git status\`). **A tool call that needs a permission ends the whole run at once:** never write outside the worktree, never ask to run a command outside the sandbox, and never use web, browser or MCP tools. **Change files only with your file edit tools, never with a shell command or script:** PowerShell rewrites these UTF-8 files in the wrong encoding.
` : ''}
1. Read \`${cfg.agentsFile}\` (unless your tool loads it already), and in \`${cfg.planFile}\` only the **${phaseLabel(phase)}** section (search for its heading). ${files ? `The work is in ${files}: read those, and other files only where a step or one of those files sends you. Do not search the whole repository.` : 'Read only the files its steps name.'}${refDocs ? ' ' :''}${refDocs ? `Open ${refDocs} only at the sections the phase names.` : ''}
2. Do the phase's steps in order, ${commits ? `one task per commit, \`${pm} test\` before each commit` : `\`${pm} test\` after each task. **Do not commit or run any git command that writes** (add, commit, stash): your sandbox cannot write git\'s files, and the dispatcher commits your work after the run`}. When the phase is done, tick it in the phase list and add its **Done** line in \`${cfg.planFile}\`${sopText}. Never edit \`${cfg.agentsFile}\`: a shared rule the work changes goes under **Open questions** in \`RESULT.md\` as one line for ${cfg.owner}.${note ? `\n   Note from the dispatcher: ${note}` : ''}
3. Never ${never}. The dispatcher pushes your ${commits ? 'commits' : 'work'}. Never delete, skip or weaken an existing test to make \`${pm} test\` pass: a test that seems wrong is a reason to stop (step 4).
4. Stop, and write \`.dispatch/BLOCKED.md\` (what you did, the exact question or human step, the files involved), when the phase needs a design pass or an answer from ${cfg.owner}, a step needs a live system, a deploy or an account action, the same test fails twice, or the work would go beyond the files the phase names.
5. Finish (done or blocked) by writing \`.dispatch/RESULT.md\` in the PR-body format: **Goal**, **Done** (${commits ? 'commit SHAs' : 'each finished task and its files'}), **User-facing change** (one plain sentence, or "none"), **Verification** (test results; evidence: unit tests / local preview), **Next step** (exact task and files), **Open questions**. ${commits ? 'Never commit anything under `.dispatch/`.' : 'Its first line is a one-line summary of the work: the dispatcher uses it as the commit message.'}
`;
}

// The agent's command line, as the words of a launcher script line.
function agentCommand({ agent, model, usd, effort, pm = 'npm', kinds = [] }) {
  const eff = effort && EFFORT_ARGS[agent] ? EFFORT_ARGS[agent](effort) : [];
  if (agent === 'codex') {
    // workspace-write: edits and commands inside the worktree only, network off; no git writes (AGENT_COMMITS).
    // --json: events as JSON lines, including token usage per turn (read by tools/usage.js).
    return ['codex', 'exec', '--sandbox', 'workspace-write', '--json', ...(model ? [MODEL_FLAG.codex, model] : []), ...eff, PROMPT];
  }
  if (agent === 'claude') {
    // --output-format json: one result object with token usage and cost (read by tools/usage.js).
    // --max-budget-usd: the run's spend cap (LIMITS). The account is the watchdog's CLAUDE_CONFIG_DIR (run.json).
    return ['claude', '-p', '--permission-mode', 'acceptEdits', '--allowedTools', claudeTools(pm, kinds).join(','), '--output-format', 'json',
      ...(usd ? ['--max-budget-usd', String(usd)] : []), ...(model ? [MODEL_FLAG.claude, model] : []), ...eff, PROMPT];
  }
  // Antigravity CLI: permissions from .dispatch/agy-settings.json (AGY_SETTINGS), one JSON result with usage.
  return ['agy', '-p', PROMPT, '--mode', 'accept-edits', '--sandbox', '--settings', '.dispatch/agy-settings.json',
    '--output-format', 'json', ...(model ? [MODEL_FLAG.antigravity, model] : []), ...eff];
}

const quote = word => /^[\w./:=@,-]+$/.test(word) ? word : `"${word}"`;

function launcherScript(words, windows) {
  const line = words.map(quote).join(' ');
  return windows
    ? `@echo off\r\ncd /d "%~dp0.."\r\ncall ${line}\r\n>.dispatch\\exit.txt echo %ERRORLEVEL%\r\n`
    : `#!/bin/sh\ncd "$(dirname "$0")/.."\n${line}\necho $? > .dispatch/exit.txt\n`;
}

// A usage-limit stop, as the agent's own output reports it (Claude Code's JSON result, seen 2026-12-04: exit 1 with
// "api_error":"usage_limit_reached"; agy 1.5.24, seen 2026-12-04: exit 3 and a stderr line "AGY_ERROR: {…
// "status":"RESOURCE_EXHAUSTED"…}"). Codex (seen 2026-12-04, exit 1: a "turn.failed" event, "Your workspace is out of credits.").
const QUOTA_STOP = /"api_error"\s*:\s*"usage_limit_reached"|^AGY_ERROR: .*"status":"RESOURCE_EXHAUSTED"|^\{"type":"turn\.failed","error":\{"message":"Your workspace is out of credits\./m;
// agy denied a tool it could not ask about: the run ends there, yet exits 0 with status SUCCESS (2026-12-04).
const DENIED_STOP = /^jetski: .*required the "([\w-]+)" permission/m;
// Claude Code stopped by --max-budget-usd (its JSON result's subtype; seen 2026-12-04, exit 255).
const BUDGET_STOP = /"subtype"\s*:\s*"error_max_budget_usd"/;

// Work on the branch past the base (origin/<baseBranch>): commits that change files (the empty Claim commit does not count), plus, for
// an agent that does not commit (AGENT_COMMITS), uncommitted changes (.dispatch/ is excluded).
function workDone(dir, agent, base = `origin/${config().baseBranch}`) {
  const g = args => spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  const r = g(['rev-list', '--count', `${base}..HEAD`, '--', '.']);
  const commits = r.status === 0 ? Number(r.stdout.trim()) || 0 : 0;
  return commits + (AGENT_COMMITS[agent] === false && g(['status', '--porcelain']).stdout.trim() ? 1 : 0);
}

// The commit message for work the dispatcher commits for the agent: the first line under RESULT.md's **Done** (what
// was done, not the Goal, which overstated a partial run in #40), else its first line, else a plain one.
function workMessage(s, resultText) {
  const lines = String(resultText || '').split(/\r?\n/).map(l => l.replace(/^[#>*\-\s]+/, '').replace(/\*\*/g, '').trim());
  const HEADINGS = '(goal|done|user-facing change|verification|next step|open questions|blocked)';
  const heading = l => new RegExp(`^${HEADINGS}\\b:?`, 'i').test(l);
  const done = lines.findIndex(l => /^done\b:?/i.test(l));
  const after = done < 0 ? null : (lines[done].replace(/^done\b:?\s*(\([^)]*\))?:?\s*/i, '') || lines.slice(done + 1).find(l => l && !heading(l)));
  // Else the first line that is not a heading (an inline "Goal: …" line counts; "User-facing change: …" does not).
  const fallback = lines.find(l => l && !new RegExp(`^${HEADINGS}\\b:?$`, 'i').test(l) && !(heading(l) && !/^goal\b/i.test(l)));
  const first = (after || fallback || '').replace(/`/g, '')
    .replace(/^goal\b:?\s*/i, '').replace(new RegExp(`^${/^\d/.test(String(s.phase)) ? 'phase ' : '(?:phase )?'}${String(s.phase).replace(/[^\w]/g, '')}\\b:?\\s*`, 'i'), '');
  // Subject: "Phase N: " and the first sentence, cut at a word to about 72 characters (#40's were long sentences
  // cut mid-word); the whole line goes in the body when it was shortened. A sentence ends at ". " before a capital,
  // so "e.g. this" does not end it.
  const sentence = first.split(/(?<=\.)\s+(?=[A-Z])/)[0].replace(/\.$/, '');
  const room = 72 - `${phaseLabel(s.phase)}: `.length;
  const short = sentence.length <= room ? sentence : `${sentence.slice(0, room + 1).replace(/\s+\S*$/, '')}…`;
  const subject = `${phaseLabel(s.phase)}: ${short || 'dispatched work'}`;
  const shortened = short !== sentence || sentence !== first.replace(/\.$/, '');
  return `${subject}\n\n${shortened ? `${first}\n\n` : ''}Dispatched run by ${s.agent} (${s.model || 'its default model'}), ` +
    `started ${s.started}; committed by the dispatcher (the agent's sandbox cannot write git's files).`;
}

// What a worktree's .dispatch folder says about its run: null, or { agent, phase, state, exit, reason, started }.
// state: running, published (collect --publish ran), blocked (BLOCKED.md), quota (a usage-limit stop), done, or failed.
// done needs exit 0 **and** RESULT.md **and** at least one commit with changes (Phase 78 Part A, 1): exit 0 alone
// proves nothing. failed carries the reason: "timed out" when the watchdog killed it (Phase 78, 3), even if it had
// written BLOCKED.md. commits, now: for tests; read from git and the clock when left out.
function runState(dir, commits, now = Date.now()) {
  const read = name => { try { return fs.readFileSync(path.join(dir, '.dispatch', name), 'utf8'); } catch { return null; } };
  const run = read('run.json');
  if (!run) return null;
  let info;
  try { info = JSON.parse(run); } catch { return null; }
  const exitText = read('exit.txt');
  const exit = exitText === null || !/^\s*-?\d+\s*$/.test(exitText) ? null : Number(exitText.trim());
  const base = { ...info, exit, reason: null };
  // A backup run took over (Phase 78, 4): checked first, so a run whose watchdog died is not backed up twice.
  if (read('superseded.txt') !== null) return { ...base, state: 'superseded' };
  if (exitText === null) {
    const lost = info.deadline && now > Date.parse(info.deadline) + STALE_MINUTES * 60000;
    return lost ? { ...base, state: 'failed', reason: 'no exit code after its time limit (watchdog gone)' } : { ...base, state: 'running' };
  }
  if (read('published.txt') !== null) return { ...base, state: 'published' };
  if (read('timedout.txt') !== null) return { ...base, state: 'failed', reason: 'timed out' };
  const log = read('log.txt') || '';
  // The CLI's own stops outrank BLOCKED.md: a run cut off by its quota or a denied tool needs the backup, not Dan.
  if (QUOTA_STOP.test(log)) return { ...base, state: 'quota', reason: 'usage limit reached' };
  const denied = log.match(DENIED_STOP);
  if (denied) return { ...base, state: 'failed', reason: `permission denied (${denied[1]}), which ended the run` };
  if (read('BLOCKED.md') !== null) return { ...base, state: 'blocked' };
  if (BUDGET_STOP.test(log)) return { ...base, state: 'failed', reason: 'spend cap reached' };
  const missing = [exit === 0 ? null : exit === null ? 'no exit code' : `exit ${exit}`,
    read('RESULT.md') === null ? 'no RESULT.md' : null,
    (commits === undefined ? workDone(dir, info.agent, info.base) : commits) > 0 ? null : 'no commits'].filter(Boolean);
  return missing.length ? { ...base, state: 'failed', reason: missing.join(', ') } : { ...base, state: 'done' };
}

// Whether any git process runs on this machine (any repository: the check cannot tell whose it is).
function gitRunning() {
  const r = WINDOWS
    ? spawnSync('tasklist', ['/FI', 'IMAGENAME eq git.exe', '/NH'], { encoding: 'utf8', windowsHide: true })
    : spawnSync('pgrep', ['-x', 'git'], { encoding: 'utf8' });
  if (r.error) return true;   // cannot tell: assume one runs, so nothing is removed
  return WINDOWS ? /git\.exe/i.test(r.stdout) : r.status === 0;
}

// A worktree's index.lock left behind by a killed git: removed only when no git process runs anywhere (a live one may
// own it). Returns what it did, for the log. running: for tests.
function clearStaleLock(treeGitDir, running = gitRunning) {
  const lock = path.join(treeGitDir, 'index.lock');
  if (!fs.existsSync(lock)) return 'no lock';
  if (running()) return `left ${lock}: a git process is running`;
  fs.rmSync(lock, { force: true });
  return `removed stale ${lock}`;
}

// The run's whole process tree (the launcher, the agent and everything it started).
function killTree(pid) {
  if (WINDOWS) return spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { encoding: 'utf8', windowsHide: true });
  try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  return null;
}

// The agent's environment: gc off, and for Claude the named account's settings folder (the default one otherwise,
// even if this shell had another set).
// dir: the worktree, whose .venv (a Python project's) is made active.
function runEnv(info, base = process.env, dir = null) {
  const env = { ...(dir ? withVenv(base, dir, WINDOWS) : base), GIT_CONFIG_PARAMETERS: GIT_QUIET };
  delete env.CLAUDE_CONFIG_DIR;
  if (info.agent === 'claude' && info.account && ACCOUNTS[info.account]) env.CLAUDE_CONFIG_DIR = ACCOUNTS[info.account];
  return env;
}

// The watchdog: `node tools/dispatch.js watch --dir <worktree>`, started detached by start. Runs the launcher with
// gc off, kills the process tree at run.json's deadline (timedout.txt, exit 124), then clears a stale index.lock.
function watch(dir) {
  const box = path.join(dir, '.dispatch');
  const info = JSON.parse(fs.readFileSync(path.join(box, 'run.json'), 'utf8'));
  const note = text => fs.appendFileSync(path.join(box, 'watch.txt'), `${new Date().toISOString()} ${text}\n`);
  const out = fs.openSync(path.join(box, 'log.txt'), 'a');
  const script = path.join(box, WINDOWS ? 'run.cmd' : 'run.sh');
  const child = spawn(WINDOWS ? 'cmd.exe' : 'sh', WINDOWS ? ['/d', '/c', script] : [script],
    { cwd: dir, detached: !WINDOWS, stdio: ['ignore', out, out], windowsHide: true, env: runEnv(info, process.env, dir) });
  note(`started pid ${child.pid}, deadline ${info.deadline}`);
  const timer = setTimeout(() => {
    fs.writeFileSync(path.join(box, 'timedout.txt'), new Date().toISOString());
    const r = killTree(child.pid);
    note(`time limit reached: killed the process tree${r ? ` (taskkill exit ${r.status}: ${(r.stdout + r.stderr).trim().replace(/\s+/g, ' ')})` : ''}`);
    // taskkill refused (seen inside Codex's sandbox, #40): at least end the launcher, so the run stops counting as
    // running; its children may outlive it, which watch.txt says.
    if (r && r.status !== 0) { child.kill(); note('taskkill refused: ended the launcher only; its child processes may still run'); }
  }, Math.max(0, Date.parse(info.deadline) - Date.now()));
  child.on('exit', code => {
    clearTimeout(timer);
    const exitFile = path.join(box, 'exit.txt');
    if (!fs.existsSync(exitFile)) fs.writeFileSync(exitFile, `${fs.existsSync(path.join(box, 'timedout.txt')) ? 124 : code ?? 1}\n`);
    const treeGit = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout.trim();
    note(`exited (${code}); ${treeGit ? clearStaleLock(treeGit) : 'not a git worktree'}`);
  });
}

// Starts the watchdog in the background; it outlives this process.
function startWatch(dir) {
  const child = spawn(process.execPath, [__filename, 'watch', '--dir', dir], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

// One usage-log line per finished run (once: .dispatch/logged.txt marks it).
function usageRecord(s, testsPassed, log, exitTime, blockedText) {
  const used = usage.extractUsage(log);
  const firstLine = String(blockedText || '').split(/\r?\n/).filter(l => !/^\s*#/.test(l)).map(l => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean);
  return { date: (exitTime || new Date()).toISOString(), agent: s.agent, tier: s.tier, model: s.model || null,
    kind: s.kind || null, account: s.account || null, effort: s.effort || null, backup: Boolean(s.backupOf), phase: s.phase, pr: s.pr || null,
    state: s.state, tests: testsPassed ? 'passed' : 'failed',
    minutes: exitTime ? Math.round((exitTime - new Date(s.started)) / 60000) : null,
    input: used.input, cached: used.cached, output: used.output, cost: used.cost,
    blocked: firstLine ? firstLine.slice(0, 160) : null };
}

function logRun(dir, s, testsPassed, log, gitDir) {
  const box = path.join(dir, '.dispatch');
  if (fs.existsSync(path.join(box, 'logged.txt'))) return;
  const exitFile = path.join(box, 'exit.txt');
  const exitTime = fs.existsSync(exitFile) ? fs.statSync(exitFile).mtime : null;
  const blocked = fs.existsSync(path.join(box, 'BLOCKED.md')) ? fs.readFileSync(path.join(box, 'BLOCKED.md'), 'utf8') : null;
  usage.appendRecord(gitDir, usageRecord(s, testsPassed, log, exitTime, blocked));
  fs.writeFileSync(path.join(box, 'logged.txt'), new Date().toISOString());
}

function main(argv) {
  const [action, ...rest] = argv;
  const { values: o } = parseArgs({ args: rest, options: {
    agent: { type: 'string' }, phase: { type: 'string' }, topic: { type: 'string' }, tier: { type: 'string' }, effort: { type: 'string' }, account: { type: 'string' }, backup: { type: 'boolean' },
    model: { type: 'string' }, note: { type: 'string' }, 'dry-run': { type: 'boolean' }, publish: { type: 'boolean' },
    minutes: { type: 'string' }, read: { type: 'string' }, dir: { type: 'string' } } });
  if (action === 'watch') return watch(path.resolve(o.dir));
  const run = (cmd, args, cwd, input) => spawnSync(cmd, args, { cwd, input, encoding: 'utf8', windowsHide: true });
  const git = (cwd, ...args) => {
    const r = run('git', args, cwd);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout.trim();
  };
  const top = git(process.cwd(), 'rev-parse', '--show-toplevel');
  const trees = parseWorktrees(git(top, 'worktree', 'list', '--porcelain'));
  const mainDir = trees[0].path;
  const gitDir = path.resolve(top, git(top, 'rev-parse', '--git-common-dir'));
  const remote = parseRemote(git(top, 'remote', 'get-url', 'origin'));
  const gh = (args, input) => {
    const r = run('gh', args, top, input);
    if (r.error || r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${(r.stderr || r.stdout || r.error).toString().trim()}`);
    return r.stdout;
  };
  const planText = () => fs.readFileSync(path.join(top, config().planFile), 'utf8');
  const pm = packageManager(top);
  const pmTest = cwd => spawnSync(...command(pm.test, WINDOWS), { cwd, encoding: 'utf8', windowsHide: true, env: withVenv(process.env, cwd, WINDOWS) });
  const prFor = branch => JSON.parse(gh(['api', `repos/${remote.owner}/${remote.repo}/pulls?state=open&per_page=100`]))
    .find(p => p.head && p.head.ref === branch);

  if (action === 'list') {
    const rows = trees.slice(1).map(t => ({ t, s: runState(t.path) })).filter(x => x.s);
    if (!rows.length) return console.log('No dispatched runs in any worktree.');
    for (const { t, s } of rows) console.log(`${path.basename(t.path).padEnd(20)} ${String(t.branch).padEnd(28)} ${s.state.padEnd(8)} started ${s.started}`);
    return;
  }

  if (action === 'collect') {
    const tree = trees.find(t => path.basename(t.path) === `wt-${o.topic}`);
    if (!tree) throw new Error(`No worktree wt-${o.topic}.`);
    const s = runState(tree.path);
    if (!s) throw new Error(`wt-${o.topic} has no dispatched run.`);
    const log = (() => { try { return fs.readFileSync(path.join(tree.path, '.dispatch', 'log.txt'), 'utf8'); } catch { return ''; } })();
    console.log(`${tree.branch}: ${s.state}${s.reason ? ` (${s.reason})` : s.exit === null ? '' : ` (exit ${s.exit})`}, started ${s.started}`);
    if (s.state === 'superseded' && o.publish) throw new Error(`Not publishing: a backup took over this run (its PR is closed); collect ${o.topic}-backup instead.`);
    if (s.state === 'running') return console.log('Last output:\n' + log.split('\n').slice(-15).join('\n'));
    // An agent that cannot commit (AGENT_COMMITS) leaves its work uncommitted: commit it here, locally, for a done or
    // blocked run only. A failed run's half-finished changes stay uncommitted, so a backup never starts inside them.
    if (AGENT_COMMITS[s.agent] === false && ['done', 'blocked'].includes(s.state) && git(tree.path, 'status', '--porcelain')) {
      const result = ['RESULT.md', 'BLOCKED.md'].map(f => path.join(tree.path, '.dispatch', f)).find(f => fs.existsSync(f));
      git(tree.path, 'add', '-A');
      const c = run('git', ['commit', '-q', '-F', '-'], tree.path, workMessage(s, result ? fs.readFileSync(result, 'utf8') : ''));
      if (c.status !== 0) throw new Error(`git commit: ${(c.stderr || c.stdout).trim()}`);
      console.log(`Committed ${s.agent}'s work for it (it cannot commit in its sandbox).`);
    }
    console.log('Commits:\n' + (git(tree.path, 'log', '--oneline', `origin/${config().baseBranch}..HEAD`) || '  (none)'));
    const dirty = git(tree.path, 'status', '--porcelain');
    if (dirty) console.log('Uncommitted:\n' + dirty);
    const test = pmTest(tree.path);
    console.log(`${pm.name} test: ${test.status === 0 ? 'passed' : 'FAILED'}`);
    if (test.status !== 0) console.log((test.stdout + test.stderr).split('\n').slice(-25).join('\n'));
    logRun(tree.path, s, test.status === 0, log, gitDir);
    if (usage.reviewDue(gitDir)) console.log('Usage review due: run /tune (or npx --no-install agent-workflow usage report).');
    const bodyFile = ['BLOCKED.md', 'RESULT.md'].map(f => path.join(tree.path, '.dispatch', f)).find(f => fs.existsSync(f));
    if (!o.publish) return console.log(bodyFile ? `PR body ready: ${path.basename(bodyFile)}. Run with --publish to push it.` : 'The agent wrote no RESULT.md or BLOCKED.md.');
    if (test.status !== 0 && s.state !== 'blocked') throw new Error(`Not publishing: ${pm.name} test fails and the run is not marked blocked.`);
    git(tree.path, 'push', 'origin', `HEAD:refs/heads/${tree.branch}`);
    const pr = prFor(tree.branch);
    // The agent's own summary, then what the diff actually touches, so the two can be compared at review.
    const stat = git(tree.path, 'diff', '--stat', `origin/${config().baseBranch}...HEAD`);
    if (pr && bodyFile) gh(['api', '-X', 'PATCH', `repos/${remote.owner}/${remote.repo}/pulls/${pr.number}`, '-F', 'body=@-'],
      fs.readFileSync(bodyFile, 'utf8').trimEnd() + `\n\n**Files changed** (from git, not the agent):\n\n\`\`\`\n${stat}\n\`\`\`\n`);
    fs.writeFileSync(path.join(tree.path, '.dispatch', 'published.txt'), new Date().toISOString());
    return console.log(`Pushed ${tree.branch}${pr ? `; PR #${pr.number}${bodyFile ? ' body updated' : ''}: ${pr.html_url}` : ' (no open PR)'}.`);
  }

  if (action === 'plan') {
    const role = phaseRole(planText(), o.phase);
    if (role.error) throw new Error(role.error);
    const entry = phaseEntry(planText(), o.phase);
    const named = entry && entry.agents ? ` The plan names ${entry.agents.primary}${entry.agents.fallback ? `, then ${entry.agents.fallback}` : ''}.` : '';
    return console.log(describeRun(o.phase, proposeRun(role.kind, role.tier)) + named);
  }

  if (action !== 'start') throw new Error('Usage: agent-workflow dispatch plan|start|list|collect ... (see the top of the package\'s tools/dispatch.js).');
  let topic = o.topic || `phase${String(o.phase || '').toLowerCase()}`;
  let phase = o.phase, base = `origin/${config().baseBranch}`, takeover = null, notes = null, first = null, chosen, readText = o.read, note = o.note;
  if (o.backup) {
    // The backup for a first run that stopped (Phase 78, 4): its own branch from the first run's last commit, so it
    // never starts inside half-finished, uncommitted changes; the first run's result or log end as notes.
    first = trees.find(t => path.basename(t.path) === `wt-${topic}`);
    if (!first) throw new Error(`No worktree wt-${topic} to back up.`);
    const s = runState(first.path);
    if (!s || !['failed', 'quota'].includes(s.state)) {
      throw new Error(`A backup starts only after a failed or quota run; wt-${topic} is ${s ? s.state : 'not a dispatched run'}` +
        `${s && s.state === 'blocked' ? ` (a blocked run needs ${config().owner}'s answer, not a backup)` : ''}.`);
    }
    if (s.backupOf) throw new Error(`wt-${topic} was already the backup (for ${s.backupOf}): one backup per role, so this phase goes to ${config().owner}.`);
    const kind = s.kind || phaseRole(planText(), s.phase).kind;
    if (!kind || !ROLES[kind] || ROLES[kind].interactive) throw new Error(`No backup role for ${phaseLabel(s.phase)}: it goes to ${config().owner}.`);
    chosen = proposeRun(kind, s.tier, true);
    phase = s.phase;
    // The first run's --read and --note carry over (a "stop before step N" Dan approved), unless given again.
    if (readText === undefined && s.read) readText = s.read.join(',');
    if (note === undefined && s.note) note = s.note;
    takeover = { agent: s.agent, reason: s.reason || s.state };
    base = git(first.path, 'rev-parse', 'HEAD');
    notes = takeoverNotes(s, name => { try { return fs.readFileSync(path.join(first.path, '.dispatch', name), 'utf8'); } catch { return null; } });
    first = { ...first, run: s };
    topic = `${topic}-backup`;
  } else if (o.agent) {
    // By hand: the agent named, the tier from --tier or the plan.
    const role = phaseRole(planText(), o.phase);
    const tier = o.tier || role.tier || 'standard';
    chosen = { agent: o.agent, tier, kind: role.kind || null, account: o.agent === 'claude' ? (o.account || 'personal') : null, effort: null };
  } else {
    const role = phaseRole(planText(), o.phase);
    if (role.error) throw new Error(role.error);
    if (o.tier && !TIERS.includes(o.tier)) throw new Error(`--tier must be one of ${TIERS.join(', ')}.`);
    chosen = proposeRun(role.kind, o.tier || role.tier);
    if (chosen.interactive) {
      throw new Error(`${phaseLabel(o.phase)} is ${role.kind} work (${ROLES[role.kind].what}): personal Claude runs it interactively with ${config().owner}, not /dispatch.`);
    }
  }
  const agent = chosen.agent, tier = chosen.tier;
  checkInputs({ agent, phase, topic, tier });
  const account = agent === 'claude' ? (o.account && !o.backup ? o.account : chosen.account || 'personal') : null;
  if (account && !(account in ACCOUNTS)) throw new Error(`--account must be one of ${Object.keys(ACCOUNTS).join(', ')}.`);
  const effort = o.effort || chosen.effort || null;
  const branch = `${agent}/${topic}`;
  const wt = path.join(path.dirname(mainDir), `wt-${topic}`);
  const existing = trees.find(t => t.branch === branch);
  const dir = existing ? existing.path : wt;
  if (first && (existing || fs.existsSync(wt) || run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], top).status === 0)) {
    throw new Error(`${branch} or ${wt} exists already: a backup starts only on a fresh branch from ${first.branch}'s last commit. Remove the old one first (${config().owner}'s call).`);
  }
  const picked = pickModel(agent, tier, o.model || chosen.model);
  if (picked.error) throw new Error(picked.error);
  if (picked.note) console.log(picked.note);
  const minutes = o.minutes === undefined ? LIMITS[tier].minutes : Number(o.minutes);
  if (!(minutes > 0 && minutes <= 240)) throw new Error('--minutes must be a number of minutes from 1 to 240.');
  const usd = LIMITS[tier].usd;
  const read = readText ? readText.split(',').map(f => f.trim()).filter(Boolean) : [];
  const brief = prNumber => buildBrief({ agent, phase, tier, branch, pr: prNumber, note, minutes, read, takeover, pm: pm.name });
  const words = agentCommand({ agent, model: picked.model, usd, effort, pm: pm.name, kinds: projectKinds(top) });
  // The account a Claude run bills, checked before anything is pushed.
  const acct = account ? checkAccount(account) : { ok: true };
  // One run at a time (Phase 78, 3), across every worktree.
  const busy = trees.map(t => ({ t, s: runState(t.path) })).find(x => x.s && x.s.state === 'running');
  const busyText = busy && `${busy.t.branch} is still running (started ${busy.s.started}): one dispatched run at a time.`;
  if (o['dry-run']) {
    console.log(`${busyText ? `Would refuse: ${busyText}\n` : ''}${acct.error ? `Would refuse: ${acct.error}\n` : ''}` +
      `Would use ${dir} on ${branch}${existing ? ' (existing worktree)' : ` (installed with ${[pm.install, ...setupSteps(top, { extras: config().pythonExtras, windows: WINDOWS }).map(x => x.words)].map(w => w.join(' ')).join(', then ')})`} from ${first ? `${first.branch}'s last commit (${base.slice(0, 7)})` : base}, ` +
      `claim it with a draft PR${first ? ` and close ${first.branch}'s PR #${first.run.pr}` : ''}, ` +
      `and run${account ? ` on the ${account} Claude account` : ''}${effort ? `, effort ${effort}` : ''}, stopped after ${minutes} minutes${agent === 'claude' ? ` or $${usd}` : ''}:\n  ${words.map(quote).join(' ')}\n`);
    return console.log(brief(null));
  }
  if (busyText) throw new Error(busyText);
  if (acct.error) throw new Error(acct.error);
  if (existing) console.log(clearStaleLock(path.resolve(dir, git(dir, 'rev-parse', '--git-dir'))));
  if (!existing) {
    git(top, 'fetch', '--quiet', 'origin', config().baseBranch);
    const hasBranch = run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], top).status === 0;
    if (hasBranch) git(top, 'worktree', 'add', dir, branch);
    else {
      git(top, 'worktree', 'add', '-b', branch, dir, base);
      if (!first) git(dir, 'branch', '--unset-upstream');
    }
    // A clean install with the project's own package manager (npm ci, pnpm install --frozen-lockfile, …).
    const install = packageManager(dir);
    const ci = spawnSync(...command(install.install, WINDOWS), { cwd: dir, stdio: 'inherit' });
    if (ci.status !== 0) throw new Error(`${install.install.join(' ')} failed in the new worktree.`);
    // A Python or Gradle project's own setup (tools/project.js): a .venv with the project installed, or a Gradle build.
    for (const step of setupSteps(dir, { extras: config().pythonExtras, windows: WINDOWS })) {
      console.log(`Setting up ${step.what}: ${step.words.join(' ')}`);
      const r = spawnSync(...command(step.words, WINDOWS), { cwd: dir, stdio: 'inherit' });
      if (r.status !== 0) throw new Error(`${step.words.join(' ')} failed in the new worktree.`);
    }
  }
  // .dispatch/ stays out of every worktree's commits (info/exclude is shared by all worktrees).
  const exclude = path.join(gitDir, 'info', 'exclude');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  // So does a Python project's .venv, which dispatch makes even where the project does not ignore it.
  for (const entry of ['.dispatch/', `${VENV}/`]) {
    if (!(fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '').split(/\r?\n/).includes(entry)) fs.appendFileSync(exclude, `\n${entry}\n`);
  }

  // Claim: the first commit is pushed and a draft PR opened before the agent starts (AGENTS.md, Claim work).
  if (!git(dir, 'log', '--oneline', `origin/${config().baseBranch}..HEAD`)) git(dir, 'commit', '--allow-empty', '-q', '-m', `Claim ${phaseLabel(phase)} (dispatched to ${agent})`);
  git(dir, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
  let pr = prFor(branch);
  const who = `${agent}${account ? ` (${account} account)` : ''}`;
  if (!pr) {
    const body = `**Goal:** ${phaseLabel(phase)} (\`${config().planFile}\`), dispatched to ${who} headless, tier ${tier}` +
      `${first ? `, as the backup for ${first.branch} (${takeover.reason}; PR #${first.run.pr})` : ''}.\n\n**Status:** running. The dispatcher replaces this body with the agent's result.`;
    pr = JSON.parse(gh(['api', `repos/${remote.owner}/${remote.repo}/pulls`, '-f', `title=${phaseLabel(phase)} (${agent}${first ? ', backup' : ''})`,
      '-f', `head=${branch}`, '-f', `base=${config().baseBranch}`, '-F', 'draft=true', '-F', 'body=@-'], body));
  }
  const box = path.join(dir, '.dispatch');
  fs.rmSync(box, { recursive: true, force: true });
  fs.mkdirSync(box);
  fs.writeFileSync(path.join(box, 'brief.md'), brief(pr.number));
  if (notes) fs.writeFileSync(path.join(box, 'notes.md'), notes);
  if (agent === 'antigravity') fs.writeFileSync(path.join(box, 'agy-settings.json'), JSON.stringify(AGY_SETTINGS, null, 2));
  const script = path.join(box, WINDOWS ? 'run.cmd' : 'run.sh');
  fs.writeFileSync(script, launcherScript(words, WINDOWS));
  const started = new Date();
  // base (backups only): the first run's last commit, so the backup's own work is counted apart from it (workDone).
  fs.writeFileSync(path.join(box, 'run.json'), JSON.stringify({ agent, phase, tier, kind: chosen.kind || null, model: picked.model, effort, account,
    branch, pr: pr.number, base: first ? base : undefined, read, note: note || null, backupOf: first ? first.branch : null,
    started: started.toISOString(), minutes, deadline: new Date(started.getTime() + minutes * 60000).toISOString(),
    usd: agent === 'claude' ? usd : null }, null, 2));
  startWatch(dir);
  // Only once the backup is launched: the first run stops being reported as waiting (superseded; its worktree keeps
  // any uncommitted changes), and its PR is closed in favour of the backup's, whose branch has its commits.
  if (first) {
    fs.writeFileSync(path.join(first.path, '.dispatch', 'superseded.txt'), `${new Date().toISOString()} by ${branch}\n`);
    if (first.run.pr) {
      gh(['api', `repos/${remote.owner}/${remote.repo}/issues/${first.run.pr}/comments`, '-F', 'body=@-'],
        `The ${first.run.agent} run stopped (${takeover.reason}). Its backup, ${who}, continues from this branch's last commit in #${pr.number}.`);
      gh(['api', '-X', 'PATCH', `repos/${remote.owner}/${remote.repo}/pulls/${first.run.pr}`, '-f', 'state=closed']);
    }
  }

  console.log(`Dispatched ${phaseLabel(phase)} to ${who} in ${dir} (${branch}, draft PR #${pr.number}: ${pr.html_url}); stopped after ${minutes} minutes.\n` +
    `Check with: npx --no-install agent-workflow status, or npx --no-install agent-workflow dispatch collect --topic ${topic}`);
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { AGY_SETTINGS, ROLES, ACCOUNTS, EFFORT_ARGS, phaseRole, proposeRun, describeRun, takeoverNotes, checkAccount, runEnv, usageRecord, AGENTS, PROMPT, CLAUDE_TOOLS, KIND_TOOLS, claudeTools, MODELS, MODEL_FLAG, LIMITS, GIT_QUIET, AGENT_COMMITS, pickModel, checkInputs, buildBrief,
  workMessage, agentCommand, launcherScript, runState, clearStaleLock, startWatch, quote };
