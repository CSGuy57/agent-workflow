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
const { isDeepStrictEqual } = require('node:util');
const { phaseEntry, phaseLabel, TIERS } = require('./plan');

// Paths every project's owner reviews, whatever the tier: CI and deploys, releases, secrets, the settings that decide
// what agents may do (this gate's own config included), the instructions agents read (AGENTS.md says what counts as
// high-risk; a Markdown file would otherwise merge as docs only), and the Gradle wrapper, which every build runs.
const OWNER_PATHS = [
  '.github/workflows/', '.github/actions/', '.github/CODEOWNERS', 'CODEOWNERS', '.github/dependabot.yml', '**/CNAME',
  'agent-workflow.json', '.claude/', '.codex/', '.gemini/', '.mcp.json', '**/AGENTS.md', '**/CLAUDE.md', '**/GEMINI.md',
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

// An automatic pin bump: its branch, and nothing changed but package.json, a lockfile and the rules file. The caller
// also checks that package.json changed only in the agent-workflow pin (pinOnly) and the rules file only inside the
// shared block (sameOutsideBlock): the branch name alone proves nothing, since any agent can push to it.
const isBump = (branch, files, agentsFile) => branch === BUMP_BRANCH && files.length > 0 &&
  files.every(f => f === 'package.json' || LOCKFILES.test(f) || f === agentsFile);

// package.json's two versions differ in nothing but the agent-workflow pin's commit: the same source (repo and
// section), moved to another full SHA. Returns { repo, from, to } (repo: "owner/agent-workflow") or null. A pin pointed
// at another repo or a branch, or any other change, is not a bump.
const PIN_SPEC = /^(.*?([\w.-]+\/agent-workflow)(?:\.git)?#)([0-9a-f]{40})$/i;
function pinChange(baseText, headText) {
  const parse = t => { try { return JSON.parse(String(t || '').replace(/^\uFEFF/, '')); } catch { return undefined; } };
  const a = parse(baseText), b = parse(headText);
  if (!a || !b) return null;
  let change = null;
  for (const s of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const was = a[s] && a[s]['agent-workflow'], now = b[s] && b[s]['agent-workflow'];
    if (was === now) continue;
    const m1 = PIN_SPEC.exec(String(was || '')), m2 = PIN_SPEC.exec(String(now || ''));
    if (!m1 || !m2 || m1[1] !== m2[1] || change) return null;
    change = { repo: m1[2].toLowerCase(), from: m1[3].toLowerCase(), to: m2[3].toLowerCase() };
    delete a[s]['agent-workflow']; delete b[s]['agent-workflow'];
  }
  return change && isDeepStrictEqual(a, b) ? change : null;
}
const pinOnly = (baseText, headText) => !!pinChange(baseText, headText);

// A lockfile diff (git diff text) that changes only the agent-workflow entry's commit. Every removed and added line
// names the pin's repo and its old or new commit, and the removed lines, in order with the old commit swapped for the
// new one, are the added lines (an integrity hash on those lines may differ: a new commit has a new tarball). Anything
// else, such as another download host, another package or a version line, is not part of a bump and needs a review.
function lockOnlyPin(diffText, change) {
  const text = String(diffText || '');
  if (!change || /^Binary files /m.test(text)) return false;   // bun.lockb: nothing to check, so not a bump
  const all = text.split(/\r?\n/), first = all.findIndex(l => l.startsWith('@@'));
  if (first < 0) return false;
  const lines = all.slice(first).filter(l => /^[+-]/.test(l));
  const names = l => { const t = l.toLowerCase(); return t.includes(change.repo) && (t.includes(change.from) || t.includes(change.to)); };
  if (!lines.length || !lines.every(names)) return false;
  const norm = l => l.slice(1).split(change.from).join(change.to).replace(/(integrity["']?:\s*["']?)[\w+/=-]+/g, '$1*');
  const removed = lines.filter(l => l[0] === '-').map(norm), added = lines.filter(l => l[0] === '+').map(norm);
  return isDeepStrictEqual(removed, added);
}

// The rules file's two versions differ only inside the shared rules block.
const outsideBlock = t => { const n = String(t || '').replace(/\r\n/g, '\n'); const blk = rulesBlock(n); return blk ? n.replace(blk, '') : n; };
const sameOutsideBlock = (baseText, headText) => outsideBlock(baseText) === outsideBlock(headText);

// Phases whose tier the plan lowers or drops between two versions, as ["Phase 68: high-risk -> standard"]. A phase
// the head no longer mentions at all (finished and removed) does not count; a new phase has no tier to lower.
const RANK = { light: 0, standard: 1, 'high-risk': 2 };
function phaseIds(text) {
  const t = String(text || ''), ids = new Set();
  for (const m of t.matchAll(/\bPhase (\d+[a-z]?)\b/g)) ids.add(m[1]);
  for (const m of t.matchAll(/\*\*(\d+[a-z]?)\.\*\*/g)) ids.add(m[1]);
  for (const m of t.matchAll(/\*\*([A-Za-z]\d+[a-z]?)\./g)) ids.add(m[1]);
  for (const m of t.matchAll(/^#{1,6}\s+([A-Za-z]\d+[a-z]?)\./gm)) ids.add(m[1]);
  for (const m of t.matchAll(/^\s*\|[^\n]*?\b([A-Za-z]\d+[a-z]?)\b/gm)) if (!/^v\d/i.test(m[1])) ids.add(m[1]);
  return [...new Set([...ids].map(id => /^\d/.test(id) ? id : id.toUpperCase()))];
}
function loweredTiers(basePlan, headPlan) {
  const out = [];
  if (!String(headPlan || '').trim()) {
    // The plan file was deleted or moved: its tiers would vanish with it.
    if (phaseIds(basePlan).some(id => phaseEntry(basePlan, id))) out.push('the plan file was removed or moved');
    return out;
  }
  const headIds = phaseIds(headPlan);
  for (const id of phaseIds(basePlan)) {
    const before = phaseEntry(basePlan, id);
    if (!before || !headIds.includes(id)) continue;
    const after = phaseEntry(headPlan, id);
    if (!after || RANK[after.tier] < RANK[before.tier]) out.push(`${phaseLabel(id)}: ${before.tier} -> ${after ? after.tier : 'no tier'}`);
  }
  return out;
}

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
//   tiersLowered: phases whose plan tier the branch lowers; agentsFile: in a bump only its shared block may change,
//   which rulesChanged covers, so the file itself is not an owner path there.
function decide({ files, codeFiles, tier, review, reviewHighRisk, rulesChanged, ci, pr, bump, extraOwnerPaths = [], tiersLowered = [], agentsFile = 'AGENTS.md' }) {
  const owner = [], fix = [], wait = [];
  if (tier === 'high-risk') owner.push('the work is high-risk');
  if (reviewHighRisk) owner.push('it was reviewed as high-risk');
  const touched = ownerFiles(bump ? files.filter(f => f !== agentsFile) : files, extraOwnerPaths);
  if (touched.length) owner.push(`it changes files the owner reviews: ${touched.join(', ')}`);
  if (rulesChanged) owner.push('it changes the shared rules block');
  if (tiersLowered.length) owner.push(`it lowers a phase's tier in the plan: ${tiersLowered.join(', ')}`);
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

// The tier: --tier, else --phase from the base branch's plan (a branch cannot lower its own tier), else the dispatched
// run in this worktree (when it is the PR's branch), else null (treated as standard: the owner paths and the review
// still catch risky changes).
function tierOf(o, top, ownBranch, basePlan) {
  if (o.tier) return o.tier;
  if (o.phase) {
    const plan = basePlan || '';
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
    // --no-renames: a renamed file is listed under its old name too, so moving a workflow or a settings file away
    // still shows the path the owner reviews.
    const files = git('diff', '--name-only', '--no-renames', `${baseSha}...${head}`).stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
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
    const at = (ref, f) => { const r = git('show', `${ref}:${f}`); return r.status === 0 ? r.stdout : ''; };
    // What the branch changed is compared with where it started (the merge base, as the file list is); the tier comes
    // from the base branch as it is now.
    const mb = git('merge-base', baseSha, head).stdout.trim() || baseSha;
    const basePlan = at(baseSha, cfg.planFile);
    const tier = tierOf(o, root, !pr || pr.head.ref === branchNow, basePlan);
    const tiersLowered = files.includes(cfg.planFile) ? loweredTiers(at(mb, cfg.planFile), at(head, cfg.planFile)) : [];
    // A bump moves the pin (package.json, nothing else there), its lockfile entry (nothing else there) and the
    // rules file's shared block (nothing outside it).
    const change = files.includes('package.json') ? pinChange(at(mb, 'package.json'), at(head, 'package.json')) : null;
    const bump = isBump(pr ? pr.head.ref : branchNow, files, cfg.agentsFile) && !!change &&
      files.filter(f => LOCKFILES.test(f)).every(f => lockOnlyPin(git('diff', '--no-renames', `${baseSha}...${head}`, '--', f).stdout, change)) &&
      (!files.includes(cfg.agentsFile) || sameOutsideBlock(show(mb), show(head)));
    const result = decide({ files, codeFiles, tier, review, reviewHighRisk: !!(record && record.highRisk), rulesChanged, ci, pr: !!pr, bump,
      extraOwnerPaths: cfg.ownerReviewPaths, tiersLowered, agentsFile: cfg.agentsFile });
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
module.exports = { OWNER_PATHS, BUMP_BRANCH, REVIEW_RECORD, EXIT, rulesBlock, ownerFiles, isBump, pinOnly, pinChange, lockOnlyPin, sameOutsideBlock, loweredTiers, ciState, decide, main };
