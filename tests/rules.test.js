const assert = require('node:assert/strict');
const { withBlock, blockState, block, BEGIN, END } = require('../tools/rules');

assert.equal(blockState('# Rules\n'), 'missing');
const once = withBlock('# Rules\n\nProject rule.\n');
assert.equal(blockState(once), 'current');
assert.ok(once.startsWith('# Rules\n\nProject rule.\n\n' + BEGIN), 'appended after the project text, which is kept');
assert.equal(withBlock(once), once, 'sync twice changes nothing');

const edited = once.replace('Own worktree', 'My worktree');
assert.equal(blockState(edited), 'drifted', 'a hand edit inside the block is drift');
assert.equal(blockState(withBlock(edited)), 'current', 'sync repairs it');
assert.ok(withBlock(edited).includes('Project rule.'), 'text outside the markers survives a sync');

const crlf = once.replace(/\n/g, '\r\n');
assert.equal(blockState(crlf), 'current', 'line endings do not count as drift');
assert.ok(block().startsWith(BEGIN) && block().endsWith(END));
assert.ok(!/\b(clasp|Sponsor|Dan|workbook)\b/.test(block()), 'shared rules name no project');

// A CRLF file keeps its line endings and its own text through a sync; only the block changes.
const crlfFile = '# Rules\r\n\r\nProject rule.\r\n';
const synced = withBlock(crlfFile);
assert.ok(synced.startsWith(crlfFile.trimEnd()), 'project text untouched');
assert.ok(!/(^|[^\r])\n/.test(synced), 'no bare LF in a CRLF file');
assert.equal(blockState(synced), 'current');
assert.equal(withBlock(synced), synced);

// The CLI works from a subfolder: it finds the project's rules file at the git root, not in the subfolder.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-rules-'));
spawnSync('git', ['init', '-q'], { cwd: repo });
fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Rules\n');
fs.mkdirSync(path.join(repo, 'sub'));
const cli = path.join(__dirname, '..', 'bin', 'agent-workflow.js');
assert.equal(spawnSync(process.execPath, [cli, 'rules', 'check'], { cwd: path.join(repo, 'sub') }).status, 1, 'missing block is found from a subfolder');
assert.equal(spawnSync(process.execPath, [cli, 'rules', 'sync'], { cwd: path.join(repo, 'sub') }).status, 0);
assert.equal(fs.existsSync(path.join(repo, 'sub', 'AGENTS.md')), false, 'no stray rules file in the subfolder');
assert.equal(spawnSync(process.execPath, [cli, 'rules', 'check'], { cwd: path.join(repo, 'sub') }).status, 0);
console.log('rules tests: passed');
