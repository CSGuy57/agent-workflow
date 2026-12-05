// tools/status.js: worktree parsing and the rule checks (no git or gh needed).
const assert = require('node:assert/strict');
const { CLAIM_AFTER_MS, parseWorktrees, parseRemote, agentOf, isRelease, buildReport, parseMerges, render } = require('../tools/status');

const porcelain = [
  'worktree C:/repo/missoula-robotics-sponsors', 'HEAD aaa', 'branch refs/heads/main', '',
  'worktree C:/repo/wt-phase73', 'HEAD bbb', 'branch refs/heads/claude/phase73', '',
  'worktree C:/repo/wt-phase68', 'HEAD ccc', 'branch refs/heads/codex/phase68', '',
  'worktree C:/repo/wt-old', 'HEAD ddd', 'branch refs/heads/antigravity/old', '',
  'worktree C:/repo/wt-detached', 'HEAD eee', 'detached', ''
].join('\r\n');
const trees = parseWorktrees(porcelain);
assert.equal(trees.length, 5);
assert.deepEqual(trees.map(t => t.branch), ['main', 'claude/phase73', 'codex/phase68', 'antigravity/old', null]);
assert.equal(trees[4].detached, true);

assert.deepEqual(parseRemote('https://github.com/MRT3216/missoula-robotics-sponsors.git'), { owner: 'MRT3216', repo: 'missoula-robotics-sponsors' });
assert.deepEqual(parseRemote('git@github.com:MRT3216/missoula-robotics-sponsors'), { owner: 'MRT3216', repo: 'missoula-robotics-sponsors' });
assert.equal(parseRemote('https://example.invalid/x'), null);
assert.equal(agentOf('codex/phase68'), 'codex');
assert.equal(agentOf('feature/x'), '');
assert(isRelease('claude/release-v122') && !isRelease('claude/phase73'));

const facts = [{ dirty: 0 }, { ahead: 4, pushed: true, unpushed: 1 }, { ahead: 1, pushed: false }, { ahead: 0, pushed: true }, { dirty: 0 }];
const withFacts = () => trees.map((t, i) => ({ ...t, ...facts[i] }));
const prs = [
  { number: 11, draft: true, branch: 'claude/phase73', title: 'Phase 73' },
  { number: 22, draft: false, branch: 'antigravity/phase74a', title: 'Phase 74a' }
];
const report = buildReport(withFacts(), prs);
const text = report.warnings.join('\n');
assert.match(text, /codex\/phase68 .* 1 commit\(s\) over 2 hours old and no PR/, 'a worktree with old commits and no PR is flagged');
// A claim is needed only for work that outlasts a session (Phase 78, 7): commits under two hours old are not flagged.
const now = Date.parse('2026-12-04T12:00:00Z');
const fresh = withFacts();
fresh[2] = { ...fresh[2], firstAt: now - CLAIM_AFTER_MS + 60000 };
assert.doesNotMatch(buildReport(fresh, prs, now).warnings.join('\n'), /no PR/, 'a young unclaimed worktree is not flagged');
fresh[2] = { ...fresh[2], firstAt: now - CLAIM_AFTER_MS - 60000 };
assert.match(buildReport(fresh, prs, now).warnings.join('\n'), /codex\/phase68 .* no PR/, 'past two hours it is');
assert.match(text, /claude\/phase73 has 1 unpushed commit/, 'unpushed commits on a PR branch are flagged');
assert.match(text, /antigravity\/old .* nothing beyond origin\/main/, 'a spent worktree is flagged');
assert.equal(report.inFlight, 3, 'two PRs plus the unclaimed codex worktree');
assert.deepEqual(report.remoteOnly.map(p => p.number), [22]);
assert.doesNotMatch(text, /tasks in flight/);
assert.equal(report.rows[1].pr, '#11 draft');

const busy = buildReport(withFacts(), [...prs, { number: 30, draft: true, branch: 'claude/release-v122', title: 'Release' },
  { number: 31, draft: true, branch: 'codex/release-v123', title: 'Release' }]);
assert.match(busy.warnings.join('\n'), /5 tasks in flight \(limit 3\)/);
const withDocs = buildReport(withFacts(), [...prs, { number: 32, draft: true, branch: 'claude/review', title: 'Review 2026-12 (docs only)' },
  { number: 33, draft: true, branch: 'claude/plan', title: 'Plan: Phase 90' }]);
assert.equal(withDocs.inFlight, 3, 'docs-only and plan PRs do not count toward the limit');
assert.match(busy.warnings.join('\n'), /2 release PRs are open/);

const dirtyMain = withFacts();
dirtyMain[0] = { ...dirtyMain[0], branch: 'claude/oops', dirty: 2 };
assert.match(buildReport(dirtyMain, prs).warnings.join('\n'), /Main checkout is on claude\/oops[\s\S]*2 changed files/);

const unknown = buildReport(withFacts(), null);
assert.equal(unknown.rows[1].pr, 'unknown');
assert.doesNotMatch(unknown.warnings.join('\n'), /no PR/, 'no PR checks when PRs could not be read');

const shown = render(report);
assert.match(shown, /In flight: 3 of 3\. No release in progress\./);
assert.match(shown, /Open PRs with no worktree here:\n {2}#22 {2}antigravity\/phase74a/);
console.log('status tests: passed');

// The last merges to main, the log HANDOFF.md no longer keeps (Phase 78, 7).
const merges = parseMerges('2026-12-04\tMerge pull request #50 from MRT3216/claude/agent-usage-review\tAgent usage review\n2026-12-03\tMerge branch x\t');
assert.deepEqual(merges, ['2026-12-04  #50  Agent usage review', '2026-12-03  Merge branch x']);
assert.match(render(report, merges), /Last merges to main:\n {2}2026-12-04 {2}#50 {2}Agent usage review/);

// Extra warnings from a project's own checks are listed after the tool's own.
assert.match(render(report, merges, ['Student dashboard behind by 3 commits.']), /Check:\n(?:.*\n)*? {2}! Student dashboard behind by 3 commits\./);
assert.doesNotMatch(render(report, merges, []), /dashboard/i);

// projectChecks: the project's module gets { git, base, root }; a throwing module is a warning, not a crash.
{
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { setConfig } = require('../tools/config');
  const { projectChecks } = require('../tools/status');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-status-'));
  fs.writeFileSync(path.join(dir, 'ok.js'), "module.exports = ({ git, base, root }) => [`seen ${base} ${git('x')} ${root === __dirname}`];");
  fs.writeFileSync(path.join(dir, 'bad.js'), "module.exports = () => { throw new Error('boom'); };");
  setConfig({ statusChecks: 'ok.js' });
  assert.deepEqual(projectChecks(dir, (cwd, ...a) => `${a[0]}!`), [`seen ${require('../tools/status').BASE || 'origin/main'} x! true`].map(s => s), 'checks get git, base and root');
  setConfig({ statusChecks: 'bad.js' });
  assert.match(projectChecks(dir, () => '')[0], /status checks \(bad\.js\) failed: boom/);
  setConfig({});
  assert.deepEqual(projectChecks(dir, () => ''), [], 'no hook configured: nothing');
  setConfig();
}

// A repo on master (baseBranch): the main checkout on master is fine, and spent worktrees are measured against origin/master.
{
  const { setConfig } = require('../tools/config');
  setConfig({ baseBranch: 'master' });
  const onMaster = withFacts().map((t, i) => i === 0 ? { ...t, branch: 'master' } : t);
  const w = buildReport(onMaster, prs).warnings.join('\n');
  assert.doesNotMatch(w, /Main checkout is on/, 'master is the release branch here');
  assert.match(w, /antigravity\/old .* nothing beyond origin\/master/);
  assert.match(buildReport(withFacts(), prs).warnings.join('\n'), /Main checkout is on main, not master/);
  assert.match(render(report, ['2026-12-04  #50  x']), /Last merges to master:/);
  setConfig();
}
console.log('status baseBranch tests: passed');
