// How good each agent's work turned out, from every merged PR (interactive or dispatched): the branch prefix names
// the agent, the PR title's "Phase N" finds its tier in docs/PLAN.md.
//   node tools/quality.js report   refresh recent PRs from GitHub, then the summary and findings (markdown)
// Per PR: CI failures among its commits, review comments (local reviews posted with --post, Copilot, Dan), and
// follow-up fixes or reverts on main within 30 days of the merge that name the PR (#N) or its title. Dispatched runs
// add their tokens from tools/usage.js, so cost and quality are read together. Cache: .git/pr-outcomes.json.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { agentOf, parseRemote } = require('./status');
const usage = require('./usage');
const { config } = require('./config');
const { phaseEntry } = require('./plan');

const WINDOW_DAYS = 30;      // follow-up fixes and reverts count this long after a merge
const LOOKBACK_DAYS = 120;   // PRs merged longer ago than this are left out of the report
const MIN_PRS = 3;           // fewest merged PRs of one agent at one tier before a finding about them
const CACHE = 'pr-outcomes.json';

// "Phase 68 …", or a dispatched lettered phase's title, which starts with its name ("W1 (codex)").
const phaseOf = title => { const m = /\bPhase (\d+[a-z]?)\b/i.exec(title || '') || /^([A-Za-z]\d+[a-z]?) \((?:codex|claude|antigravity)\b/.exec(title || ''); return m ? m[1] : null; };

// The tier the plan gives a phase, in any format tools/plan.js reads (a phase-list line with **Tier:**, a Tier line
// under its heading, or a run-order table row), or 'unknown'.
function tierOf(phase, plan) {
  const entry = phaseEntry(plan, phase);
  return entry ? entry.tier : 'unknown';
}

// One PR's outcome from what GitHub and git say about it.
function outcome({ pr, commits, failedShas, comments, mainLog, now = new Date() }) {
  const merged = new Date(pr.merged_at);
  const until = new Date(merged.getTime() + WINDOW_DAYS * 86400000);
  const ref = new RegExp(`#${pr.number}\\b`);
  const later = mainLog.filter(c => new Date(c.date) > merged && new Date(c.date) <= until && c.sha !== pr.merge_commit_sha &&
    !/^Merge pull request #/.test(c.subject));
  const reverts = later.filter(c => /^Revert\b/i.test(c.subject) && (ref.test(c.subject + c.body) || c.subject.includes(pr.title)));
  const fixes = later.filter(c => !reverts.includes(c) && ref.test(c.subject + '\n' + c.body));
  return { number: pr.number, title: pr.title, branch: pr.head.ref, agent: agentOf(pr.head.ref), mergedAt: pr.merged_at,
    commits: commits.length, ciFailures: commits.filter(c => failedShas.includes(c.sha)).length, comments,
    followUps: fixes.length, reverted: reverts.length > 0, final: now > until };
}

const mean = xs => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;

function summarizeQuality(outcomes, tokensByPr = {}) {
  const groups = new Map();
  for (const o of outcomes) {
    const key = `${o.agent}|${o.tier}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(o);
  }
  return [...groups].map(([key, os]) => {
    const [agent, tier] = key.split('|');
    const good = os.filter(o => !o.followUps && !o.reverted);
    const costed = good.filter(o => tokensByPr[o.number] != null);
    return { agent, tier, prs: os.length, clean: good.length, ciFailures: mean(os.map(o => o.ciFailures)),
      comments: mean(os.map(o => o.comments)), followUps: os.reduce((s, o) => s + o.followUps, 0),
      reverts: os.filter(o => o.reverted).length,
      tokensPerClean: costed.length ? mean(costed.map(o => tokensByPr[o.number])) : null };
  }).sort((a, b) => a.tier.localeCompare(b.tier) || a.agent.localeCompare(b.agent));
}

function qualityFindings(outcomes, tokensByPr = {}) {
  if (outcomes.length < MIN_PRS) return [`Only ${outcomes.length} merged agent PR(s) in the window: too few to judge quality yet.`];
  const groups = summarizeQuality(outcomes, tokensByPr);
  const out = [];
  for (const g of groups.filter(g => g.prs >= MIN_PRS)) {
    if (g.followUps / g.prs >= 0.5 || g.reverts) {
      out.push(`**${g.agent} at ${g.tier}**: ${g.prs - g.clean} of ${g.prs} merged PRs needed a follow-up fix or revert. Consider the next tier's model for this work, a Copilot review on these PRs, or more test steps in their phases.`);
    }
    if (g.ciFailures >= 1) {
      out.push(`**${g.agent} at ${g.tier}** averages ${g.ciFailures.toFixed(1)} commit(s) per PR that fail CI. Consider requiring the full \`npm test\` (and \`npm run test:smoke\` for page work) before every commit in its brief or instructions.`);
    }
    if (g.comments >= 6) {
      out.push(`**${g.agent} at ${g.tier}** draws ${g.comments.toFixed(1)} review comments per PR. Read a few: repeated themes belong in \`${config().agentsFile}\` rules or the phase steps, so the agent gets them right first time.`);
    }
  }
  for (const tier of new Set(groups.map(g => g.tier))) {
    const comparable = groups.filter(g => g.tier === tier && g.prs >= MIN_PRS);
    if (comparable.length < 2) continue;
    const rate = g => g.clean / g.prs;
    const [best, ...rest] = comparable.sort((a, b) => rate(b) - rate(a));
    for (const g of rest) {
      if (rate(best) - rate(g) >= 0.25) {
        out.push(`At **${tier}**, ${best.agent}'s merged PRs stay clean ${Math.round(rate(best) * 100)}% of the time against ${g.agent}'s ${Math.round(rate(g) * 100)}%. Consider ${best.agent} as primary for ${tier} phases (check the token cost column first).`);
      }
    }
  }
  const pending = outcomes.filter(o => !o.final).length;
  if (pending) out.push(`${pending} PR(s) merged under ${WINDOW_DAYS} days ago: their follow-up counts can still grow.`);
  return out.length ? out : ['No change suggested: merged work from each agent is holding up after merge.'];
}

function qualityReport(outcomes, tokensByPr = {}) {
  const k = n => n == null ? '-' : Math.round(n / 1000) + 'k';
  const f = n => n == null ? '-' : n.toFixed(1);
  const rows = summarizeQuality(outcomes, tokensByPr).map(g =>
    `| ${g.agent} | ${g.tier} | ${g.prs} | ${g.clean} | ${f(g.ciFailures)} | ${f(g.comments)} | ${g.followUps} | ${g.reverts} | ${k(g.tokensPerClean)} |`);
  return ['# Code quality by agent', '', `${outcomes.length} agent PR(s) merged in the last ${LOOKBACK_DAYS} days. Clean = no follow-up fix or revert within ${WINDOW_DAYS} days. Tokens per clean PR are known for dispatched runs only.`, '',
    '| Agent | Tier | Merged PRs | Clean | CI-failing commits / PR | Review comments / PR | Follow-up fixes | Reverts | Tokens / clean PR |',
    '|---|---|---|---|---|---|---|---|---|', ...rows, '', '## Findings', '', ...qualityFindings(outcomes, tokensByPr).map(x => `- ${x}`), ''].join('\n');
}

function main([action]) {
  if (action !== 'report') throw new Error('Usage: agent-workflow quality report');
  const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const git = (cwd, ...args) => {
    const r = run('git', args, cwd);
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || '').trim()}`);
    return r.stdout;
  };
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel').trim();
  const gitDir = path.resolve(root, git(root, 'rev-parse', '--git-common-dir').trim());
  const remote = parseRemote(git(root, 'remote', 'get-url', 'origin'));
  const api = url => {
    const r = run('gh', ['api', url], root);
    if (r.error || r.status !== 0) throw new Error(`gh api ${url}: ${(r.stderr || r.error || '').toString().trim()}`);
    return JSON.parse(r.stdout);
  };
  const repo = `repos/${remote.owner}/${remote.repo}`;
  run('git', ['fetch', '--quiet', 'origin', config().baseBranch], root);
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86400000);
  const mainLog = git(root, 'log', `origin/${config().baseBranch}`, `--since=${since.toISOString()}`, '--format=%H%x1f%cI%x1f%s%x1f%b%x1e')
    .split('\x1e').map(s => s.trim()).filter(Boolean).map(s => { const [sha, date, subject, body] = s.split('\x1f'); return { sha, date, subject, body: body || '' }; });
  const plan = fs.readFileSync(path.join(root, config().planFile), 'utf8');
  const cacheFile = path.join(gitDir, CACHE);
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { cache = {}; }

  const prs = api(`${repo}/pulls?state=closed&per_page=100&sort=updated&direction=desc`)
    .filter(p => p.merged_at && new Date(p.merged_at) > since && agentOf(p.head && p.head.ref));
  const outcomes = [];
  for (const pr of prs) {
    let o = cache[pr.number];
    if (!o || !o.final) {
      const commits = api(`${repo}/pulls/${pr.number}/commits?per_page=100`);
      const failedShas = commits.filter(c => (api(`${repo}/commits/${c.sha}/check-runs?per_page=100`).check_runs || [])
        .some(r => ['failure', 'timed_out'].includes(r.conclusion))).map(c => c.sha);
      const comments = api(`${repo}/pulls/${pr.number}/comments?per_page=100`).length +
        api(`${repo}/issues/${pr.number}/comments?per_page=100`).length;
      o = cache[pr.number] = outcome({ pr, commits, failedShas, comments, mainLog });
    }
    outcomes.push({ ...o, tier: tierOf(phaseOf(o.title), plan) });
  }
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  const tokensByPr = {};
  for (const r of usage.readRecords(gitDir)) if (r.pr && r.state === 'done') tokensByPr[r.pr] = (r.input || 0) + (r.output || 0);
  console.log(qualityReport(outcomes, tokensByPr));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { WINDOW_DAYS, MIN_PRS, phaseOf, tierOf, outcome, summarizeQuality, qualityFindings, qualityReport };
