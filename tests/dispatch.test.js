// tools/dispatch.js: inputs, the brief, agent command lines, launcher scripts and run state (no git, gh or agents).
const { setConfig, loadConfig } = require('../tools/config');
setConfig(loadConfig(require('node:path').join(__dirname, 'fixtures', 'project')));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AGY_SETTINGS, KIND_TOOLS, PROMPT, MODELS, MODEL_FLAG, LIMITS, GIT_QUIET, AGENT_COMMITS, pickModel, checkInputs, buildBrief, workMessage, agentCommand, launcherScript,
  runState, clearStaleLock, startWatch, quote, ROLES, ACCOUNTS, phaseRole, proposeRun, describeRun, takeoverNotes, checkAccount, runEnv,
  usageRecord } = require('../tools/dispatch');
const { phaseEntry, phaseLabel } = require('../tools/plan');

// The encoding check (tests/encoding.js) catches UTF-8 read as Windows-1252, and leaves real text alone.
const { MOJIBAKE } = require('./encoding');
const cp1252 = text => new TextDecoder('windows-1252').decode(Buffer.from(text, 'utf8'));
for (const ch of ['\u2026', '\u2014', '\u2192', '\u00c0', '\u00e9', '\u0152', '\u00b7', '\u201c', '\u2713']) assert.match(cp1252(ch), MOJIBAKE, ch);
assert.doesNotMatch('Caf\u00e9 \u00c0 la \u00e2ge \u2014 \u201cquoted\u201d \u2192 done\u2026 \u00c5ngstr\u00f6m', MOJIBAKE);

// Phase 78, 4: roles, not a waterfall. The kind of work comes from the phase's entry in the plan's phase list.
const PLAN = [
  '1. [ ] **Phase 61.** Follow-up editor. **Agent:** Antigravity / Claude. **Tier:** standard.',
  '2. [ ] **Phase 73.** Split one donation. *Needs a design pass* (Claude). **Agent:** Claude / Codex. **Tier:** high-risk.',
  '3. [ ] **Phase 74a.** Theme. Page only, mostly `page/style.css`. **Agent:** Antigravity / Codex. **Tier:** standard.',
  '4. [ ] **Phase 69.** Grant obligations. *Needs a design pass.* **Agent:** Codex / Antigravity. **Tier:** standard.',
  '**Alongside the list:** **Phase 78.** Agent operations. **Agent:** Claude / Codex. **Tier:** standard. Run interactively, not through `/dispatch`.',
  '5. [ ] **Phase 80.** Docs tidy. **Tier:** light.',
  '### Phase 61. The heading has no Tier, so it is not the entry.'
].join('\n');
assert.deepEqual(phaseRole(PLAN, '61'), { kind: 'mechanical', tier: 'standard' });
assert.deepEqual(phaseRole(PLAN, '73'), { kind: 'high-risk', tier: 'high-risk' }, 'high-risk tier wins over a design pass');
assert.deepEqual(phaseRole(PLAN, '74a'), { kind: 'ui', tier: 'standard' });
assert.deepEqual(phaseRole(PLAN, '69'), { kind: 'design', tier: 'standard' });
assert.deepEqual(phaseRole(PLAN, '78'), { kind: 'design', tier: 'standard' });
assert.deepEqual(phaseRole(PLAN, '80'), { kind: 'mechanical', tier: 'light' });
assert.match(phaseRole(PLAN, '7').error, /has no tier/, '7 is not 74a or 78');
// Other plan formats (tools/plan.js): a run-order table naming the Claude model (the battery tracker's), and a heading
// with a Tier line under it.
const TABLE_PLAN = [
  '| # | Step | Claude | Codex | Why that model |',
  '|---|---|---|---|---|',
  '| 1 | Phase 18: clear practice checkouts | Opus | GPT-6.2-Astra | Deletes production data |',
  '| 2 | Phase 13: chargers as data | Sonnet | GPT-6.2-Sol | Routine |',
  '| 4 | Phase 16: in-service date | Haiku | GPT-6-Luna | Small schema field |',
  '| 6 | Draft the revised testing procedure | Sonnet | GPT-6.2-Sol | No phase |',
  '| 7 | Phase 17: how-to guides | `standard` | x | Page only: content and two routes |',
  '## Phase 13 — chargers as data, and the Dual Pro RS3',
  'No tier here, so the table row decides.',
  '## Phase 130 — not Phase 13'
].join('\n');
assert.deepEqual(phaseRole(TABLE_PLAN, '18'), { kind: 'high-risk', tier: 'high-risk' }, 'Opus is high-risk');
assert.deepEqual(phaseRole(TABLE_PLAN, '13'), { kind: 'mechanical', tier: 'standard' }, 'Sonnet is standard');
assert.deepEqual(phaseRole(TABLE_PLAN, '16'), { kind: 'mechanical', tier: 'light' }, 'Haiku is light');
assert.deepEqual(phaseRole(TABLE_PLAN, '17'), { kind: 'ui', tier: 'standard' }, 'a tier cell wins; the row gives the kind');
assert.match(phaseRole(TABLE_PLAN, '1').error, /has no tier/, 'Phase 1 is not Phase 13 or 16');
assert.match(phaseRole(TABLE_PLAN, '130').error, /has no tier/, 'a heading without a Tier line is no entry');
const HEADING_PLAN = ['## Phase 5 — fleet board', 'Intro.', '**Tier:** high-risk', '## Phase 6 — charging', 'Run interactively.',
  '### Notes', 'Tier: light', '## Phase 7 — tests', '## Phase 8', 'Tier: standard'].join('\n');
assert.deepEqual(phaseRole(HEADING_PLAN, '5'), { kind: 'high-risk', tier: 'high-risk' });
assert.deepEqual(phaseRole(HEADING_PLAN, '6').tier, 'light', 'a sub-heading is still the phase\'s section');
assert.match(phaseRole(HEADING_PLAN, '7').error, /has no tier/, 'the next phase\'s Tier line is not this one\'s');
assert.deepEqual(phaseRole(PLAN + '\n| x | Phase 61: other | Opus |', '61').tier, 'standard', 'the phase list wins over a table');
// Lettered phases with their title in the bold (team-website's "**W1. Scaffold.**"), a Tier anywhere in the paragraph.
const LETTER_PLAN = [
  '## 8. Phases', '',
  '**W0. Decisions (Dan).** Section 2 answered.', '',
  '**W1. Scaffold.** Astro, workflows. **Agent:** Claude / Codex. **Tier:** standard.', '',
  '**W5a. Sponsor feed, tracker side** (in the sponsors repo).',
  'Per 7a. **Agent:** Codex (owns PR #9) / Antigravity. **Tier:** high-risk.', '',
  '**W5b. Sponsor feed, site side.** Per 7a. Page only.',
  '**Tier:** light.', '',
  '**W8. Cutover** (after Dan\'s yes):', '1. Point DNS.', '',
  '## 3. Architecture', '**Tier:** high-risk'
].join('\n');
assert.deepEqual(phaseRole(LETTER_PLAN, 'W1'), { kind: 'mechanical', tier: 'standard' });
assert.deepEqual(phaseRole(LETTER_PLAN, 'w1'), { kind: 'mechanical', tier: 'standard' }, 'any case');
assert.deepEqual(phaseRole(LETTER_PLAN, 'W5a'), { kind: 'high-risk', tier: 'high-risk' }, 'a Tier on a later line of the paragraph');
assert.deepEqual(phaseRole(LETTER_PLAN, 'W5b'), { kind: 'ui', tier: 'light' });
assert.match(phaseRole(LETTER_PLAN, 'W0').error, /^W0 has no tier/, 'no Tier: no entry, named by its own label');
assert.match(phaseRole(LETTER_PLAN, 'W8').error, /has no tier/, 'a numbered list under an entry is not a Tier');
assert.match(phaseRole(LETTER_PLAN, '3').error, /has no tier/, 'a numbered section heading is not Phase 3');
assert.match(phaseRole(LETTER_PLAN, 'W5').error, /has no tier/, 'W5 is not W5a');
assert.deepEqual(phaseEntry(LETTER_PLAN, 'W5a').agents, { primary: 'codex', fallback: 'antigravity' }, 'the Agent line, primary then fallback');
assert.equal(phaseEntry(LETTER_PLAN, 'W5b').agents, null);
assert.deepEqual(phaseEntry(PLAN, '61').agents, { primary: 'antigravity', fallback: 'claude' }, 'the sponsors list format too');
assert.deepEqual(phaseRole('## W2. Export\n**Tier:** standard', 'W2'), { kind: 'mechanical', tier: 'standard' }, 'a lettered heading');
assert.deepEqual(phaseRole('| 1 | W3: pages | Sonnet |', 'W3'), { kind: 'mechanical', tier: 'standard' }, 'a lettered table row');
// The paragraph never reaches into the next entry (review of #10).
assert.equal(phaseEntry('- [ ] **Phase 70.** a\n- [ ] **Phase 71.** b **Tier:** high-risk.', '70'), null, 'a numbered entry\'s Tier is on its own line');
assert.equal(phaseEntry('5. [ ] **Phase 80.** Docs.\n**Alongside the list:** **Phase 78.** x **Tier:** high-risk.\n\n| 1 | Phase 80 | Haiku |', '80').tier, 'light', 'the next line\'s entry is not Phase 80\'s; the table still counts');
assert.equal(phaseEntry('* **W1. a**\n* **W2. b** **Tier:** high-risk.', 'W1'), null, 'a bullet starts the next entry');
assert.equal(phaseEntry('**W1. a**\n**W2. b** **Tier:** high-risk.', 'W1'), null, 'another bold phase starts the next entry');
assert.equal(phaseEntry('**W2. b.** See **W1. Scaffold.** **Tier:** high-risk.\n\n**W1. Scaffold.** **Tier:** light.', 'W1').tier, 'light', 'a mention inside another entry is not W1\'s entry');
assert.equal(phaseEntry('- [ ] **W4. CMS.** Pages CMS.\n  **Agent:** Codex. **Tier:** standard.', 'W4').tier, 'standard', 'a list item\'s continuation line');
assert.deepEqual(phaseEntry('**W1. a.** x\n**Agent:** Codex / Claude\n**Tier:** light', 'W1').agents, { primary: 'codex', fallback: 'claude' }, 'an Agent line with no period');
assert.deepEqual(phaseEntry('## Phase 9\n**Tier:** light\n**Agent:** Codex / Claude\n## Phase 10', '9').agents, { primary: 'codex', fallback: 'claude' }, 'an Agent line after the Tier line');
assert.equal(phaseEntry('## Phase 9\n**Tier:** light\n## Phase 10\n**Agent:** Codex', '9').agents, null, 'not the next section\'s');
assert.equal(phaseLabel('68'), 'Phase 68'); assert.equal(phaseLabel('W1'), 'W1');
assert.match(buildBrief({ agent: 'codex', phase: 'W1', tier: 'standard', branch: 'codex/phasew1', pr: 1 }), /^# Dispatched task: W1 \(codex[\s\S]*only the \*\*W1\*\* section/);
assert.match(workMessage({ agent: 'codex', phase: 'W1', started: 'x' }, '**Done:** W1: scaffold the site.'), /^W1: scaffold the site\n/);
// The real plan parses: every phase in its list gets a kind.
assert.match(describeRun('69', proposeRun('design', 'standard')), /Run interactively: claude on the personal account, sonnet, effort high; not dispatched/);
const realPlan = fs.readFileSync(path.join(__dirname, 'fixtures', 'project', 'docs', 'PLAN.md'), 'utf8');
for (const [, n] of realPlan.matchAll(/^\S.*?\*\*Phase (\d+[a-z]?)\.\*\*.*\*\*Tier:\*\*/gm)) assert.ok(ROLES[phaseRole(realPlan, n).kind], `Phase ${n} has a role`);

// Every role names a tool, model and effort for each tier it can be dispatched at, and one backup that has none.
for (const [kind, role] of Object.entries(ROLES)) {
  if (role.interactive) {
    assert.deepEqual([role.agent, role.account], ['claude', 'personal'], `${kind} stays with personal Claude`);
    assert.ok(proposeRun(kind, 'high-risk').interactive);
    continue;
  }
  for (const tier of ['light', 'standard']) {
    const p = proposeRun(kind, tier);
    assert.ok(p.model && p.minutes === LIMITS[tier].minutes, `${kind} ${tier}: model and limit`);
    const b = proposeRun(kind, tier, true);
    assert.ok(p.backup && b.backup === null, `${kind}: one backup, then Dan`);
    assert.ok(b.agent !== p.agent || b.model !== p.model, `${kind}: the backup draws on another tool or pool`);
  }
}
assert.match(describeRun('74a', proposeRun('ui', 'standard')),
  /^Phase 74a: ui \(standard\)\. antigravity, gemini-pro-orchestrator, effort its own default, stopped after 90 minutes\. Backup .*: antigravity, claude-sonnet-5-5, effort medium; then Dan\.$/);
assert.match(describeRun('61', proposeRun('mechanical', 'standard')), /codex, gpt-6\.2-sol, effort medium, .*claude on the teachers account, sonnet, effort medium; then Dan\.$/);
const mb = proposeRun('mechanical', 'standard', true);
assert.deepEqual([mb.agent, mb.account, mb.usd], ['claude', 'teachers', LIMITS.standard.usd]);
assert.match(describeRun('73', proposeRun('high-risk', 'high-risk')), /Run interactively: claude on the personal account, opus, effort high; not dispatched/);

// Effort reaches each CLI in its own form.
assert.deepEqual(agentCommand({ agent: 'codex', model: 'm', effort: 'high' }).slice(-3), ['-c', 'model_reasoning_effort=high', PROMPT]);
assert.deepEqual(agentCommand({ agent: 'claude', effort: 'medium' }).slice(-3), ['--effort', 'medium', PROMPT]);
assert.deepEqual(agentCommand({ agent: 'antigravity', model: 'm', effort: 'high' }).slice(-4), ['--model', 'm', '--effort', 'high']);

// The account: a Teachers run gets its own settings folder; anything else the default, whatever this shell had.
assert.equal(runEnv({ agent: 'claude', account: 'teachers' }, { CLAUDE_CONFIG_DIR: 'x' }).CLAUDE_CONFIG_DIR, ACCOUNTS.teachers);
assert.equal(runEnv({ agent: 'claude', account: 'personal' }, { CLAUDE_CONFIG_DIR: 'x' }).CLAUDE_CONFIG_DIR, undefined);
assert.equal(runEnv({ agent: 'codex', account: 'teachers' }, {}).CLAUDE_CONFIG_DIR, undefined);
assert.equal(runEnv({ agent: 'codex' }, {}).GIT_CONFIG_PARAMETERS, GIT_QUIET);
{ // A Python worktree's .venv is active for the agent.
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-venv-'));
  assert.equal(runEnv({ agent: 'codex' }, { PATH: '/usr/bin' }, wt).VIRTUAL_ENV, undefined, 'no .venv: nothing added');
  fs.mkdirSync(path.join(wt, '.venv'));
  const env = runEnv({ agent: 'codex' }, { PATH: '/usr/bin' }, wt);
  assert.equal(env.VIRTUAL_ENV, path.join(wt, '.venv'));
  assert.equal(env.GIT_CONFIG_PARAMETERS, GIT_QUIET);
}
// It bills Teachers only when that folder is signed in to another organization than the personal one.
const authAs = (teachers, personal) => dir => dir ? teachers : personal;
assert.deepEqual(checkAccount('personal', () => { throw new Error('not asked'); }), { ok: true });
assert.match(checkAccount('teachers', authAs(null, { loggedIn: true, orgId: 'p' })).error, /not signed in/);
assert.match(checkAccount('teachers', authAs({ loggedIn: false }, { loggedIn: true, orgId: 'p' })).error, /not signed in/);
assert.match(checkAccount('teachers', authAs({ loggedIn: true, orgId: 'p' }, { loggedIn: true, orgId: 'p' })).error, /personal organization/);
assert.match(checkAccount('teachers', authAs({ loggedIn: true, orgId: 't' }, null)).error, /Cannot read the personal/);
assert.deepEqual(checkAccount('teachers', authAs({ loggedIn: true, orgId: 't', orgName: 'School' }, { loggedIn: true, orgId: 'p' })), { ok: true, orgName: 'School' });
assert.match(checkAccount('other', () => null).error, /No Claude account/);
assert.match(checkAccount('teachers', authAs({ loggedIn: true }, { loggedIn: true, orgId: 'p' })).error, /Cannot read the teachers account's organization/,
  'a missing organization is not "another" organization');

// A backup starts from the last commit, with the first run's result (or its log's end) as notes.
const takeover = buildBrief({ agent: 'claude', phase: '68', tier: 'standard', branch: 'claude/phase68-backup', pr: 3, takeover: { agent: 'codex', reason: 'timed out' } });
assert.match(takeover, /You are the backup: a first run by codex stopped \(timed out\)/);
assert.match(takeover, /uncommitted changes are not here/);
assert.match(takeover, /\.dispatch\/notes\.md/);
assert.doesNotMatch(buildBrief({ agent: 'codex', phase: '68', tier: 'standard', branch: 'b', pr: 1 }), /You are the backup/);
const first = { agent: 'codex', model: 'gpt-6.2-sol', state: 'failed', reason: 'timed out' };
assert.match(takeoverNotes(first, f => f === 'RESULT.md' ? '**Done:** step 1' : 'log'), /\(codex, gpt-6\.2-sol, timed out\)[\s\S]*Its RESULT\.md:\n\n\*\*Done:\*\* step 1/);
const longLog = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
const fromLog = takeoverNotes({ ...first, state: 'quota', reason: null }, f => f === 'log.txt' ? longLog : null);
assert.match(fromLog, /quota\)[\s\S]*no RESULT\.md[\s\S]*line 99/);
assert.doesNotMatch(fromLog, /line 39\n/, 'only the last 60 lines');
// The usage log says which kind, account and effort a run had, and whether it was a backup.
const rec = usageRecord({ agent: 'claude', tier: 'standard', model: 'sonnet', kind: 'ui', account: 'teachers', effort: 'high', backupOf: 'codex/phase74a',
  phase: '74a', state: 'done', started: '2026-12-04T05:00:00Z' }, true, '', null, null);
assert.deepEqual([rec.kind, rec.account, rec.effort, rec.backup], ['ui', 'teachers', 'high', true]);

const good = { agent: 'codex', phase: '68', topic: 'phase68', tier: 'standard' };
checkInputs(good);
checkInputs({ ...good, agent: 'claude', phase: '74b', tier: 'high-risk' });
checkInputs({ ...good, phase: 'W5b' });
assert.throws(() => checkInputs({ ...good, agent: 'gemini' }), /--agent/);
assert.throws(() => checkInputs({ ...good, phase: 'x' }), /--phase/);
assert.throws(() => checkInputs({ ...good, topic: 'Phase 68; rm' }), /--topic/);
assert.throws(() => checkInputs({ ...good, tier: 'easy' }), /--tier/);

const brief = buildBrief({ agent: 'codex', phase: '68', tier: 'standard', branch: 'codex/phase68', pr: 27, note: 'Design only.' });
assert.match(brief, /Phase 68 \(codex, tier standard\)/);
assert.doesNotMatch(brief, /update `AGENTS\.md`/, 'the brief no longer asks agents to grow AGENTS.md (Phase 78, 6)');
assert.match(brief, /Never edit `AGENTS\.md`/);
assert.match(brief, /draft PR #27 already claims it/);
assert.match(brief, /Never push, merge, tag, run `clasp`/);
assert.match(brief, /\.dispatch\/BLOCKED\.md/);
assert.match(brief, /Never delete, skip or weaken an existing test/);
assert.match(brief, /\.dispatch\/RESULT\.md/);
assert.match(brief, /Note from the dispatcher: Design only\./);
assert.doesNotMatch(buildBrief({ ...good, branch: 'b', pr: null }), /Note from|already claims|stopped after/);
assert.match(brief, /Read only the files its steps name/);
// Phase 78, 3: the brief names the files to read and the time limit.
const named = buildBrief({ ...good, branch: 'b', pr: 1, minutes: 90, read: ['tools/a.js', 'tests/a.test.js'] });
assert.match(named, /The work is in `tools\/a\.js`, `tests\/a\.test\.js`/);
assert.match(named, /Do not search the whole repository/);
assert.match(named, /stopped after 90 minutes/);
assert.match(named, /the same test fails twice/);
// #40: Codex's sandbox denies writes to the worktree's git folder, so Codex never commits; the dispatcher does.
assert.deepEqual(AGENT_COMMITS, { codex: false, claude: true, antigravity: false });
const agyBrief = buildBrief({ ...good, agent: 'antigravity', branch: 'antigravity/x', pr: 1 });
assert.match(agyBrief, /git does not work there at all/);
assert.match(agyBrief, /needs a permission ends the whole run/);
assert.match(agyBrief, /Do not commit/);
assert.match(agyBrief, /only with your file edit tools/);
assert.doesNotMatch(brief, /ends the whole run/);
assert.match(brief, /Do not commit or run any git command that writes/);
assert.match(brief, /first line is a one-line summary/);
assert.doesNotMatch(brief, /one task per commit|commit SHAs/);
const claudeBrief = buildBrief({ ...good, agent: 'claude', branch: 'claude/x', pr: 1, minutes: 90 });
assert.match(claudeBrief, /one task per commit/);
assert.match(claudeBrief, /uncommitted work lost/);
assert.doesNotMatch(claudeBrief, /Do not commit/);
const s = { agent: 'codex', model: 'gpt-x', phase: '79', started: '2026-12-04T18:55:55Z' };
assert.match(workMessage(s, '## Goal\n\nAdd the PR template and What\'s new data.\n\n## Verification\n...'), /^Phase 79: Add the PR template and What's new data\n\nDispatched run by codex \(gpt-x\)/);
assert.match(workMessage(s, '**Goal:** Phase 79 steps 1-6.\n'), /^Phase 79: steps 1-6\n/, 'no "Goal:" and no repeated phase');
assert.match(workMessage(s, '## Done\n\n**User-facing change:** none\n'), /^Phase 79: dispatched work\n/, 'an empty Done never takes the User-facing change line');
assert.match(workMessage(s, '## Done\n\nAdded the notice, e.g. after a reload. Then more.\n'), /^Phase 79: Added the notice, e\.g\. after a reload\n/, 'e.g. does not end the sentence');
// Cut at a word that fits exactly: 62 characters of room, a word ending at 62 stays.
const exact = `${'x'.repeat(57)} word more`;
assert.match(workMessage(s, `## Done\n\n${exact}\n`), /^Phase 79: x{57} word…\n/);
assert.match(workMessage(s, ''), /^Phase 79: dispatched work\n/);
// #40: the Goal overstated a partial run, so Done wins when present (heading form and inline form).
assert.match(workMessage(s, '## Goal\n\nSteps 1-6.\n\n## Done\n\nStep 1: PR template line.\n'), /^Phase 79: Step 1: PR template line\n/);
assert.match(workMessage(s, '**Goal:** Steps 1-6.\n**Done** (abc123): Step 1 only.\n'), /^Phase 79: Step 1 only\n/);
// #40: long Done lines made subjects cut mid-word; now the first sentence, cut at a word, and the whole line in the body.
const long = 'Step 5: `tools/build-site.js` passes the publishing workflow\'s page tag into the static site and the page shows a note. More text.';
const msg = workMessage(s, `## Done\n\n- **${long}**\n`);
const [subject, , bodyLine] = msg.split('\n');
assert.ok(subject.length <= 73, subject);
assert.match(subject, /^Phase 79: Step 5: tools\/build-site\.js passes .*\S…$/);
assert.equal(bodyLine, long.replace(/`/g, ''));
// The brief asks for the User-facing change line (AGENTS.md handoff format; release.js plan reads it).
assert.match(brief, /\*\*User-facing change\*\* \(one plain sentence, or "none"\)/);

const codex = agentCommand({ agent: 'codex', model: 'gpt-x' });
assert.deepEqual(codex, ['codex', 'exec', '--sandbox', 'workspace-write', '--json', '-m', 'gpt-x', PROMPT], 'no writable roots: Codex writes no git files');
const claude = agentCommand({ agent: 'claude' });
assert.deepEqual(claude.slice(0, 4), ['claude', '-p', '--permission-mode', 'acceptEdits']);
const tools = claude[claude.indexOf('--allowedTools') + 1];
assert.match(tools, /Bash\(git commit:\*\)/);
assert.deepEqual(tools.split(',').filter(t => /^(Edit|Write)\b/.test(t)), ['Edit(./**)', 'Write(./**)'], 'file tools only inside the worktree');
assert.doesNotMatch(tools, /git push|clasp|gh /, 'a headless Claude can neither push nor deploy');
// Phase 78, 3: node and npm run only named scripts (a bare one ran anything, npm run clasp included).
for (const t of tools.split(',').filter(t => /^Bash\((node|npm run)\b/.test(t))) {
  assert.match(t, /^Bash\((node tools\/[\w-]+\.js|npm run (test:\*|lint|typecheck|build:page|build:site|sync:shared))\)$/, t);
}
// The test command follows the project's package manager.
assert.ok(tools.split(',').includes('Bash(npm test)'));
const pnpmTools = agentCommand({ agent: 'claude', pm: 'pnpm' });
assert.ok(pnpmTools[pnpmTools.indexOf('--allowedTools') + 1].split(',').includes('Bash(pnpm test)'));
assert.ok(!pnpmTools[pnpmTools.indexOf('--allowedTools') + 1].split(',').includes('Bash(npm test)'));
const pnpmBrief = buildBrief({ ...good, agent: 'claude', branch: 'claude/x', pr: 1, pm: 'pnpm' });
assert.match(pnpmBrief, /`pnpm test` before each commit/);
assert.match(pnpmBrief, /to make `pnpm test` pass/);
assert.doesNotMatch(pnpmBrief, /(?<!p)npm test/);
assert.match(buildBrief({ ...good, branch: 'b', pr: 1, pm: 'yarn' }), /`yarn test` after each task/);
assert.match(brief, /`npm test` after each task/, 'npm stays the default');
assert.ok(!claude.includes('--max-budget-usd'), 'no cap unless given');
{ // A Python or Gradle project's own test tools, on top of the defaults; nothing for a Node project.
  const toolsOf = kinds => agentCommand({ agent: 'claude', kinds })[agentCommand({ agent: 'claude', kinds }).indexOf('--allowedTools') + 1].split(',');
  assert.ok(toolsOf(['python']).includes('Bash(python -m pytest:*)') && toolsOf(['python']).includes('Bash(python -m ruff check:*)'));
  assert.ok(toolsOf(['gradle']).includes('Bash(./gradlew test)') && !toolsOf(['gradle']).some(t => /gradlew:\*|gradlew [\w]+:\*/.test(t)), 'named tasks, no arguments');
  assert.deepEqual(toolsOf([]), toolsOf(undefined));
  assert.ok(!toolsOf([]).some(t => /python|gradlew/.test(t)), 'a Node project gets none');
  const { parseConfig } = require('../tools/config');
  for (const t of Object.values(KIND_TOOLS).flat()) assert.deepEqual(parseConfig(JSON.stringify({ claudeTools: [t] }), 'cfg').claudeTools, [t], `the config would accept ${t} too`);
}
const capped = agentCommand({ agent: 'claude', usd: 8 });
assert.equal(capped[capped.indexOf('--max-budget-usd') + 1], '8');
assert.ok(!agentCommand({ agent: 'codex', model: 'm', usd: 8 }).includes('--max-budget-usd'));
assert.deepEqual(Object.keys(LIMITS).sort(), ['high-risk', 'light', 'standard']);
for (const l of Object.values(LIMITS)) assert.ok(l.minutes > 0 && l.minutes <= 240 && l.usd > 0);
assert.doesNotMatch(GIT_QUIET, /KEY/, 'Codex drops variables named like keys');
const agy = agentCommand({ agent: 'antigravity' });
assert.deepEqual(agy, ['agy', '-p', PROMPT, '--mode', 'accept-edits', '--sandbox', '--settings', '.dispatch/agy-settings.json', '--output-format', 'json']);
assert.ok(!agy.includes('--dangerously-skip-permissions'));
assert.deepEqual([AGY_SETTINGS.toolPermission, AGY_SETTINGS.enableTerminalSandbox, AGY_SETTINGS.useG1Credits, AGY_SETTINGS.permissions.allow],
  ['proceed-in-sandbox', true, false, undefined], 'sandboxed, no paid credits, no allow rules');

assert.equal(quote('codex'), 'codex');
assert.equal(quote(PROMPT), `"${PROMPT}"`);
const win = launcherScript(['codex', 'exec', PROMPT], true);
assert.match(win, /^@echo off\r\n/);
assert.match(win, /call codex exec "Read \.dispatch\/brief\.md and follow it exactly\."\r\n/);
assert.match(win, /\r\n>\.dispatch\\exit\.txt echo %ERRORLEVEL%\r\n/, 'redirect first: "echo 0> f" would redirect handle 0');
assert.doesNotMatch(win, /%ERRORLEVEL%>/);
const sh = launcherScript(['agy', '-p', PROMPT], false);
assert.match(sh, /^#!\/bin\/sh\n/);
assert.match(sh, /echo \$\? > \.dispatch\/exit\.txt/);

// Models come from the tier map; an unconfirmed one stops the run instead of falling back silently.
for (const agent of Object.keys(MODELS)) assert.deepEqual(Object.keys(MODELS[agent]).sort(), ['high-risk', 'light', 'standard']);
assert.deepEqual(pickModel('claude', 'high-risk'), { model: 'opus' });
assert.deepEqual(pickModel('claude', 'standard', 'claude-x'), { model: 'claude-x' });
if (!MODELS.codex.standard) assert.match(pickModel('codex', 'standard').error, /fill MODELS/);
if (MODELS.codex.standard) assert.deepEqual(pickModel('codex', 'standard'), { model: MODELS.codex.standard });
assert.deepEqual(pickModel('codex', 'standard', 'gpt-x'), { model: 'gpt-x' });
assert.deepEqual(pickModel('antigravity', 'standard'), { model: MODELS.antigravity.standard });
assert.equal(MODEL_FLAG.antigravity, '--model');
// The tier table in docs/PLAN.md names the same tiers.
const plan = fs.readFileSync(path.join(__dirname, 'fixtures', 'project', 'docs', 'PLAN.md'), 'utf8');
for (const tier of ['Light', 'Standard', 'High-risk']) assert.match(plan, new RegExp(`^\\| \\**${tier}\\**`, 'm'), `PLAN.md tier table row ${tier}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-test-'));
try {
  assert.equal(runState(dir), null);
  const box = path.join(dir, '.dispatch');
  fs.mkdirSync(box);
  const put = (name, text) => fs.writeFileSync(path.join(box, name), text);
  put('run.json', JSON.stringify({ agent: 'codex', phase: '68', started: '2026-12-04T05:00:00Z' }));
  assert.equal(runState(dir, 1).state, 'running');
  put('exit.txt', '0\n');
  // Phase 78 Part A, 1: exit 0 alone is not done; RESULT.md and a commit with changes are both needed.
  assert.deepEqual([runState(dir, 1).state, runState(dir, 1).reason], ['failed', 'no RESULT.md']);
  put('RESULT.md', '**Goal:** ...');
  assert.deepEqual([runState(dir, 0).state, runState(dir, 0).reason], ['failed', 'no commits']);
  assert.equal(runState(dir, 1).state, 'done');
  put('exit.txt', '1\n');
  assert.deepEqual([runState(dir, 1).state, runState(dir, 1).reason], ['failed', 'exit 1']);
  put('exit.txt', 'ECHO is off.\r\n');   // what the old launcher wrote
  assert.deepEqual([runState(dir, 1).state, runState(dir, 1).exit, runState(dir, 1).reason], ['failed', null, 'no exit code']);
  put('exit.txt', '1\n');
  put('log.txt', '{"type":"result","is_error":true,"api_error":"usage_limit_reached","result":"You\'ve hit your weekly limit"}');
  assert.deepEqual([runState(dir, 0).state, runState(dir, 0).reason], ['quota', 'usage limit reached']);
  put('log.txt', '{"type":"result","is_error":true,"subtype":"error_max_budget_usd","errors":["Reached maximum budget ($8)"]}');
  assert.deepEqual([runState(dir, 1).state, runState(dir, 1).reason], ['failed', 'spend cap reached']);
  // agy's own quota stop and permission denial (their stderr lines, as seen 2026-12-04).
  put('log.txt', 'error: Individual quota reached.\r\nAGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429)","status":"RESOURCE_EXHAUSTED","error_code":429}\r\n');
  assert.equal(runState(dir, 1).state, 'quota');
  put('BLOCKED.md', 'x');
  assert.equal(runState(dir, 1).state, 'quota', 'a quota stop outranks BLOCKED.md');
  fs.rmSync(path.join(box, 'BLOCKED.md'));
  put('exit.txt', '0\n');
  put('log.txt', 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n{"status":"SUCCESS","response":""}\n');
  assert.deepEqual([runState(dir, 1).state, runState(dir, 1).reason], ['failed', 'permission denied (command), which ended the run']);
  put('BLOCKED.md', 'x');
  assert.equal(runState(dir, 1).state, 'failed', 'a denied permission outranks BLOCKED.md');
  fs.rmSync(path.join(box, 'BLOCKED.md'));
  put('log.txt', '{"type":"item.completed","text":"AGY_ERROR: {\\"status\\":\\"RESOURCE_EXHAUSTED\\"} and jetski: required the \\"command\\" permission"}\n');
  assert.equal(runState(dir, 1).state, 'done', 'another agent quoting those lines inside its JSON is not a stop');
  // Codex's own stop when its workspace has no credits left (its last log line, as seen 2026-12-04).
  put('exit.txt', '1\n');
  put('log.txt', '{"type":"error","message":"Your workspace is out of credits. Add credits to continue."}\r\n' +
    '{"type":"turn.failed","error":{"message":"Your workspace is out of credits. Add credits to continue."}}\r\n');
  assert.deepEqual([runState(dir, 1).state, runState(dir, 1).reason], ['quota', 'usage limit reached']);
  put('exit.txt', '0\n');
  put('log.txt', '{"type":"item.completed","item":{"text":"{\\"type\\":\\"turn.failed\\",\\"error\\":{\\"message\\":\\"Your workspace is out of credits.\\"}}"}}\n');
  assert.equal(runState(dir, 1).state, 'done', 'quoting that event is not a stop');
  put('exit.txt', '1\n');
  put('BLOCKED.md', 'Needs Dan.');
  assert.equal(runState(dir, 0).state, 'blocked');
  put('timedout.txt', 'x');
  assert.deepEqual([runState(dir, 1).state, runState(dir, 1).reason], ['failed', 'timed out'], 'a killed run is a failure, even with BLOCKED.md');
  put('published.txt', 'x');
  assert.equal(runState(dir, 0).state, 'published');
  fs.rmSync(path.join(box, 'published.txt'));
  put('superseded.txt', 'x');
  assert.equal(runState(dir, 0).state, 'superseded', 'a run a backup took over stops being reported as waiting');
  fs.rmSync(path.join(box, 'superseded.txt'));
  put('published.txt', 'x');
  // A run whose watchdog died stops counting as running 15 minutes after its deadline, so it cannot block the next.
  for (const f of ['exit.txt', 'published.txt', 'timedout.txt']) fs.rmSync(path.join(box, f));
  put('run.json', JSON.stringify({ agent: 'codex', phase: '68', started: '2026-12-04T05:00:00Z', deadline: '2026-12-04T06:30:00Z' }));
  assert.equal(runState(dir, 1, Date.parse('2026-12-04T06:40:00Z')).state, 'running');
  assert.deepEqual([runState(dir, 1, Date.parse('2026-12-04T06:50:00Z')).state, runState(dir, 1, Date.parse('2026-12-04T06:50:00Z')).reason],
    ['failed', 'no exit code after its time limit (watchdog gone)']);
  put('superseded.txt', 'x');
  assert.equal(runState(dir, 1, Date.parse('2026-12-04T06:50:00Z')).state, 'superseded', 'a lost-watchdog run a backup took over is not backed up again');
  fs.rmSync(path.join(box, 'superseded.txt'));
  put('run.json', '{ not json');
  assert.equal(runState(dir), null);

  // A stale index.lock goes only when no git process runs.
  put('index.lock', '');
  assert.match(clearStaleLock(box, () => true), /left .*a git process is running/);
  assert.ok(fs.existsSync(path.join(box, 'index.lock')));
  assert.match(clearStaleLock(box, () => false), /removed stale/);
  assert.ok(!fs.existsSync(path.join(box, 'index.lock')));
  assert.equal(clearStaleLock(box, () => false), 'no lock');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// The watchdog, for real (Phase 78, 3): a run that outlives its deadline is killed with every process it started,
// recorded as timed out (exit 124), and its git runs with gc off.
async function killProof() {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-kill-'));
  const box = path.join(run, '.dispatch');
  fs.mkdirSync(box);
  // slow.js starts a grandchild that records its pid and the gc setting it inherited, then both wait forever.
  fs.writeFileSync(path.join(run, 'slow.js'), `const fs = require('node:fs');
if (process.argv[2] === 'leaf') { fs.writeFileSync('leaf.txt', process.pid + ' ' + (process.env.GIT_CONFIG_PARAMETERS || '')); setInterval(() => {}, 1000); }
else { require('node:child_process').spawn(process.execPath, [__filename, 'leaf'], { stdio: 'ignore' }); setInterval(() => {}, 1000); }
`);
  const windows = process.platform === 'win32';
  fs.writeFileSync(path.join(box, windows ? 'run.cmd' : 'run.sh'), launcherScript(['node', 'slow.js'], windows), { mode: 0o755 });
  const started = Date.now();
  fs.writeFileSync(path.join(box, 'run.json'), JSON.stringify({ agent: 'codex', phase: '0', started: new Date(started).toISOString(),
    deadline: new Date(started + 4000).toISOString() }));
  const read = name => { try { return fs.readFileSync(path.join(box, name), 'utf8'); } catch { return ''; } };
  const until = async (test, what) => {
    for (const end = Date.now() + 30000; !test();) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; watch.txt: ${read('watch.txt')}`);
      await new Promise(r => setTimeout(r, 200));
    }
  };
  try {
    startWatch(run);
    await until(() => fs.existsSync(path.join(run, 'leaf.txt')) && fs.readFileSync(path.join(run, 'leaf.txt'), 'utf8').includes(' '), 'the grandchild');
    const [leafPid, gitSetting] = fs.readFileSync(path.join(run, 'leaf.txt'), 'utf8').split(/ (.*)/s);
    assert.equal(gitSetting, GIT_QUIET);
    assert.equal(runState(run, 0).state, 'running');
    await until(() => /exited/.test(read('watch.txt')), 'the watchdog to finish');
    assert.ok(Date.now() - started >= 4000, 'not killed before its deadline');
    assert.equal(read('exit.txt').trim(), '124');
    assert.deepEqual([runState(run, 0).state, runState(run, 0).reason], ['failed', 'timed out']);
    const alive = pid => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
    await until(() => !alive(leafPid), 'the grandchild to be gone');
  } finally {
    fs.rmSync(run, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// Codex's Windows sandbox refuses taskkill ("Access denied"; first real dispatch, #40), so the kill cannot be proven
// from inside a dispatched run: probe once on a throwaway process and skip the proof, saying so, when it is refused.
// On the laptop and in CI the probe passes and the proof runs.
function canKillTrees() {
  if (process.platform !== 'win32') return true;
  const probe = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const r = require('node:child_process').spawnSync('taskkill', ['/T', '/F', '/PID', String(probe.pid)], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) probe.kill();
  return r.status === 0;
}

(canKillTrees() ? killProof().then(() => 'dispatch tests: passed')
  : Promise.resolve('dispatch tests: passed (kill proof skipped: this environment may not end other processes, e.g. a Codex sandbox)'))
  .then(text => console.log(text), error => { console.error(error); process.exitCode = 1; });
