// tools/quality.js: tiers from PLAN.md, one PR's outcome, and the findings (no git or gh).
const assert = require('node:assert/strict');
const { phaseOf, tierOf, outcome, summarizeQuality, qualityFindings, qualityReport } = require('../tools/quality');

assert.equal(phaseOf('Phase 74a: midnight-slate dark mode'), '74a');
assert.equal(phaseOf('Release v122: Phase 61'), '61');
assert.equal(phaseOf('Workflow tuning'), null);
const plan = '3. [ ] **Phase 73.** Split one donation. **Agent:** Claude / Codex. **Tier:** high-risk.\n' +
  '- [ ] **67.** Measure five journeys. **Agent:** Codex / Claude. **Tier:** standard. Local preview';
assert.equal(tierOf('73', plan), 'high-risk');
assert.equal(tierOf('67', plan), 'standard');
assert.equal(tierOf('99', plan), 'unknown');
assert.equal(tierOf(null, plan), 'unknown');
// A run-order table naming the Claude model (tools/plan.js).
const table = '| 1 | Phase 18: clear practice checkouts | Opus | GPT-6.2-Astra | x |\n| 4 | Phase 16: in-service date | Haiku | GPT-6-Luna | x |';
assert.equal(tierOf('18', table), 'high-risk');
assert.equal(tierOf('16', table), 'light');
assert.equal(tierOf('1', table), 'unknown');

const pr = { number: 40, title: 'Phase 73: split credit', head: { ref: 'codex/phase73' }, merged_at: '2026-12-01T00:00:00Z', merge_commit_sha: 'm40' };
const commits = [{ sha: 'a' }, { sha: 'b' }, { sha: 'c' }];
const mainLog = [
  { sha: 'm40', date: '2026-12-01T00:00:00Z', subject: 'Merge pull request #40 from x', body: '' },
  { sha: 'f1', date: '2026-12-03T00:00:00Z', subject: 'Fix split rounding from #40', body: '' },
  { sha: 'f2', date: '2026-12-05T00:00:00Z', subject: 'Phase 64 step 1', body: 'Unrelated; mentions #400 only' },
  { sha: 'f3', date: '2027-01-20T00:00:00Z', subject: 'Fix again for #40', body: '' },
  { sha: 'r1', date: '2026-12-06T00:00:00Z', subject: 'Revert "Phase 73: split credit"', body: '' }
];
const o = outcome({ pr, commits, failedShas: ['b'], comments: 4, mainLog, now: new Date('2026-12-10T00:00:00Z') });
assert.equal(o.agent, 'codex');
assert.equal(o.ciFailures, 1);
assert.equal(o.followUps, 1, 'one fix inside the 30-day window; #400 and the merge commit do not count');
assert.equal(o.reverted, true);
assert.equal(o.final, false);
assert.equal(outcome({ pr, commits, failedShas: [], comments: 0, mainLog: [], now: new Date('2027-02-01T00:00:00Z') }).final, true);

const mk = (agent, tier, n, extra = {}) => Array.from({ length: n }, (_, i) =>
  ({ number: 100 + i + agent.length * 10, agent, tier, ciFailures: 0, comments: 1, followUps: 0, reverted: false, final: true, ...extra }));
assert.match(qualityFindings(mk('codex', 'standard', 2))[0], /too few/);
const outcomes = [...mk('codex', 'standard', 4), ...mk('claude', 'standard', 4, { followUps: 1, ciFailures: 2, comments: 7 })];
const groups = summarizeQuality(outcomes, { 120: 50000 });
assert.deepEqual(groups.map(g => `${g.agent}:${g.prs}:${g.clean}`), ['claude:4:0', 'codex:4:4']);
const found = qualityFindings(outcomes).join('\n');
assert.match(found, /claude at standard\*\*: 4 of 4 merged PRs needed a follow-up/);
assert.match(found, /averages 2\.0 commit\(s\) per PR that fail CI/);
assert.match(found, /7\.0 review comments per PR/);
assert.match(found, /codex's merged PRs stay clean 100% .* claude's 0%/);
assert.match(qualityFindings(mk('codex', 'standard', 4))[0], /No change suggested/);
assert.match(qualityReport(outcomes, { 150: 50000 }), /\| codex \| standard \| 4 \| 4 \| 0\.0 \| 1\.0 \| 0 \| 0 \| 50k \|/);
// A dispatched lettered phase's PR title starts with its name.
assert.equal(phaseOf('W1 (codex)'), 'W1');
assert.equal(phaseOf('Phase 74a (codex, backup)'), '74a');
assert.equal(phaseOf('Fix the website'), null);
assert.equal(phaseOf('V2 page polish'), null, 'only the dispatched title shape');
console.log('quality tests: passed');
