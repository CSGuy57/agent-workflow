// agent-workflow gate [--pr N] [--tier light|standard|high-risk | --phase N] [--review clear|blocking] [--merge] [--json]
// Decides whether a pull request may be merged by the agent that wrote it, or must stop for the owner (the shared
// rules block, Merging). It reads the diff, not only the tier, so a routine-looking task that touches a deploy, a
// secret or the rules still stops:
//   owner   a high-risk tier or review; a changed path the owner always reviews (OWNER_PATHS below, plus the project's
//           ownerReviewPaths); or a change to the shared rules block. The agent asks the owner and merges only after
//           their yes.
//   fix     the review found something blocking, or CI failed. The agent fixes it, pushes, and runs the gate again.
//   wait    CI is still running, no review has been recorded for this commit, the PR is a draft that could not be
//           marked ready, or there is no PR yet.
//   merge   light or standard work, CI green (or no CI configured), the review clear (or not needed: docs only, or an
//           automatic agent-workflow bump PR with the rules block unchanged). With --merge the gate marks the PR ready
//           and merges exactly the commit it checked.
// Exit status: 0 merge (or merged), 3 owner, 4 fix, 5 wait, 1 error, 2 usage.
// The rules it applies come from the base branch, as the reviewer's do: a branch cannot loosen its own gate.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { spawnSync } = require('node:child_process');
const { config, setConfig, parseConfig, matchesAny } = require('./config');
const { BEGIN, END } = require('./rules');
const { phaseEntry, phaseLabel, TIERS } = require('./plan');

// Paths every project's owner reviews, whatever the tier: CI and deploys, releases, secrets, and the settings that
// decide what agents may do (this gate's own config included), and the Gradle wrapper, which every build runs.
const OWNER_PATHS = [
  '.github/workflows/', '.github/actions/', '.github/CODEOWNERS', 'CODEOWNERS', '.github/dependabot.yml', '**/CNAME',
  'agent-workflow.json', '.claude/settings.json', '.claude/settings.local.json', '.codex/', '.gemini/settings.json',
  '**/.env', '**/.env.*', '.npmrc', '**/*.pem', '**/gradle/wrapper/**', '**/gradlew', '**/gradlew.bat'
];
const BUMP_BRANCH = 'agent-workflow/bump';
const LOCKFILES = /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;
const EXIT = { merge: 0, owner: 3, fix: 4, wait: 5 };
const REVIEW_RECORD = 'agent-workflow-review.json';   // in the worktree's git dir; written by `agent-workflow review`

// The shared rules block in a rules file's text ('' when the file or block is absent).
function rulesBlock(text) {
  const t = String(text || '').replace(/\r\n/g, '\n');
  const b = t.indexOf(BEGIN), e = t.indexOf(END);
  return b >= 0 && e > b ? t.slice(b, e + END.length) : '';
}

// The changed paths the owner reviews: the built-in list plus the project's ownerReviewPaths.
const ownerFiles = (files, extra = []) => files.filter(f => matchesAny([...OWNER_PATHS, ...extra], f));

// An automatic pin bump: its branch, and nothing changed but package.json, a lockfile and the rules file.
const isBump = (branch, files, agentsFile) => branch === BUMP_BRANCH && files.length > 0 &&
  files.every(f => f === 'package.json' || LOCKFILES.test(f) || f === agentsFile);

// CI for one commit, from its check runs and combined status: pass, fail, pending, or none (no checks at all; with
// workflows in the repo that means they have not started yet, so pending).
function ciState(checkRuns, statuses, hasWorkflows) {
  const runs = checkRuns || [], st = statuses || [];
  if (!runs.length && !st.length) return hasWorkflows ? 'pending' : 'none';
  const bad = ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'];
  if (runs.some(r => r.status === 'completed' && bad.includes(r.conclusion)) || st.some(s => ['failure', 'error'].includes(s.state))) return 'fail';
  if (runs.some(r => r.status !== 'completed') || st.some(s => s.state === 'pending')) return 'pending';
  return 'pass';
}

// The decision for the facts gathered by main (all plain data, so it is tested without git or GitHub).
//   files: changed paths; codeFiles: those the reviewer reads as code; tier: light|standard|high-risk|null;
//   review: clear|blocking|null; rulesChanged; ci: pass|fail|pending|none|null (null: no PR); draft; bump.
function decide({ files, codeFiles, tier, review, reviewHighRisk, rulesChanged, ci, pr, bump, extraOwnerPaths = [] }) {
  const owner = [], fix = [], wait = [];
  if (tier === 'high-risk') owner.push('the work is high-risk');
  if (reviewHighRisk) owner.push('it was reviewed as high-risk');
  const touched = ownerFiles(files, extraOwnerPaths);
  if (touched.length) owner.push(`it changes files the owner reviews: ${touched.join(', ')}`);
  if (rulesChanged) owner.push('it changes the shared rules block');
  const needsReview = codeFiles.length > 0 && !bump;
  if (needsReview && review === 'blocking') fix.push('the review found something blocking');
  if (needsReview && !review) wait.push('no review is recorded for this commit');
  if (ci === 'fail') fix.push('CI failed');
  if (ci === 'pending') wait.push('CI is still running');
  if (!pr) wait.push('there is no pull request yet');
  const decision = owner.length ? 'owner' : fix.length ? 'fix' : wait.length ? 'wait' : 'merge';
  return { decision, reasons: [...owner, ...fix, ...wait], needsReview };
}

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
const git = (...args) => run('git', args);
const gh = (...args) => run('gh', args);
const ghJson = (...args) => { const r = gh('api', ...args); if (r.status !== 0) throw new Error(`gh api ${args[0]}: ${(r.stderr || r.stdout).trim()}`); return JSON.parse(r.stdout || 'null'); };

function remote() {
  const url = git('remote', 'get-url', 'origin').stdout || '';
  const m = url.trim().match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

// The tier: --tier, else --phase from the plan, else the dispatched run in this worktree (when it is the PR's branch),
// else null (treated as standard: the owner paths and the review still catch risky changes).
function tierOf(o, top, ownBranch) {
  if (o.tier) return o.tier;
  if (o.phase) {
    let plan = '';
    try { plan = fs.readFileSync(path.join(top, config().planFile), 'utf8'); } catch { /* no plan */ }
    const entry = phaseEntry(plan, o.phase);
    if (!entry) throw new Error(`${phaseLabel(o.phase)} has no tier in ${config().planFile}; pass --tier.`);
    return entry.tier;
  }
  if (!ownBranch) return null;
  try { return JSON.parse(fs.readFileSync(path.join(top, '.dispatch', 'run.json'), 'utf8')).tier || null; } catch { return null; }
}

function readReview(head) {
  const p = git('rev-parse', '--git-path', REVIEW_RECORD).stdout.trim();
  try {
    const r = JSON.parse(fs.readFileSync(path.resolve(p), 'utf8'));
    return r.head === head ? r : null;
  } catch { return null; }
}

function main(argv) {
  let o;
  try {
    o = parseArgs({ args: argv.filter(a => a !== '--'), options: {
      pr: { type: 'string' }, tier: { type: 'string' }, phase: { type: 'string' }, review: { type: 'string' },
      merge: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
    } }).values;
    if (o.help) { console.log('Usage: agent-workflow gate [--pr N] [--tier light|standard|high-risk | --phase N] [--review clear|blocking] [--merge] [--json]'); return 0; }
    if (o.pr && !/^\d+$/.test(o.pr)) throw new Error('--pr must be a pull request number.');
    if (o.tier && !TIERS.includes(o.tier)) throw new Error(`--tier must be one of ${TIERS.join(', ')}.`);
    if (o.review && !['clear', 'blocking'].includes(o.review)) throw new Error('--review must be clear or blocking.');
  } catch (e) { console.error(e.message); return 2; }

  const top = git('rev-parse', '--show-toplevel');
  if (top.status !== 0) { console.error('Not inside a git repository.'); return 1; }
  const root = top.stdout.trim();
  try {
    const repo = remote();
    const branchNow = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    // The pull request: the one named, else the open one for this branch.
    let pr = null;
    if (repo && o.pr) pr = ghJson(`repos/${repo}/pulls/${o.pr}`);
    else if (repo) pr = (ghJson(`repos/${repo}/pulls?state=open&head=${repo.split('/')[0]}:${branchNow}`) || [])[0] || null;
    const baseName = pr ? pr.base.ref : config().baseBranch;
    if (git('fetch', '-q', 'origin', baseName).status !== 0) throw new Error(`could not fetch origin/${baseName}.`);
    const base = 'FETCH_HEAD';
    const baseSha = git('rev-parse', base).stdout.trim();
    let head = git('rev-parse', 'HEAD').stdout.trim();
    if (pr && o.pr) {
      if (git('fetch', '-q', 'origin', `pull/${pr.number}/head`).status !== 0) throw new Error(`could not fetch pull request ${pr.number}.`);
      head = git('rev-parse', 'FETCH_HEAD').stdout.trim();
    }
    if (pr && pr.head.sha !== head) throw new Error(`this checkout is at ${head.slice(0, 7)} but PR #${pr.number} is at ${pr.head.sha.slice(0, 7)}: push or pull first.`);

    // The rules come from the base branch, not the branch under review.
    const baseCfg = git('show', `${baseSha}:agent-workflow.json`);
    setConfig(baseCfg.status === 0 ? parseConfig(baseCfg.stdout, `${baseName}:agent-workflow.json`) : {});
    const cfg = config();
    const files = git('diff', '--name-only', `${baseSha}...${head}`).stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const { classifyFiles } = require('./review-diff');
    const { codeFiles } = classifyFiles(files);
    const show = ref => { const r = git('show', `${ref}:${cfg.agentsFile}`); return r.status === 0 ? r.stdout : ''; };
    const rulesChanged = rulesBlock(show(baseSha)) !== rulesBlock(show(head));
    const record = readReview(head);
    const review = o.review || (record && record.verdict !== 'unknown' ? record.verdict : null) || (record ? 'blocking' : null);
    let ci = null;
    if (pr) {
      const runs = ghJson(`repos/${repo}/commits/${head}/check-runs?per_page=100`).check_runs;
      const statuses = ghJson(`repos/${repo}/commits/${head}/status`).statuses;
      const hasWorkflows = git('ls-tree', '--name-only', head, '.github/workflows/').stdout.trim() !== '';
      ci = ciState(runs, statuses, hasWorkflows);
    }
    const tier = tierOf(o, root, !pr || pr.head.ref === branchNow);
    const bump = isBump(pr ? pr.head.ref : branchNow, files, cfg.agentsFile);
    const result = decide({ files, codeFiles, tier, review, reviewHighRisk: !!(record && record.highRisk), rulesChanged, ci, pr: !!pr, bump,
      extraOwnerPaths: cfg.ownerReviewPaths });
    let merged = null;
    if (o.merge && result.decision === 'merge') {
      if (pr.draft) {
        const ready = gh('pr', 'ready', String(pr.number), '--repo', repo);
        if (ready.status !== 0) { result.decision = 'wait'; result.reasons.push('the PR is a draft and could not be marked ready here: mark it ready, then run the gate again'); }
      }
      if (result.decision === 'merge') {
        merged = ghJson('-X', 'PUT', `repos/${repo}/pulls/${pr.number}/merge`, '-f', `sha=${head}`, '-f', 'merge_method=merge');
      }
    }
    const out = { pr: pr ? pr.number : null, head, tier: tier || 'standard (not named)', review: review || (result.needsReview ? 'none' : 'not needed'),
      ci: ci || 'no PR', bump, ...result, merged: !!(merged && merged.merged) };
    if (o.json) console.log(JSON.stringify(out, null, 2));
    else {
      const what = { merge: out.merged ? `merged PR #${out.pr}` : 'ready to merge', owner: `needs ${cfg.owner}'s review`, fix: 'needs a fix first', wait: 'not ready yet' }[out.decision];
      console.log(`${pr ? `PR #${pr.number}` : branchNow} (${head.slice(0, 7)}): ${what}.`);
      console.log(`  tier ${out.tier}; review ${out.review}; CI ${out.ci}${bump ? '; automatic agent-workflow bump' : ''}.`);
      for (const r of out.reasons) console.log(`  - ${r}`);
    }
    return EXIT[out.decision];
  } catch (e) {
    console.error(`gate: ${e.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { OWNER_PATHS, BUMP_BRANCH, REVIEW_RECORD, EXIT, rulesBlock, ownerFiles, isBump, ciState, decide, main };
