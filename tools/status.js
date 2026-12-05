// One screen of work in flight: every worktree with its branch, unpushed commits and PR, open PRs with no
// worktree here, the rule checks from AGENTS.md (a draft PR for work older than two hours, at most three
// code-writing tasks in flight, one release at a time, a clean main checkout), and the last merges to main
// (the log HANDOFF.md no longer keeps).
//   npm run status              local refs as they are
//   npm run status -- --fetch   git fetch --prune first, so "not pushed" and "ahead" are current
// Needs git; open PRs come from `gh api` (REST), and without gh the PR column says so instead of failing.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { config } = require('./config');

const MAX_IN_FLIGHT = 3;
// A worktree whose first unmerged commit is older than this needs a draft PR (Phase 78, 7: a claim is for work that
// outlasts a session; Phase 68's design sat 16 hours unclaimed and was redone, #31 -> #47).
const CLAIM_AFTER_MS = 2 * 60 * 60 * 1000;
const RECENT_MERGES = 10;
// Only code-writing work counts toward MAX_IN_FLIGHT (Phase 78, 7): a PR whose title says "(docs only)" or starts with
// "Plan:" cannot conflict with code, so it is listed but not counted.
const docsOnly = title => /\(docs only\)|^Plan:/i.test(title || '');
// The remote copy of the branch PRs merge into (`baseBranch` in agent-workflow.json).
const base = () => `origin/${config().baseBranch}`;

function parseWorktrees(porcelain) {
  const trees = [];
  let cur = null;
  for (const line of String(porcelain || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) trees.push(cur = { path: line.slice(9), head: '', branch: null, detached: false, bare: false });
    else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'detached') cur.detached = true;
    else if (line === 'bare') cur.bare = true;
  }
  return trees;
}

function parseRemote(url) {
  const m = String(url || '').trim().match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?\/?$/i);
  return m ? { owner: m[1], repo: m[2] } : null;
}

const agentOf = branch => (/^(claude|codex|antigravity)\//.exec(branch || '') || [])[1] || '';
const isRelease = branch => /\/release-v\d+/.test(branch || '');

// trees: parseWorktrees output plus, per tree, { dirty, ahead, pushed, unpushed, last, firstAt } (firstAt: the
// first unmerged commit's time in ms; unknown counts as old).
// prs: [{ number, draft, branch, title }] or null when PRs could not be read.
function buildReport(trees, prs, now = Date.now()) {
  const rows = [], warnings = [];
  const prFor = branch => (prs || []).find(p => p.branch === branch);
  const local = new Set();
  trees.forEach((t, i) => {
    if (t.bare) return;
    const main = i === 0, branch = t.branch || '(detached)';
    local.add(t.branch);
    const pr = prs ? prFor(t.branch) : undefined;
    rows.push({
      where: path.basename(t.path) + (main ? ' (main checkout)' : ''),
      branch, agent: agentOf(t.branch) || '-',
      ahead: main ? '-' : String(t.ahead ?? '?'),
      pushed: main ? '-' : t.pushed ? (t.unpushed ? `${t.unpushed} unpushed` : 'yes') : 'no',
      dirty: t.dirty ? `${t.dirty} files` : '-',
      pr: prs === null ? 'unknown' : pr ? `#${pr.number}${pr.draft ? ' draft' : ''}` : '-',
      run: t.run ? `${t.run.agent} ${t.run.state}` : '-',
      last: t.last || ''
    });
    if (main) {
      if (t.branch !== config().baseBranch) warnings.push(`Main checkout is on ${branch}, not ${config().baseBranch}: it is for releases only.`);
      if (t.dirty) warnings.push(`Main checkout has ${t.dirty} changed files: it must stay clean.`);
      return;
    }
    if (prs !== null && !pr && t.ahead > 0 && !(now - t.firstAt < CLAIM_AFTER_MS)) {
      warnings.push(`${branch} (${row(rows).where}) has ${t.ahead} commit(s) over 2 hours old and no PR: push and open a draft PR before more work.`);
    }
    if (t.run && ['done', 'blocked', 'failed', 'quota'].includes(t.run.state)) warnings.push(`${branch}: dispatched run ${t.run.state}; collect it with agent-workflow dispatch collect --topic ${path.basename(t.path).replace(/^wt-/, '')}.`);
    if (pr && t.unpushed) warnings.push(`${branch} has ${t.unpushed} unpushed commit(s): PR #${pr.number} does not show them.`);
    if (!pr && !t.ahead && !t.dirty) warnings.push(`${branch} (${row(rows).where}) has nothing beyond ${base()}: merged or never started; remove it with git worktree remove.`);
  });
  const remoteOnly = (prs || []).filter(p => !local.has(p.branch));
  const inFlight = new Set([
    ...(prs || []).filter(p => !docsOnly(p.title)).map(p => p.branch),
    ...trees.slice(1).filter(t => !t.bare && t.ahead > 0).map(t => t.branch)
  ]);
  const releases = (prs || []).filter(p => isRelease(p.branch));
  if (releases.length > 1) warnings.push(`${releases.length} release PRs are open (${releases.map(p => '#' + p.number).join(', ')}): only one release at a time.`);
  if (inFlight.size > MAX_IN_FLIGHT) warnings.push(`${inFlight.size} tasks in flight (limit ${MAX_IN_FLIGHT}): finish or park one before starting another.`);
  return { rows, remoteOnly, inFlight: inFlight.size, releases, warnings };
}
const row = rows => rows[rows.length - 1];

function table(rows, cols) {
  const width = cols.map(([key, head]) => Math.max(head.length, ...rows.map(r => String(r[key]).length)));
  const line = cells => cells.map((c, i) => String(c).padEnd(width[i])).join('  ').trimEnd();
  return [line(cols.map(c => c[1])), line(width.map(w => '-'.repeat(w))), ...rows.map(r => line(cols.map(([key]) => r[key])))].join('\n');
}

// git log --merges --first-parent --format=%cs%x09%s%x09%b: "date<TAB>Merge pull request #N from …<TAB>PR title".
function parseMerges(text) {
  return String(text || '').split(/\r?\n/).map(line => line.split('\t')).filter(f => f.length >= 2 && f[0])
    .map(([date, subject, body]) => {
      const n = /#(\d+)/.exec(subject);
      return `${date}  ${n ? '#' + n[1] + '  ' : ''}${(body || '').trim() || subject}`;
    });
}

function render(report, merges = [], extra = []) {
  const out = [table(report.rows, [['where', 'Worktree'], ['branch', 'Branch'], ['agent', 'Agent'], ['ahead', 'Ahead'],
    ['pushed', 'Pushed'], ['dirty', 'Uncommitted'], ['pr', 'PR'], ['run', 'Dispatched'], ['last', 'Last commit']])];
  if (report.remoteOnly.length) {
    out.push('', 'Open PRs with no worktree here:');
    for (const p of report.remoteOnly) out.push(`  #${p.number}${p.draft ? ' draft' : ''}  ${p.branch}  ${p.title}`);
  }
  out.push('', `In flight: ${report.inFlight} of ${MAX_IN_FLIGHT}.` +
    (report.releases.length ? ` Release in progress: ${report.releases.map(p => `#${p.number} (${agentOf(p.branch) || p.branch})`).join(', ')}.` : ' No release in progress.'));
  if (merges.length) out.push('', `Last merges to ${config().baseBranch}:`, ...merges.map(m => '  ' + m));
  const warnings = [...report.warnings, ...extra];
  out.push(...(warnings.length ? ['', 'Check:', ...warnings.map(w => '  ! ' + w)] : ['', 'All rule checks pass.']));
  return out.join('\n');
}

// Extra warnings from the project's own module (`statusChecks` in agent-workflow.json): a function receiving
// { git, base, root } and returning a list of strings. A failing check is itself a warning, never a crash.
function projectChecks(root, git) {
  const file = config().statusChecks;
  if (!file) return [];
  try {
    const fn = require(path.join(root, file));
    const out = (typeof fn === 'function' ? fn : fn.statusChecks)({ git: (...args) => git(root, ...args), base: base(), root });
    return Array.isArray(out) ? out.map(String) : [];
  } catch (e) { return [`The project's status checks (${file}) failed: ${e.message}`]; }
}

function main(argv) {
  const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true });
  const git = (cwd, ...args) => {
    const r = run('git', args, cwd);
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel');
  if (!root) throw new Error('Run this inside the repository or one of its worktrees.');
  if (argv.includes('--fetch') && git(root, 'fetch', '--prune', '--quiet', 'origin') === null) console.error('git fetch failed; showing local refs.');

  const trees = parseWorktrees(git(root, 'worktree', 'list', '--porcelain'));
  const { runState } = require('./dispatch');   // required here: dispatch.js requires this file
  for (const t of trees) {
    if (t.bare) continue;
    t.run = runState(t.path);
    const status = git(t.path, 'status', '--porcelain');
    t.dirty = status === null ? 0 : status.split('\n').filter(Boolean).length;
    if (!t.branch) continue;
    const ref = `refs/heads/${t.branch}`;
    t.ahead = Number(git(root, 'rev-list', '--count', `${base()}..${ref}`)) || 0;
    t.pushed = git(root, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${t.branch}`) !== null;
    t.unpushed = t.pushed ? Number(git(root, 'rev-list', '--count', `origin/${t.branch}..${ref}`)) || 0 : 0;
    t.last = (git(root, 'log', '-1', '--format=%cr: %s', ref) || '').slice(0, 60);
    const first = (git(root, 'log', '--reverse', '--format=%ct', `${base()}..${ref}`) || '').split('\n')[0];
    if (first) t.firstAt = Number(first) * 1000;
  }

  let prs = null;
  const remote = parseRemote(git(root, 'remote', 'get-url', 'origin'));
  if (remote) {
    const r = run('gh', ['api', `repos/${remote.owner}/${remote.repo}/pulls?state=open&per_page=100`], root);
    if (!r.error && r.status === 0) {
      try {
        prs = JSON.parse(r.stdout).map(p => ({ number: p.number, draft: !!p.draft, branch: p.head && p.head.ref, title: p.title }));
      } catch { prs = null; }
    }
  }
  if (prs === null) console.error('Could not read open PRs (is gh installed and signed in?). PR checks skipped.');
  // %b is the PR title for a GitHub merge commit; only its first line is kept (one merge per line of output).
  const merges = (git(root, 'log', '--merges', '--first-parent', `-${RECENT_MERGES}`, '--format=%cs%x09%s%x09%b%x00', base()) || '')
    .split('\0').map(m => m.trim().split('\n')[0]).filter(Boolean).join('\n');
  console.log(render(buildReport(trees, prs), parseMerges(merges), projectChecks(root, git)));
  try {
    const usage = require('./usage');
    const dir = path.resolve(root, git(root, 'rev-parse', '--git-common-dir'));
    if (usage.reviewDue(dir)) console.log('\nUsage review due: run /tune in Claude Code.');
  } catch { /* the usage log is optional */ }
  return 0;
}

// Exported before main runs: tools/dispatch.js, loaded during main, reads these.
module.exports = { MAX_IN_FLIGHT, CLAIM_AFTER_MS, parseWorktrees, parseRemote, agentOf, isRelease, buildReport, parseMerges, render, projectChecks };

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

