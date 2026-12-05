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
assert.ok(!/\b(clasp|Sponsor|Dan)\b/.test(block()), 'shared rules name no project');
console.log('rules tests: passed');
