// The shared tools read their project-specific settings from agent-workflow.json, and nothing else in them
// may assume the sponsors project.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULTS, loadConfig, setConfig } = require('../tools/config');
const { buildBrief } = require('../tools/dispatch');
const { isGeneratedPath } = require('../tools/review-diff');

const fx = name => path.join(__dirname, 'fixtures', name);

assert.deepEqual(loadConfig(fx('empty')), DEFAULTS, 'no file: neutral defaults');
assert.equal(loadConfig(fx('neutral')).owner, 'Sam');
assert.equal(loadConfig(fx('neutral')).handoffFile, 'HANDOFF.md', 'unset keys keep their defaults');

const bad = body => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-config-'));
  fs.writeFileSync(path.join(dir, 'agent-workflow.json'), body);
  return () => loadConfig(dir);
};
assert.throws(bad('{ "ownr": "x" }'), /unknown key\(s\) ownr/, 'a typo is an error, not a silent default');
assert.throws(bad('{ "owner": 5 }'), /"owner" must be a string/);
assert.throws(bad('{ "generatedPaths": "a" }'), /"generatedPaths" must be a list/);
assert.throws(bad('{ nope'), /not valid JSON/);
assert.throws(bad('null'), /must hold one JSON object/);
assert.throws(bad('[]'), /must hold one JSON object/);
assert.throws(bad('{ "generatedPaths": [1] }'), /list of strings/);

// A project that is not the sponsors project gets a brief with none of its words in it.
setConfig(loadConfig(fx('neutral')));
const brief = buildBrief({ agent: 'codex', phase: '1', tier: 'standard', branch: 'codex/p1', pr: 1, note: '', minutes: 30, read: [] });
assert.match(brief, /`RULES\.md`/);
assert.match(brief, /`ROADMAP\.md`/);
assert.match(brief, /for Sam/);
for (const word of [/clasp/i, /workbook/i, /\bDan\b/, /WEBAPP_SOP/, /ARCHITECTURE/, /docs\/PLAN/, /AGENTS\.md/]) assert.doesNotMatch(brief, word, `brief has no ${word}`);

assert.equal(isGeneratedPath('sponsor-workbook/webapp.html'), false, 'generated paths come from the project');
assert.equal(isGeneratedPath('package-lock.json'), true);
setConfig();
console.log('config tests: passed');
