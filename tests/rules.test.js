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

// Malformed markers are refused, never guessed at: a sync must not delete project text between them.
const { BEGIN: B, END: E } = require('../tools/rules');
for (const bad of [`${B}\nx\n`, `${E}\n${B}\n`, `${B}\na\n${B}\nb\n${E}\n`, `${B}\na\n${E}\n${B}\nb\n${E}\n`]) {
  assert.equal(blockState(bad), 'malformed');
  assert.throws(() => withBlock(bad), /duplicated, nested or unpaired/);
}
// The project's own text is kept verbatim, trailing spaces (a Markdown hard break) included.
assert.ok(withBlock('# R\n\nlast line  \n').startsWith('# R\n\nlast line  \n\n' + B), 'trailing whitespace survives');
assert.ok(withBlock('').startsWith(B), 'a new file starts with the block, no blank lines');

// A rules file that leads outside the project (a path with .., or a symlink) is never written.
const repo2 = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-rules2-'));
const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aw-outside-')), 'AGENTS.md');
fs.writeFileSync(outside, '# outside\n');
spawnSync('git', ['init', '-q'], { cwd: repo2 });
try { fs.symlinkSync(outside, path.join(repo2, 'AGENTS.md')); } catch { /* no symlinks here (Windows without rights) */ }
if (fs.existsSync(path.join(repo2, 'AGENTS.md'))) {
  const r = spawnSync(process.execPath, [cli, 'rules', 'sync'], { cwd: repo2, encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stderr, /outside the project/);
  assert.equal(fs.readFileSync(outside, 'utf8'), '# outside\n', 'the file outside is untouched');
}
// The CLI: its own names only; help is not an error.
for (const odd of ['constructor', 'toString', '__proto__']) assert.equal(spawnSync(process.execPath, [cli, odd], { encoding: 'utf8' }).status, 2, odd);
assert.equal(spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' }).status, 0);
console.log('rules tests: passed');
