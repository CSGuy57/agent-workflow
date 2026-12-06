// Usage log for dispatched runs, and the review that turns it into proposed refinements.
//   node tools/usage.js report   the summary and findings (markdown), from every logged run
//   node tools/usage.js due      says whether a review is due (exit code 0 = due, 1 = not due)
//   node tools/usage.js mark     records that a review was done (after /tune)
// /tune reads this report and tools/quality.js's together (cost and code quality). The log lives in the shared .git folder (dispatch-usage.jsonl), so every worktree adds to one file and nothing is
// committed. tools/dispatch.js collect appends one line per run; /tune (.claude/commands/tune.md) acts on the report.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { phaseLabel } = require('./plan');

const LOG = 'dispatch-usage.jsonl';
const REVIEWED = 'dispatch-usage-review.json';
const DUE_RUNS = 5;        // a review is due after this many new runs...
const DUE_DAYS = 14;       // ...or this many days with at least one new run
const MIN_GROUP = 3;       // fewest runs of one agent at one tier before a finding about them

// Token counts from an agent's output: every object under a "usage" key (Codex --json: one per turn; Claude's and
// agy's --output-format json: one in the result), summed; the largest total_cost_usd seen. Output that is not JSON adds nothing.
function extractUsage(text) {
  const total = { input: 0, cached: 0, output: 0, cost: null };
  const add = u => {
    total.input += Number(u.input_tokens) || 0;
    total.cached += (Number(u.cached_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_read_tokens) || 0);
    total.output += Number(u.output_tokens) || 0;
  };
  const walk = v => {
    if (!v || typeof v !== 'object') return;
    if (typeof v.total_cost_usd === 'number') total.cost = Math.max(total.cost || 0, v.total_cost_usd);
    for (const [k, x] of Object.entries(v)) {
      if (k === 'usage' && x && typeof x === 'object') add(x);
      else walk(x);
    }
  };
  const tryParse = s => { try { walk(JSON.parse(s)); return true; } catch { return false; } };
  const body = String(text || '').trim();
  if (!tryParse(body)) for (const line of body.split(/\r?\n/)) if (line.trim().startsWith('{')) tryParse(line.trim());
  return total;
}

const median = xs => {
  const s = xs.filter(x => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const ok = r => r.state === 'done' && r.tests === 'passed';
const tokens = r => (r.input || 0) + (r.output || 0);

function summarize(records) {
  const groups = new Map();
  for (const r of records) {
    const key = `${r.agent}|${r.tier}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups].map(([key, rs]) => {
    const [agent, tier] = key.split('|');
    const good = rs.filter(ok);
    return { agent, tier, runs: rs.length, ok: good.length, rate: good.length / rs.length,
      tokens: median(good.map(tokens)), minutes: median(rs.map(r => r.minutes)),
      cost: rs.some(r => r.cost != null) ? rs.reduce((s, r) => s + (r.cost || 0), 0) : null };
  }).sort((a, b) => a.tier.localeCompare(b.tier) || a.agent.localeCompare(b.agent));
}

// Findings are evidence for /tune, not decisions: each names the numbers behind it and a change to consider.
function findings(records) {
  const out = [];
  if (records.length < DUE_RUNS) return [`Only ${records.length} logged run(s): too few to suggest changes yet.`];
  const groups = summarize(records);
  for (const g of groups) {
    if (g.runs >= MIN_GROUP && g.rate < 0.6) {
      out.push(`**${g.agent} at ${g.tier}** finished cleanly in ${g.ok} of ${g.runs} runs. Consider: the fallback agent for ${g.tier} phases, a stronger model for this tier, or more specific phase steps (see the blocked reasons below).`);
    }
    if (g.minutes != null && g.runs >= MIN_GROUP && g.minutes > 120) {
      out.push(`**${g.agent} at ${g.tier}** takes a median ${Math.round(g.minutes)} min per run. Consider splitting phases into smaller steps, which also makes a blocked run cheaper to redo.`);
    }
  }
  for (const tier of new Set(groups.map(g => g.tier))) {
    const comparable = groups.filter(g => g.tier === tier && g.ok >= MIN_GROUP && g.tokens != null);
    if (comparable.length < 2) continue;
    const [cheap, ...rest] = comparable.sort((a, b) => a.tokens - b.tokens);
    for (const g of rest) {
      if (g.tokens > 2 * cheap.tokens && cheap.rate >= g.rate - 0.1) {
        out.push(`At **${tier}**, ${g.agent} uses a median ${Math.round(g.tokens / 1000)}k tokens per clean run against ${cheap.agent}'s ${Math.round(cheap.tokens / 1000)}k, with a similar success rate. Consider making ${cheap.agent} the primary for ${tier} phases where both fit (their quotas are separate pools, so weigh which pool is tighter).`);
      }
    }
  }
  const highRisk = records.filter(r => r.tier === 'high-risk');
  if (highRisk.length) out.push(`${highRisk.length} high-risk run(s) were dispatched; the procedure keeps high-risk work interactive. Check that this was intended.`);
  const reasons = records.filter(r => r.blocked).map(r => `- ${r.agent}, ${phaseLabel(r.phase)}: ${r.blocked}`);
  if (reasons.length) out.push(`Blocked reasons (a repeated one is a gap in the brief, the phase steps or the setup):\n${reasons.join('\n')}`);
  const failed = records.filter(r => r.state === 'failed' || (r.state === 'done' && r.tests !== 'passed'));
  if (failed.length >= 2) out.push(`${failed.length} run(s) ended without passing tests and without a BLOCKED.md (${failed.map(r => `${r.agent} ${phaseLabel(r.phase)}`).join(', ')}). Consider tightening the brief's "npm test before each commit" and "stop when the same test fails twice".`);
  return out.length ? out : ['No change suggested: every agent and tier with enough runs is finishing cleanly at a similar cost.'];
}

function report(records, since) {
  const rows = summarize(records).map(g => `| ${g.agent} | ${g.tier} | ${g.runs} | ${g.ok} | ${g.tokens == null ? '-' : Math.round(g.tokens / 1000) + 'k'} | ${g.minutes == null ? '-' : Math.round(g.minutes)} | ${g.cost == null ? '-' : '$' + g.cost.toFixed(2)} |`);
  return [`# Dispatch usage review`, '', `${records.length} logged run(s)${since ? `; last review ${since}` : ''}. Tokens are medians per clean run (input + output); Claude also reports an API-equivalent cost, which is a size signal, not a bill.`, '',
    '| Agent | Tier | Runs | Clean | Tokens | Minutes | Cost |', '|---|---|---|---|---|---|---|', ...rows, '', '## Findings', '', ...findings(records).map(f => `- ${f}`), ''].join('\n');
}

function isDue(records, reviewed, now = new Date()) {
  const last = reviewed ? new Date(reviewed) : null;
  const fresh = records.filter(r => !last || new Date(r.date) > last);
  if (fresh.length >= DUE_RUNS) return true;
  // Every two weeks once reviews have started, even with no dispatched runs: tools/quality.js also reads
  // interactive PRs, so there is something to review. Before the first review, the first logged run starts it.
  return last ? (now - last) / 86400000 >= DUE_DAYS : fresh.length > 0;
}

const gitDir = cwd => {
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error('Run this inside the repository or one of its worktrees.');
  return path.resolve(cwd, r.stdout.trim());
};
function readRecords(dir) {
  try {
    return fs.readFileSync(path.join(dir, LOG), 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
const appendRecord = (dir, record) => fs.appendFileSync(path.join(dir, LOG), JSON.stringify(record) + '\n');
function lastReview(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, REVIEWED), 'utf8')).date || null; } catch { return null; }
}
const reviewDue = dir => isDue(readRecords(dir), lastReview(dir));

function main([action]) {
  const dir = gitDir(process.cwd());
  const records = readRecords(dir);
  if (action === 'report') return console.log(report(records, lastReview(dir)));
  if (action === 'due') {
    const due = isDue(records, lastReview(dir));
    console.log(due ? 'Usage review due: run /tune.' : 'No usage review due.');
    return due ? 0 : 1;
  }
  if (action === 'mark') {
    fs.writeFileSync(path.join(dir, REVIEWED), JSON.stringify({ date: new Date().toISOString(), runs: records.length }));
    return console.log(`Review recorded (${records.length} runs).`);
  }
  throw new Error('Usage: agent-workflow usage report|due|mark');
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)) || 0; }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}

module.exports = { DUE_RUNS, DUE_DAYS, MIN_GROUP, extractUsage, summarize, findings, report, isDue, readRecords, appendRecord, reviewDue };
