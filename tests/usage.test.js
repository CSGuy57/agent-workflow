// tools/usage.js and the usage record tools/dispatch.js writes (no git or agents).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DUE_RUNS, extractUsage, summarize, findings, report, isDue, readRecords, appendRecord } = require('../tools/usage');
const { usageRecord } = require('../tools/dispatch');

// Codex --json: one usage object per turn, summed; other lines ignored.
const codexLog = [
  'starting', '{"type":"thread.started"}',
  '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":200}}',
  '{"type":"turn.completed","usage":{"input_tokens":3000,"cached_input_tokens":0,"output_tokens":800}}'
].join('\n');
assert.deepEqual(extractUsage(codexLog), { input: 4000, cached: 400, output: 1000, cost: null });
// Claude --output-format json: one result; modelUsage (camelCase) is not counted twice.
const claudeLog = JSON.stringify({ type: 'result', total_cost_usd: 1.25,
  usage: { input_tokens: 5000, cache_read_input_tokens: 2000, output_tokens: 700 }, modelUsage: { opus: { inputTokens: 5000 } } });
assert.deepEqual(extractUsage(claudeLog), { input: 5000, cached: 2000, output: 700, cost: 1.25 });
assert.deepEqual(extractUsage('plain text'), { input: 0, cached: 0, output: 0, cost: null });
assert.deepEqual(extractUsage('jetski: a notice\n{"status":"SUCCESS","usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":5,"cache_read_tokens":70,"total_tokens":120}}'),
  { input: 100, cached: 70, output: 20, cost: null }, "agy's result line");

// The record dispatch.js logs for a run.
const started = '2026-12-05T10:00:00.000Z';
const rec = usageRecord({ agent: 'codex', tier: 'standard', model: 'gpt-x', phase: '68', state: 'blocked', started }, false, codexLog,
  new Date('2026-12-05T10:45:00.000Z'), '# Blocked\n\n> Needs Dan: which recognition levels exist?\n');
assert.equal(rec.minutes, 45);
assert.equal(rec.input, 4000);
assert.equal(rec.tests, 'failed');
assert.equal(rec.blocked, 'Needs Dan: which recognition levels exist?');

const run = (agent, tier, state, tests, input, minutes, extra = {}) =>
  ({ date: '2026-12-05T10:00:00.000Z', agent, tier, phase: '1', state, tests, input, output: 0, minutes, ...extra });
assert.match(findings([run('codex', 'standard', 'done', 'passed', 1, 1)])[0], /too few/);

const records = [
  ...[1, 2, 3].map(() => run('codex', 'standard', 'done', 'passed', 100000, 30)),
  ...[1, 2, 3].map(() => run('claude', 'standard', 'done', 'passed', 300000, 20)),
  run('antigravity', 'standard', 'blocked', 'failed', 0, 150, { blocked: 'Antigravity CLI asked for permission to run npm' }),
  run('antigravity', 'standard', 'failed', 'failed', 0, 150),
  run('antigravity', 'standard', 'done', 'passed', 0, 150)
];
const groups = summarize(records);
assert.deepEqual(groups.map(g => `${g.agent}:${g.runs}:${g.ok}`), ['antigravity:3:1', 'claude:3:3', 'codex:3:3']);
const found = findings(records).join('\n');
assert.match(found, /antigravity at standard\*\* finished cleanly in 1 of 3/);
assert.match(found, /antigravity at standard\*\* takes a median 150 min/);
assert.match(found, /claude uses a median 300k tokens .* codex's 100k/);
assert.match(found, /Antigravity CLI asked for permission/);
assert.doesNotMatch(found, /high-risk run/);
assert.match(findings([...records, run('claude', 'high-risk', 'done', 'passed', 1, 1)]).join('\n'), /1 high-risk run/);
const healthy = [1, 2, 3, 4, 5].map(() => run('codex', 'standard', 'done', 'passed', 100, 10));
assert.match(findings(healthy)[0], /No change suggested/);
assert.match(report(records, null), /\| codex \| standard \| 3 \| 3 \| 100k \| 30 \| - \|/);

// Due: after DUE_RUNS new runs, or 14 days with at least one new run.
const now = new Date('2026-12-20T00:00:00Z');
assert.equal(isDue([], null, now), false);
assert.equal(isDue([run('codex', 'standard', 'done', 'passed', 1, 1)], null, now), true, 'first run ever: due once');
const recent = Array.from({ length: DUE_RUNS - 1 }, () => ({ ...run('codex', 'standard', 'done', 'passed', 1, 1), date: '2026-12-19T00:00:00Z' }));
assert.equal(isDue(recent, '2026-12-18T00:00:00Z', now), false);
assert.equal(isDue([...recent, recent[0]], '2026-12-18T00:00:00Z', now), true);
assert.equal(isDue(recent, '2026-12-01T00:00:00Z', now), true, 'two weeks since the last review');
assert.equal(isDue(recent, '2026-12-19T12:00:00Z', now), false, 'reviewed yesterday');
assert.equal(isDue([], '2026-12-01T00:00:00Z', now), true, 'every two weeks once reviews have started, runs or not');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-test-'));
try {
  assert.deepEqual(readRecords(dir), []);
  appendRecord(dir, rec);
  fs.appendFileSync(path.join(dir, 'dispatch-usage.jsonl'), 'not json\n');
  appendRecord(dir, rec);
  assert.equal(readRecords(dir).length, 2);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('usage tests: passed');
